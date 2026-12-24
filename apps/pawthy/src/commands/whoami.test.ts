import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { whoamiCommand } from './whoami.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Whoami Command', () => {
  let tempDir: string;
  let exitCode: number | null;
  let logs: string[];
  let errors: string[];

  beforeEach(async () => {
    exitCode = null;
    logs = [];
    errors = [];
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-whoami-'));

    whoamiCommand.setOptionValueWithSource('json', undefined, 'default');
    whoamiCommand.setOptionValue('json', undefined);

    mock.method(process, 'cwd', () => tempDir);
    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      throw new Error(`process.exit called with ${code}`);
    });
    mock.method(console, 'log', (msg: string) => logs.push(msg));
    mock.method(console, 'error', (msg: string) => errors.push(msg));
  });

  afterEach(async () => {
    mock.restoreAll();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('validates active local session without ever printing the token', async () => {
    const pawthyDir = path.join(tempDir, '.pawthy');
    await fs.mkdir(pawthyDir, { recursive: true });
    await fs.writeFile(
      path.join(pawthyDir, 'config.json'),
      JSON.stringify({ token: 'super-secret-local-token' })
    );
    mock.method(config, 'get', (key: string) =>
      key === 'apiUrl' ? 'https://api.example.com' : undefined
    );

    mock.method(globalThis, 'fetch', async () =>
      jsonResponse([
        { id: 'c1', revokedAt: null },
        { id: 'c2', revokedAt: '2026-01-01T00:00:00.000Z' },
      ])
    );

    await whoamiCommand.parseAsync(['node', 'whoami']);

    const out = logs.join('\n');
    assert.ok(out.includes('Authenticated'));
    assert.ok(out.includes('https://api.example.com'));
    assert.ok(out.includes('local'));
    assert.ok(out.includes('1 active / 2 total'));
    assert.ok(!out.includes('super-secret-local-token'));
  });

  it('outputs clean JSON with --json flag and never includes token', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'super-secret-global-token';
      if (key === 'apiUrl') return 'https://api.example.com';
      return undefined;
    });
    mock.method(globalThis, 'fetch', async () => jsonResponse([{ id: 'c1', revokedAt: null }]));

    await whoamiCommand.parseAsync(['node', 'whoami', '--json']);

    const parsed = JSON.parse(logs.join('\n'));
    assert.deepStrictEqual(parsed, {
      authenticated: true,
      apiUrl: 'https://api.example.com',
      authSource: 'global',
      credentialCount: 1,
      activeCredentialCount: 1,
    });
    assert.ok(!logs.join('\n').includes('super-secret-global-token'));
  });

  it('exits 1 when not logged in', async () => {
    mock.method(config, 'get', (key: string) =>
      key === 'apiUrl' ? 'https://api.example.com' : undefined
    );

    await assert.rejects(
      () => whoamiCommand.parseAsync(['node', 'whoami']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('Not logged in')));
  });

  it('exits 1 and reports error when session validation returns 401', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'expired-token';
      if (key === 'apiUrl') return 'https://api.example.com';
      return undefined;
    });
    mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'unauthorized' }, 401));

    await assert.rejects(
      () => whoamiCommand.parseAsync(['node', 'whoami', '--json']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    const parsed = JSON.parse(logs.join('\n'));
    assert.strictEqual(parsed.authenticated, false);
    assert.strictEqual(parsed.status, 401);
  });
});
