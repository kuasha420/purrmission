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

describe('Pull Command — Real-Time SSE Streaming & Graceful Fallback', () => {
  let exitCode: number | null = null;
  let tempDir: string;

  beforeEach(async () => {
    exitCode = null;

    process.env.PAWTHY_POLL_INTERVAL_MS = '5';
    process.env.PAWTHY_POLL_MAX_INTERVAL_MS = '20';
    process.env.PAWTHY_POLL_TIMEOUT_MS = '150';

    for (const opt of [
      'file',
      'format',
      'projectId',
      'envId',
      'keys',
      'merge',
      'env',
      'grant',
      'grantId',
    ]) {
      pullCommand.setOptionValueWithSource(opt, undefined, 'default');
    }
    pullCommand.setOptionValue('merge', undefined);
    pullCommand.setOptionValue('grant', undefined);
    pullCommand.setOptionValue('grantId', undefined);

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-pull-sse-'));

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

  it('resolves pending approval instantaneously via SSE stream without polling delay', async () => {
    // Deliberately set huge poll interval so test fails/times out if polling is mistakenly used
    process.env.PAWTHY_POLL_INTERVAL_MS = '30000';
    process.env.PAWTHY_POLL_TIMEOUT_MS = '2000';

    let streamHeaders: HeadersInit | undefined;
    let statusFetchCount = 0;
    let redeemedGrantId = '';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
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
    });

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

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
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
    });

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

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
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
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.strictEqual(pollCalls, 1);
    const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
    assert.ok(content.includes('STALL_RECOVERED=true'));
  });

  it('falls back to bounded polling when SSE stream drops prematurely before terminal status', async () => {
    let pollCalls = 0;

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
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
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pullCommand.parseAsync(['node', 'pawthy', 'pull']);

    assert.strictEqual(pollCalls, 1);
    const content = await fs.readFile(path.join(tempDir, '.env'), 'utf-8');
    assert.ok(content.includes('EOF_RECOVERED=ok'));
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
