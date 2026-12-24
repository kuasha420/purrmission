import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { loginCommand, MAX_CONSECUTIVE_NETWORK_ERRORS } from './login.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Login Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;
  let capturedDelays: number[];
  let errors: string[];

  beforeEach(async () => {
    exitCode = null;
    capturedDelays = [];
    errors = [];
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-login-'));

    loginCommand.setOptionValueWithSource('local', undefined, 'default');
    loginCommand.setOptionValue('local', undefined);

    mock.method(process, 'cwd', () => tempDir);
    mock.method(config, 'get', (key: string) => {
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    // Resolve sleep immediately while recording requested backoff delays
    mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number) => {
      capturedDelays.push(ms ?? 0);
      queueMicrotask(() => {
        fn();
      });
      return {} as ReturnType<typeof setTimeout>;
    });

    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      throw new Error(`process.exit called with ${code}`);
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('handles slow_down backoff, returns cleanly without calling process.exit(0), and saves local config with 0700/0600', async () => {
    let tokenAttempts = 0;
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/auth/device/code')) {
        return jsonResponse({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'http://localhost:3000/verify',
          expires_in: 300,
          interval: 1,
        });
      }
      if (url.endsWith('/api/auth/token')) {
        tokenAttempts++;
        if (tokenAttempts === 1) return jsonResponse({ error: 'authorization_pending' }, 400);
        if (tokenAttempts === 2) return jsonResponse({ error: 'slow_down' }, 400);
        return jsonResponse({
          access_token: 'pawthy-issued-token',
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    await loginCommand.parseAsync(['node', 'login', '--local']);

    assert.strictEqual(exitCode, null, 'login success should return cleanly without process.exit');
    assert.strictEqual(tokenAttempts, 3);
    assert.deepStrictEqual(capturedDelays, [1000, 1000, 6000]);

    const configDir = path.join(tempDir, '.pawthy');
    const configPath = path.join(configDir, 'config.json');
    const stored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepStrictEqual(stored, { token: 'pawthy-issued-token' });

    assert.strictEqual(fs.statSync(configDir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(configPath).mode & 0o777, 0o600);
  });

  it('exits non-zero on expired_token', async () => {
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/auth/device/code')) {
        return jsonResponse({
          device_code: 'dev-code-2',
          user_code: 'EFGH-5678',
          verification_uri: 'http://localhost:3000/verify',
          expires_in: 300,
          interval: 1,
        });
      }
      return jsonResponse({ error: 'expired_token' }, 400);
    });

    await assert.rejects(
      () => loginCommand.parseAsync(['node', 'login', '--local']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('Session expired')));
    assert.strictEqual(fs.existsSync(path.join(tempDir, '.pawthy', 'config.json')), false);
  });

  it('exits non-zero on access_denied', async () => {
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/auth/device/code')) {
        return jsonResponse({
          device_code: 'dev-code-3',
          user_code: 'IJKL-9012',
          verification_uri: 'http://localhost:3000/verify',
          expires_in: 300,
          interval: 1,
        });
      }
      return jsonResponse({ error: 'access_denied' }, 400);
    });

    await assert.rejects(
      () => loginCommand.parseAsync(['node', 'login', '--local']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('Access denied')));
    assert.strictEqual(fs.existsSync(path.join(tempDir, '.pawthy', 'config.json')), false);
  });

  it('aborts after bounded consecutive network errors during polling', async () => {
    let tokenAttempts = 0;
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/auth/device/code')) {
        return jsonResponse({
          device_code: 'dev-code-net',
          user_code: 'NETW-0000',
          verification_uri: 'http://localhost:3000/verify',
          expires_in: 300,
          interval: 1,
        });
      }
      tokenAttempts++;
      throw new TypeError('fetch failed');
    });

    await assert.rejects(
      () => loginCommand.parseAsync(['node', 'login', '--local']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
    assert.strictEqual(tokenAttempts, MAX_CONSECUTIVE_NETWORK_ERRORS);
    assert.ok(errors.some((e) => e.includes('consecutive network errors')));
  });
});
