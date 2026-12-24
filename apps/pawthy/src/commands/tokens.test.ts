import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { tokensCommand } from './tokens.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function getHeader(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  return new Headers(headers).get(name) || '';
}

describe('Tokens Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;

  beforeEach(async () => {
    exitCode = null;
    const listSubcommand = tokensCommand.commands.find((c) => c.name() === 'list');
    listSubcommand?.setOptionValueWithSource('json', undefined, 'default');
    listSubcommand?.setOptionValue('json', undefined);

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-tokens-'));

    mock.method(process, 'cwd', () => tempDir);

    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      throw new Error(`process.exit called with ${code}`);
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  describe('tokens list', () => {
    it('fails if not logged in', async () => {
      mock.method(config, 'get', () => undefined);

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => {
        consoleErrors.push(msg);
      });

      await assert.rejects(
        () => tokensCommand.parseAsync(['node', 'tokens', 'list']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('You must be logged in')));
    });

    it('lists user credentials and never discloses plaintext, prefix, or digest', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      const mockCredentials = [
        {
          id: 'cred-uuid-1',
          name: 'Personal Laptop',
          type: 'PAWTHY_TOKEN',
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2026-04-01T00:00:00.000Z',
          revokedAt: null,
          revokedReason: null,
          lastUsedAt: '2026-02-01T12:00:00.000Z',
          prefix: 'paw_secret12',
          digest: 'sha256:abcd1234efgh5678',
          plaintext: 'paw_secret1234567890abcdef',
        },
        {
          id: 'cred-uuid-2',
          name: 'Old CI Token',
          type: 'PAWTHY_TOKEN',
          createdAt: '2025-01-01T00:00:00.000Z',
          expiresAt: '2025-04-01T00:00:00.000Z',
          revokedAt: '2025-03-01T00:00:00.000Z',
          revokedReason: 'rotated',
          lastUsedAt: null,
        },
      ];

      let requestedUrl = '';
      let authHeader = '';
      let correlationIdHeader = '';
      let causationIdHeader = '';

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          requestedUrl = String(input);
          authHeader = getHeader(init?.headers, 'authorization');
          correlationIdHeader = getHeader(init?.headers, 'x-correlation-id');
          causationIdHeader = getHeader(init?.headers, 'x-causation-id');
          return jsonResponse(mockCredentials);
        }
      );

      const consoleLogs: string[] = [];
      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });

      await tokensCommand.parseAsync(['node', 'tokens', 'list']);

      assert.strictEqual(requestedUrl, 'http://localhost:3000/api/auth/credentials');
      assert.strictEqual(authHeader, 'Bearer test-token');
      assert.ok(correlationIdHeader.length > 0, 'Correlation ID header must be present');
      assert.ok(causationIdHeader.length > 0, 'Causation ID header must be present');

      const allOutput = consoleLogs.join('\n');
      assert.ok(allOutput.includes('cred-uuid-1'));
      assert.ok(allOutput.includes('Personal Laptop'));
      assert.ok(allOutput.includes('ACTIVE'));
      assert.ok(allOutput.includes('cred-uuid-2'));
      assert.ok(allOutput.includes('REVOKED (rotated)'));

      assert.ok(!allOutput.includes('paw_secret12'), 'Must never output prefix');
      assert.ok(!allOutput.includes('sha256:abcd'), 'Must never output digest');
      assert.ok(!allOutput.includes('paw_secret1234567890abcdef'), 'Must never output plaintext');
    });

    it('outputs clean JSON with --json flag and strips all sensitive fields', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () =>
        jsonResponse([
          {
            id: 'cred-json-1',
            name: 'JSON Laptop',
            type: 'PAWTHY_TOKEN',
            createdAt: '2026-01-01T00:00:00.000Z',
            expiresAt: null,
            revokedAt: null,
            revokedReason: null,
            lastUsedAt: null,
            prefix: 'paw_secret_prefix',
            digest: 'sha256:secret_digest',
            plaintext: 'paw_secret_plaintext',
          },
        ])
      );

      const consoleLogs: string[] = [];
      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });

      await tokensCommand.parseAsync(['node', 'tokens', 'list', '--json']);

      assert.strictEqual(consoleLogs.length, 1, 'JSON mode must emit only JSON without banners');
      const raw = consoleLogs[0];
      assert.ok(!raw.includes('paw_secret_prefix'));
      assert.ok(!raw.includes('sha256:secret_digest'));
      assert.ok(!raw.includes('paw_secret_plaintext'));

      const parsed = JSON.parse(raw);
      assert.deepStrictEqual(parsed, [
        {
          id: 'cred-json-1',
          name: 'JSON Laptop',
          type: 'PAWTHY_TOKEN',
          status: 'ACTIVE',
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: null,
          revokedAt: null,
          revokedReason: null,
          lastUsedAt: null,
        },
      ]);
    });

    it('formats malformed or missing timestamps defensively without throwing', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () =>
        jsonResponse([
          {
            id: 'cred-malformed',
            name: 'Malformed Date Token',
            type: 'PAWTHY_TOKEN',
            createdAt: 'invalid-date-string',
            expiresAt: 'bad-expiry',
            revokedAt: null,
            revokedReason: null,
            lastUsedAt: null,
          },
        ])
      );

      const consoleLogs: string[] = [];
      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });

      await tokensCommand.parseAsync(['node', 'tokens', 'list']);

      const allOutput = consoleLogs.join('\n');
      assert.ok(allOutput.includes('cred-malformed'));
      assert.ok(allOutput.includes('invalid-date-string'));
      assert.ok(allOutput.includes('bad-expiry'));
    });

    it('handles empty credential list gracefully', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () => jsonResponse([]));

      const consoleLogs: string[] = [];
      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });

      await tokensCommand.parseAsync(['node', 'tokens', 'list']);

      const allOutput = consoleLogs.join('\n');
      assert.ok(allOutput.includes('No credentials found'));
    });

    it('handles 401 session expired error', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'unauthorized' }, 401));

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => {
        consoleErrors.push(msg);
      });

      await assert.rejects(
        () => tokensCommand.parseAsync(['node', 'tokens', 'list']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('Session expired or revoked')));
    });
  });

  describe('tokens revoke', () => {
    it('revokes credential successfully with URI-encoded credentialId', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      let requestedUrl = '';
      let authHeader = '';
      let correlationIdHeader = '';

      mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          requestedUrl = String(input);
          authHeader = getHeader(init?.headers, 'authorization');
          correlationIdHeader = getHeader(init?.headers, 'x-correlation-id');
          return new Response(null, { status: 204 });
        }
      );

      const consoleLogs: string[] = [];
      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });

      await tokensCommand.parseAsync(['node', 'tokens', 'revoke', 'cred/123']);

      assert.strictEqual(requestedUrl, 'http://localhost:3000/api/auth/credentials/cred%2F123');
      assert.strictEqual(authHeader, 'Bearer test-token');
      assert.ok(correlationIdHeader.length > 0);

      const allOutput = consoleLogs.join('\n');
      assert.ok(allOutput.includes('Credential cred/123 has been successfully revoked'));
    });

    it('handles 404 when revoking non-existent credential', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'not_found' }, 404));

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => {
        consoleErrors.push(msg);
      });

      await assert.rejects(
        () => tokensCommand.parseAsync(['node', 'tokens', 'revoke', 'missing-cred']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('Credential missing-cred not found')));
    });

    it('handles 403 when revoking another user credential', async () => {
      mock.method(config, 'get', (key: string) => {
        if (key === 'token') return 'test-token';
        if (key === 'apiUrl') return 'http://localhost:3000';
        return undefined;
      });

      mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'forbidden' }, 403));

      const consoleErrors: string[] = [];
      mock.method(console, 'error', (msg: string) => {
        consoleErrors.push(msg);
      });

      await assert.rejects(
        () => tokensCommand.parseAsync(['node', 'tokens', 'revoke', 'other-cred']),
        /process.exit called with 1/
      );

      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('Access forbidden')));
    });
  });
});
