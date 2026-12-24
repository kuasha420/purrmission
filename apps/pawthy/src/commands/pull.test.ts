import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { pullCommand } from './pull.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function sseResponse(
  chunks: Array<string | { delayMs: number; chunk: string }>,
  options: { closeAfterChunks?: boolean; signal?: AbortSignal } = {}
): Response {
  const encoder = new TextEncoder();
  const closeAfter = options.closeAfterChunks ?? true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try {
          controller.error(new DOMException('Aborted', 'AbortError'));
        } catch {
          // Stream already closed/errored
        }
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      void (async () => {
        try {
          for (const item of chunks) {
            if (aborted) return;
            if (typeof item === 'string') {
              controller.enqueue(encoder.encode(item));
            } else {
              await new Promise((resolve) => setTimeout(resolve, item.delayMs));
              if (aborted) return;
              controller.enqueue(encoder.encode(item.chunk));
            }
          }
          if (closeAfter && !aborted) {
            controller.close();
          }
        } catch {
          // Ignore enqueue after cancel/abort
        }
      })();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function getHeader(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  return new Headers(headers).get(name) || '';
}

function parseBody<T = Record<string, unknown>>(init?: RequestInit): T {
  return JSON.parse(String(init?.body ?? '{}')) as T;
}

describe('Pull Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;

  beforeEach(async () => {
    exitCode = null;

    // Fast poll defaults for deterministic test execution (fixed duplicate overwrite bug)
    process.env.PAWTHY_POLL_INTERVAL_MS = '5';
    process.env.PAWTHY_POLL_MAX_INTERVAL_MS = '20';
    process.env.PAWTHY_POLL_TIMEOUT_MS = '150';

    pullCommand.setOptionValueWithSource('file', undefined, 'default');
    pullCommand.setOptionValueWithSource('format', undefined, 'default');
    pullCommand.setOptionValueWithSource('projectId', undefined, 'default');
    pullCommand.setOptionValueWithSource('envId', undefined, 'default');
    pullCommand.setOptionValueWithSource('keys', undefined, 'default');
    pullCommand.setOptionValueWithSource('merge', undefined, 'default');
    pullCommand.setOptionValueWithSource('env', undefined, 'default');
    pullCommand.setOptionValueWithSource('grant', undefined, 'default');
    pullCommand.setOptionValueWithSource('grantId', undefined, 'default');
    pullCommand.setOptionValue('merge', undefined);
    pullCommand.setOptionValue('grant', undefined);
    pullCommand.setOptionValue('grantId', undefined);

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-pull-'));

    mock.method(process, 'cwd', () => tempDir);
    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      throw new Error(`process.exit called with ${code}`);
    });
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'test-token';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });

    await fs.writeFile(
      path.join(tempDir, '.pawthyrc'),
      JSON.stringify({ projectId: 'test-project', envId: 'test-env' })
    );
  });

  afterEach(async () => {
    mock.restoreAll();
    delete process.env.PAWTHY_PROJECT_ID;
    delete process.env.PAWTHY_ENV_ID;
    delete process.env.PAWTHY_POLL_INTERVAL_MS;
    delete process.env.PAWTHY_POLL_MAX_INTERVAL_MS;
    delete process.env.PAWTHY_POLL_TIMEOUT_MS;
    delete process.env.PAWTHY_SSE_IDLE_TIMEOUT_MS;

    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('pulls secrets via POST reveal endpoint, propagates headers, and writes file with mode 0600', async () => {
    let requestedUrl = '';
    let requestMethod = '';
    let requestBody: unknown = null;
    let authHeader = '';
    let correlationHeader = '';
    let causationHeader = '';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      requestMethod = init?.method || '';
      requestBody = parseBody(init);
      authHeader = getHeader(init?.headers, 'authorization');
      correlationHeader = getHeader(init?.headers, 'x-correlation-id');
      causationHeader = getHeader(init?.headers, 'x-causation-id');
      return jsonResponse({ secrets: { SECRET_A: 'val_a', SECRET_B: 'val_b' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.strictEqual(
      requestedUrl,
      'http://localhost:3000/api/projects/test-project/environments/test-env/secrets/reveal'
    );
    assert.strictEqual(requestMethod, 'POST');
    assert.strictEqual(authHeader, 'Bearer test-token');
    assert.ok(correlationHeader.length > 0);
    assert.ok(causationHeader.length > 0);
    assert.deepStrictEqual(requestBody, {});

    const envPath = path.join(tempDir, '.env');
    const content = await fs.readFile(envPath, 'utf-8');
    assert.ok(content.includes('SECRET_A=val_a'));
    assert.ok(content.includes('SECRET_B=val_b'));
    assert.strictEqual((await fs.stat(envPath)).mode & 0o777, 0o600);
  });

  it('hardens an existing world-readable 0644 secret file to 0600 on atomic pull overwrite', async () => {
    const envPath = path.join(tempDir, '.env');
    await fs.writeFile(envPath, 'OLD=1\n');
    await fs.chmod(envPath, 0o644);

    mock.method(globalThis, 'fetch', async () => jsonResponse({ secrets: { NEW: 'secret' } }));
    mock.method(console, 'log', () => {});
    mock.method(console, 'warn', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.strictEqual((await fs.stat(envPath)).mode & 0o777, 0o600);
    assert.ok((await fs.readFile(envPath, 'utf-8')).includes('NEW=secret'));
  });

  it('URI-encodes projectId, envId, and requestId in API URLs', async () => {
    const requestedUrls: string[] = [];
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/secrets/reveal')) {
        const body = parseBody<{ grantId?: string }>(init);
        if (!body.grantId) {
          return jsonResponse({ status: 'pending', requestId: 'req/1?x=2' }, 202);
        }
        return jsonResponse({ secrets: { OK: '1' } });
      }
      return jsonResponse({
        requestId: 'req/1?x=2',
        status: 'APPROVED',
        grantId: 'grant-1',
      });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull', '-p', 'proj/a', '-e', 'env b']);

    assert.strictEqual(
      requestedUrls[0],
      'http://localhost:3000/api/projects/proj%2Fa/environments/env%20b/secrets/reveal'
    );
    assert.strictEqual(
      requestedUrls[1],
      'http://localhost:3000/api/requests/req%2F1%3Fx%3D2/stream'
    );
    assert.strictEqual(requestedUrls[2], 'http://localhost:3000/api/requests/req%2F1%3Fx%3D2');
  });

  it('supports direct grant redemption via --grant flag in POST body', async () => {
    let requestedUrl = '';
    let requestBody: unknown = null;

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      requestBody = parseBody(init);
      return jsonResponse({ secrets: { GRANTED_SECRET: 'granted_val' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull', '--grant', 'grant-uuid-123']);

    assert.ok(requestedUrl.endsWith('/secrets/reveal'));
    assert.deepStrictEqual(requestBody, { grantId: 'grant-uuid-123' });

    const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
    assert.ok(content.includes('GRANTED_SECRET=granted_val'));
  });

  it('sends requestApproval: true when --keys is provided without --grant and omits it with --grant', async () => {
    const bodies: Array<Record<string, unknown>> = [];

    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(parseBody(init));
      return jsonResponse({ secrets: { API_TOKEN: 'val' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull', '--keys', 'API_TOKEN']);
    assert.deepStrictEqual(bodies[0], { keys: ['API_TOKEN'], requestApproval: true });

    pullCommand.setOptionValueWithSource('keys', undefined, 'default');
    pullCommand.setOptionValueWithSource('grant', undefined, 'default');
    pullCommand.setOptionValue('keys', undefined);
    pullCommand.setOptionValue('grant', undefined);

    await pullCommand.parseAsync([
      'node',
      'pawthy',
      'pull',
      '--keys',
      'API_TOKEN',
      '--grant',
      'grant-uuid-456',
    ]);
    assert.deepStrictEqual(bodies[1], { keys: ['API_TOKEN'], grantId: 'grant-uuid-456' });
  });

  it('prints --keys guidance when 403 returns approvalAvailable: true without --keys', async () => {
    mock.method(globalThis, 'fetch', async () =>
      jsonResponse(
        {
          error: 'INSUFFICIENT_PERMISSIONS',
          approvalAvailable: true,
          message: 'Direct secret read denied; requesting approval requires explicit keys.',
        },
        403
      )
    );

    const consoleErrors: string[] = [];
    mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
    mock.method(console, 'log', () => {});

    await assert.rejects(
      () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
    assert.ok(
      consoleErrors.some((e) =>
        e.includes('Specify --keys <k1,k2> to request a scoped approval grant')
      )
    );
  });

  describe('Approval Request Lifecycle & Bounded Polling', () => {
    it('handles 202 pending -> approved -> reveals secrets with grantId', async () => {
      let initialRevealCall = 0;
      let finalRevealCall = 0;
      let pollCallCount = 0;
      let finalGrantId = '';

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              initialRevealCall++;
              return jsonResponse(
                {
                  status: 'pending',
                  message: 'Access pending Guardian approval in Discord',
                  requestId: 'req-uuid-999',
                },
                202
              );
            }
            finalRevealCall++;
            finalGrantId = data.grantId;
            return jsonResponse({ secrets: { REVEALED_AFTER_APPROVAL: 'approved_val' } });
          }

          if (url.endsWith('/stream')) {
            return jsonResponse({ error: 'not_found' }, 404);
          }

          pollCallCount++;
          assert.ok(url.includes('/api/requests/req-uuid-999'));
          if (pollCallCount === 1) {
            return jsonResponse({ requestId: 'req-uuid-999', status: 'PENDING' });
          }
          return jsonResponse({
            requestId: 'req-uuid-999',
            status: 'APPROVED',
            grantId: 'grant-resolved-777',
            resolvedBy: 'guardian-user-1',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

      assert.strictEqual(initialRevealCall, 1);
      assert.strictEqual(pollCallCount, 2);
      assert.strictEqual(finalRevealCall, 1);
      assert.strictEqual(finalGrantId, 'grant-resolved-777');

      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('REVEALED_AFTER_APPROVAL=approved_val'));
    });

    it('handles 202 pending -> denied by guardian', async () => {
      mock.method(
        globalThis,
        'fetch',
        async (_input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return jsonResponse({ status: 'pending', requestId: 'req-uuid-denied' }, 202);
          }
          return jsonResponse({ requestId: 'req-uuid-denied', status: 'DENIED' });
        }
      );

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
      mock.method(console, 'log', () => {});

      await assert.rejects(
        () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('was denied by a Guardian')));
    });

    it('handles 202 pending -> expired or cancelled', async () => {
      mock.method(
        globalThis,
        'fetch',
        async (_input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return jsonResponse({ status: 'pending', requestId: 'req-uuid-expired' }, 202);
          }
          return jsonResponse({ requestId: 'req-uuid-expired', status: 'EXPIRED' });
        }
      );

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
      mock.method(console, 'log', () => {});

      await assert.rejects(
        () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('has expired')));
    });

    it('fails safely when 202 response is missing requestId', async () => {
      mock.method(globalThis, 'fetch', async () => jsonResponse({ status: 'pending' }, 202));

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
      mock.method(console, 'log', () => {});

      await assert.rejects(
        () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('without a valid request ID')));
    });

    it('handles 429 rate-limited backoff and network retries during polling', async () => {
      let pollAttempt = 0;

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              return jsonResponse({ status: 'pending', requestId: 'req-rate-limited' }, 202);
            }
            return jsonResponse({ secrets: { SECRET_RETRY: 'success' } });
          }

          if (url.endsWith('/stream')) {
            return jsonResponse({ error: 'bad_gateway' }, 502);
          }

          pollAttempt++;
          if (pollAttempt === 1) {
            return jsonResponse({ error: 'slow_down' }, 429, { 'retry-after': '0.01' });
          }
          if (pollAttempt === 2) {
            throw new TypeError('Network timeout');
          }
          return jsonResponse({
            requestId: 'req-rate-limited',
            status: 'APPROVED',
            grantId: 'grant-after-retries',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

      assert.strictEqual(pollAttempt, 3);
      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('SECRET_RETRY=success'));
    });

    it('times out when polling exceeds total deadline', async () => {
      process.env.PAWTHY_POLL_INTERVAL_MS = '5';
      process.env.PAWTHY_POLL_TIMEOUT_MS = '20';

      mock.method(
        globalThis,
        'fetch',
        async (_input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return jsonResponse({ status: 'pending', requestId: 'req-timeout' }, 202);
          }
          return jsonResponse({ requestId: 'req-timeout', status: 'PENDING' });
        }
      );

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
      mock.method(console, 'log', () => {});

      await assert.rejects(
        () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('Timed out waiting for approval')));
    });
  });

  describe('Real-Time SSE Streaming & Graceful Fallback', () => {
    it('resolves pending approval instantaneously via SSE stream without polling delay', async () => {
      // Deliberately set huge poll interval so test fails/times out if polling is mistakenly used
      process.env.PAWTHY_POLL_INTERVAL_MS = '30000';
      process.env.PAWTHY_POLL_TIMEOUT_MS = '2000';

      let streamHeaders: HeadersInit | undefined;
      let statusFetchCount = 0;
      let redeemedGrantId = '';

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              return jsonResponse({ status: 'pending', requestId: 'req-sse-instant' }, 202);
            }
            redeemedGrantId = data.grantId;
            return jsonResponse({ secrets: { INSTANT_SECRET: 'sse_val' } });
          }

          if (url.endsWith('/api/requests/req-sse-instant/stream')) {
            streamHeaders = init?.headers;
            const approvedPayload = JSON.stringify({
              requestId: 'req-sse-instant',
              resourceId: 'res-1',
              status: 'APPROVED',
              action: 'secret.value.read',
              requesterId: 'user-1',
              updatedAt: new Date().toISOString(),
              eventType: 'REQUEST_APPROVED',
            });
            // Split JSON payload across chunks with keepalive comments and CRLF endings
            return sseResponse(
              [
                ': keepalive\r\n\r\n',
                `data: ${JSON.stringify({ requestId: 'req-sse-instant', status: 'PENDING', eventType: 'REQUEST_SNAPSHOT' })}\n\n`,
                { delayMs: 10, chunk: `data: ${approvedPayload.slice(0, 25)}` },
                { delayMs: 5, chunk: `${approvedPayload.slice(25)}\r\n\r\n` },
              ],
              { signal: init?.signal ?? undefined }
            );
          }

          statusFetchCount++;
          assert.strictEqual(url, 'http://localhost:3000/api/requests/req-sse-instant');
          return jsonResponse({
            requestId: 'req-sse-instant',
            status: 'APPROVED',
            grantId: 'grant-sse-123',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      const startedAt = Date.now();
      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);
      const elapsedMs = Date.now() - startedAt;

      assert.ok(elapsedMs < 1_000, `Expected instantaneous SSE resolution, took ${elapsedMs}ms`);
      assert.strictEqual(getHeader(streamHeaders, 'authorization'), 'Bearer test-token');
      assert.strictEqual(getHeader(streamHeaders, 'accept'), 'text/event-stream');
      assert.ok(getHeader(streamHeaders, 'x-correlation-id').length > 0);
      assert.strictEqual(statusFetchCount, 1);
      assert.strictEqual(redeemedGrantId, 'grant-sse-123');

      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('INSTANT_SECRET=sse_val'));
    });

    it('fails immediately when SSE stream emits DENIED, EXPIRED, or CANCELLED', async () => {
      for (const [status, expectedMsg] of [
        ['DENIED', 'was denied by a Guardian'],
        ['EXPIRED', 'has expired'],
        ['CANCELLED', 'has cancelled'],
      ] as const) {
        exitCode = null;
        mock.restoreAll();
        mock.method(process, 'cwd', () => tempDir);
        mock.method(process, 'exit', (code?: number) => {
          exitCode = code ?? null;
          throw new Error(`process.exit called with ${code}`);
        });
        mock.method(config, 'get', (key: string) => {
          if (key === 'token') return 'test-token';
          if (key === 'apiUrl') return 'http://localhost:3000';
          return undefined;
        });

        let pollCalls = 0;
        mock.method(
          globalThis,
          'fetch',
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (init?.method === 'POST') {
              return jsonResponse({ status: 'pending', requestId: `req-sse-${status}` }, 202);
            }
            if (url.endsWith('/stream')) {
              return sseResponse([
                `data: ${JSON.stringify({ requestId: `req-sse-${status}`, status, eventType: `REQUEST_${status}` })}\n\n`,
              ]);
            }
            pollCalls++;
            return jsonResponse({ requestId: `req-sse-${status}`, status });
          }
        );

        const consoleErrors: string[] = [];
        mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));
        mock.method(console, 'log', () => {});

        await assert.rejects(
          () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
          /process.exit called with 1/
        );

        assert.strictEqual(exitCode, 1);
        assert.strictEqual(pollCalls, 0);
        assert.ok(consoleErrors.some((e) => e.includes(expectedMsg)));
      }
    });

    it('falls back to bounded polling when proxy returns non-SSE content-type or network error', async () => {
      let streamCalls = 0;
      let pollCalls = 0;

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              return jsonResponse({ status: 'pending', requestId: 'req-proxy-fallback' }, 202);
            }
            return jsonResponse({ secrets: { FALLBACK_OK: 'yes' } });
          }
          if (url.endsWith('/stream')) {
            streamCalls++;
            return new Response('<html>proxy buffered</html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }
          pollCalls++;
          return jsonResponse({
            requestId: 'req-proxy-fallback',
            status: 'APPROVED',
            grantId: 'grant-proxy-fallback',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

      assert.strictEqual(streamCalls, 1);
      assert.strictEqual(pollCalls, 1);
      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('FALLBACK_OK=yes'));
    });

    it('falls back to bounded polling when SSE stream is obstructed/stalled by a buffering proxy', async () => {
      process.env.PAWTHY_POLL_INTERVAL_MS = '5';
      process.env.PAWTHY_POLL_TIMEOUT_MS = '500';
      process.env.PAWTHY_SSE_IDLE_TIMEOUT_MS = '25';

      let pollCalls = 0;

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              return jsonResponse({ status: 'pending', requestId: 'req-stalled-sse' }, 202);
            }
            return jsonResponse({ secrets: { STALL_RECOVERED: 'true' } });
          }
          if (url.endsWith('/stream')) {
            // Open SSE response that never emits any bytes (simulating proxy buffering)
            return sseResponse([], {
              closeAfterChunks: false,
              signal: init?.signal ?? undefined,
            });
          }
          pollCalls++;
          return jsonResponse({
            requestId: 'req-stalled-sse',
            status: 'APPROVED',
            grantId: 'grant-after-stall',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

      assert.strictEqual(pollCalls, 1);
      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('STALL_RECOVERED=true'));
    });

    it('falls back to bounded polling when SSE stream drops prematurely before terminal status', async () => {
      let pollCalls = 0;

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            const data = parseBody<{ grantId?: string }>(init);
            if (!data.grantId) {
              return jsonResponse({ status: 'pending', requestId: 'req-eof-sse' }, 202);
            }
            return jsonResponse({ secrets: { EOF_RECOVERED: 'ok' } });
          }
          if (url.endsWith('/stream')) {
            // Sends PENDING snapshot then closes cleanly before any decision
            return sseResponse([
              `data: ${JSON.stringify({ requestId: 'req-eof-sse', status: 'PENDING', eventType: 'REQUEST_SNAPSHOT' })}\n\n`,
            ]);
          }
          pollCalls++;
          return jsonResponse({
            requestId: 'req-eof-sse',
            status: 'APPROVED',
            grantId: 'grant-after-eof',
          });
        }
      );

      mock.method(console, 'log', () => {});
      mock.method(console, 'error', () => {});

      await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

      assert.strictEqual(pollCalls, 1);
      const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
      assert.ok(content.includes('EOF_RECOVERED=ok'));
    });
  });

  it('should prioritize CLI flags over env vars and .pawthyrc', async () => {
    let requestedUrl = '';
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ secrets: { FOO: 'bar' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync([
      'node',
      'pawthy',
      'pull',
      '-p',
      'flag-project',
      '-e',
      'flag-env',
    ]);

    assert.ok(requestedUrl.includes('/projects/flag-project/environments/flag-env/secrets/reveal'));
  });

  it('should prioritize .pawthyrc over env vars', async () => {
    let requestedUrl = '';
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ secrets: { FOO: 'bar' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.ok(requestedUrl.includes('/projects/test-project/environments/test-env/secrets/reveal'));
  });

  it('should use env vars if .pawthyrc is missing', async () => {
    let requestedUrl = '';
    await fs.unlink(path.join(tempDir, '.pawthyrc'));
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ secrets: { FOO: 'bar' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.ok(requestedUrl.includes('/projects/env-project/environments/env-env/secrets/reveal'));
  });

  it('should exit with code 1 if project ID or environment ID is missing and no .pawthyrc', async () => {
    await fs.unlink(path.join(tempDir, '.pawthyrc'));
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await assert.rejects(
      () => pullCommand.parseAsync(['node', 'pawthy', 'pull']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
  });

  it('should natively merge secrets with existing .env file preserving comments and local variables', async () => {
    const initialEnv = [
      '# DB config',
      'DATABASE_URL=postgres://localhost/db',
      '',
      '# Spacing and quotes tests',
      '  SPACED_KEY  =  "old-value"  ',
      "SINGLE_QUOTED = 'old-single'",
      'WITH_COMMENT = old-val # preserve this comment',
      'MULTILINE = "line 1',
      'line 2"',
      '',
      '# Local variables',
      'LOCAL_ONLY=123',
      'EXISTING_OVERWRITE=old-value',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, '.env'), initialEnv);

    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({
        secrets: {
          DATABASE_URL: 'postgres://prod-host/db',
          SPACED_KEY: 'new-value',
          SINGLE_QUOTED: 'new-single',
          WITH_COMMENT: 'new-val',
          MULTILINE: 'new line 1\nnew line 2',
          EXISTING_OVERWRITE: 'new-value',
          NEW_SECRET: 'new-secret-val',
        },
      })
    );

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull', '--merge']);

    const mergedContent = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
    const lines = mergedContent.split('\n');

    assert.ok(lines.includes('DATABASE_URL=postgres://prod-host/db'));
    assert.ok(lines.includes('EXISTING_OVERWRITE=new-value'));
    assert.ok(lines.includes('  SPACED_KEY  =  "new-value"  '));
    assert.ok(lines.includes("SINGLE_QUOTED = 'new-single'"));
    assert.ok(lines.includes('WITH_COMMENT = new-val # preserve this comment'));

    const multilineStartIndex = lines.findIndex((l) => l.startsWith('MULTILINE ='));
    assert.notStrictEqual(multilineStartIndex, -1);
    assert.strictEqual(lines[multilineStartIndex], 'MULTILINE = "new line 1');
    assert.strictEqual(lines[multilineStartIndex + 1], 'new line 2"');

    assert.ok(lines.includes('# DB config'));
    assert.ok(lines.includes('LOCAL_ONLY=123'));
    assert.ok(lines.includes('# Local variables'));
    assert.ok(lines.includes('NEW_SECRET=new-secret-val'));
  });

  it('should support whitelisting via CLI keys flag, .pawthyrc keys, .pawthyrc.local keys, and syncKeys', async () => {
    const requestPayloads: Array<{ keys?: string[] }> = [];
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      requestPayloads.push(parseBody<{ keys?: string[] }>(init));
      return jsonResponse({
        secrets: {
          DATABASE_URL: 'postgres://prod-host/db',
          API_KEY: 'secret-key',
          ANOTHER_VAR: 'val',
        },
      });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    // 1. CLI --keys
    await fs.writeFile(
      path.join(tempDir, '.env'),
      'DATABASE_URL=postgres://localhost/db\nLOCAL_ONLY=123\n'
    );
    await pullCommand.parseAsync(['node', 'pawthy', 'pull', '-k', 'DATABASE_URL, API_KEY']);
    assert.deepStrictEqual(requestPayloads[0].keys, ['DATABASE_URL', 'API_KEY']);
    let lines = (await fs.readFile(path.join(tempDir, '.env'), 'utf-8'))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    assert.ok(lines.includes('DATABASE_URL=postgres://prod-host/db'));
    assert.ok(lines.includes('API_KEY=secret-key'));
    assert.ok(lines.includes('LOCAL_ONLY=123'));
    assert.ok(!lines.includes('ANOTHER_VAR=val'));

    // 2. .pawthyrc keys
    pullCommand.setOptionValueWithSource('keys', undefined, 'default');
    pullCommand.setOptionValue('keys', undefined);
    await fs.unlink(path.join(tempDir, '.env'));
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc'),
      JSON.stringify({ projectId: 'test-project', envId: 'test-env', keys: ['DATABASE_URL'] })
    );
    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);
    assert.deepStrictEqual(requestPayloads[1].keys, ['DATABASE_URL']);

    // 3. .pawthyrc.local override
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc.local'),
      JSON.stringify({ keys: ['API_KEY'] })
    );
    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);
    assert.deepStrictEqual(requestPayloads[2].keys, ['API_KEY']);

    // 4. syncKeys alias
    await fs.unlink(path.join(tempDir, '.pawthyrc.local'));
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc'),
      JSON.stringify({ projectId: 'test-project', envId: 'test-env', syncKeys: ['DATABASE_URL'] })
    );
    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);
    assert.deepStrictEqual(requestPayloads[3].keys, ['DATABASE_URL']);

    lines = (await fs.readFile(path.join(tempDir, '.env'), 'utf-8'))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    assert.ok(lines.includes('DATABASE_URL=postgres://prod-host/db'));
  });

  it('disambiguates -E (env profile) and -e (env ID) and merges into .env.<env>', async () => {
    let requestedUrl = '';
    await fs.writeFile(
      path.join(tempDir, '.env.staging'),
      'LOCAL_STAGING_KEY=local_val\n# preserve comment'
    );

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ secrets: { REMOTE_KEY: 'remote_val' } });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync([
      'node',
      'pawthy',
      'pull',
      '-E',
      'staging',
      '-e',
      'remote_env_999',
      '-p',
      'remote_proj_888',
      '-m',
    ]);

    assert.ok(
      requestedUrl.includes('/projects/remote_proj_888/environments/remote_env_999/secrets/reveal')
    );
    const fileContent = await fs.readFile(path.join(tempDir, '.env.staging'), 'utf-8');
    assert.ok(fileContent.includes('LOCAL_STAGING_KEY=local_val'));
    assert.ok(fileContent.includes('REMOTE_KEY=remote_val'));
    assert.ok(fileContent.includes('# preserve comment'));
  });

  it('should preserve explicit -f flag over --env flag in pull command', async () => {
    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({ secrets: { CUSTOM_SECRET: 'custom-val' } })
    );
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync([
      'node',
      'pawthy',
      'pull',
      '-f',
      'custom.env',
      '-E',
      'development',
    ]);

    const customContent = await fs.readFile(path.join(tempDir, 'custom.env'), 'utf-8');
    assert.ok(customContent.includes('CUSTOM_SECRET=custom-val'));

    const devExists = await fs
      .access(path.join(tempDir, '.env.development'))
      .then(() => true)
      .catch(() => false);
    assert.strictEqual(devExists, false);
  });

  it('exits with code 1 when destination directory is read-only (EACCES)', async () => {
    const readOnlyDir = path.join(tempDir, 'readonly-dir');
    await fs.mkdir(readOnlyDir, { recursive: true });
    await fs.chmod(readOnlyDir, 0o555);

    mock.method(globalThis, 'fetch', async () => jsonResponse({ secrets: { LOCKED: '2' } }));
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    try {
      // Only assert EACCES failure when not running as root
      if (process.getuid && process.getuid() === 0) {
        return;
      }
      await assert.rejects(
        () => pullCommand.parseAsync(['node', 'pawthy', 'pull', '-f', 'readonly-dir/.env']),
        /process.exit called with 1/
      );
      assert.strictEqual(exitCode, 1);
    } finally {
      await fs.chmod(readOnlyDir, 0o755);
    }
  });

  it('falls back to polling when SSE stream emits an oversized unterminated line (>64 KiB)', async () => {
    let pollHits = 0;
    const oversizedChunk = 'x'.repeat(65 * 1024);

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/secrets/reveal')) {
        const body = parseBody<{ grantId?: string }>(init);
        if (!body.grantId) {
          return jsonResponse({ status: 'pending', requestId: 'req-oversized-sse' }, 202);
        }
        return jsonResponse({ secrets: { FALLBACK_KEY: 'recovered' } });
      }
      if (url.endsWith('/stream')) {
        return sseResponse([oversizedChunk], {
          closeAfterChunks: false,
          signal: init?.signal ?? undefined,
        });
      }
      if (url.includes('/api/requests/req-oversized-sse')) {
        pollHits += 1;
        return jsonResponse({
          requestId: 'req-oversized-sse',
          status: 'APPROVED',
          grantId: 'grant-fallback-1',
        });
      }
      return jsonResponse({}, 404);
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'warn', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.ok(pollHits >= 1, 'Expected pull to fall back to polling after oversized SSE line');
    const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
    assert.ok(content.includes('FALLBACK_KEY=recovered'));
  });
});
