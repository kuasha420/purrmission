import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { loginCommand } from './login.js';
import { config } from '../config.js';

function makeOAuthError(errorCode: string, status = 400) {
  return new AxiosError(errorCode, 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: String(status),
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: errorCode },
  });
}

describe('Login Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;
  let capturedDelays: number[];
  let exitResolve: ((code: number | null) => void) | null = null;

  function waitForExit(): Promise<number | null> {
    return new Promise((resolve) => {
      exitResolve = resolve;
    });
  }

  beforeEach(async () => {
    exitCode = null;
    capturedDelays = [];
    exitResolve = null;
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-login-'));

    mock.method(process, 'cwd', () => tempDir);
    mock.method(config, 'get', (key: string) => {
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    // Run scheduled polls immediately while recording requested backoff delays
    mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number) => {
      capturedDelays.push(ms ?? 0);
      queueMicrotask(() => {
        void fn();
      });
      return {} as ReturnType<typeof setTimeout>;
    });

    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      exitResolve?.(exitCode);
      return undefined as never;
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('handles slow_down backoff, polls to success, and saves local config with 0700/0600', async () => {
    let tokenAttempts = 0;
    mock.method(axios, 'post', async (url: string) => {
      if (url.endsWith('/api/auth/device/code')) {
        return {
          data: {
            device_code: 'dev-code-1',
            user_code: 'ABCD-1234',
            verification_uri: 'http://localhost:3000/verify',
            expires_in: 300,
            interval: 1,
          },
        };
      }
      if (url.endsWith('/api/auth/token')) {
        tokenAttempts++;
        if (tokenAttempts === 1) throw makeOAuthError('authorization_pending');
        if (tokenAttempts === 2) throw makeOAuthError('slow_down');
        return {
          data: {
            access_token: 'pawthy-issued-token',
            token_type: 'Bearer',
            expires_in: 3600,
          },
        };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const exited = waitForExit();
    await loginCommand.parseAsync(['node', 'login', '--local']);
    const code = await exited;

    assert.strictEqual(code, 0);
    assert.strictEqual(tokenAttempts, 3);
    assert.deepStrictEqual(capturedDelays, [1000, 1000, 6000]);

    const configDir = path.join(tempDir, '.pawthy');
    const configPath = path.join(configDir, 'config.json');
    const stored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepStrictEqual(stored, { token: 'pawthy-issued-token' });

    const dirMode = fs.statSync(configDir).mode & 0o777;
    const fileMode = fs.statSync(configPath).mode & 0o777;
    assert.strictEqual(dirMode, 0o700);
    assert.strictEqual(fileMode, 0o600);
  });

  it('exits non-zero on expired_token', async () => {
    const errors: string[] = [];
    mock.restoreAll();
    mock.method(process, 'cwd', () => tempDir);
    mock.method(config, 'get', (key: string) =>
      key === 'apiUrl' ? 'http://localhost:3000' : undefined
    );
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', (msg: string) => errors.push(msg));
    mock.method(globalThis, 'setTimeout', (fn: () => void) => {
      queueMicrotask(() => {
        void fn();
      });
      return {} as ReturnType<typeof setTimeout>;
    });
    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      exitResolve?.(exitCode);
      return undefined as never;
    });
    mock.method(axios, 'post', async (url: string) => {
      if (url.endsWith('/api/auth/device/code')) {
        return {
          data: {
            device_code: 'dev-code-2',
            user_code: 'EFGH-5678',
            verification_uri: 'http://localhost:3000/verify',
            expires_in: 300,
            interval: 1,
          },
        };
      }
      throw makeOAuthError('expired_token');
    });

    const exited = waitForExit();
    await loginCommand.parseAsync(['node', 'login', '--local']);
    const code = await exited;

    assert.strictEqual(code, 1);
    assert.ok(errors.some((e) => e.includes('Session expired')));
    assert.strictEqual(fs.existsSync(path.join(tempDir, '.pawthy', 'config.json')), false);
  });

  it('exits non-zero on access_denied', async () => {
    const errors: string[] = [];
    mock.restoreAll();
    mock.method(process, 'cwd', () => tempDir);
    mock.method(config, 'get', (key: string) =>
      key === 'apiUrl' ? 'http://localhost:3000' : undefined
    );
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', (msg: string) => errors.push(msg));
    mock.method(globalThis, 'setTimeout', (fn: () => void) => {
      queueMicrotask(() => {
        void fn();
      });
      return {} as ReturnType<typeof setTimeout>;
    });
    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      exitResolve?.(exitCode);
      return undefined as never;
    });
    mock.method(axios, 'post', async (url: string) => {
      if (url.endsWith('/api/auth/device/code')) {
        return {
          data: {
            device_code: 'dev-code-3',
            user_code: 'IJKL-9012',
            verification_uri: 'http://localhost:3000/verify',
            expires_in: 300,
            interval: 1,
          },
        };
      }
      throw makeOAuthError('access_denied');
    });

    const exited = waitForExit();
    await loginCommand.parseAsync(['node', 'login', '--local']);
    const code = await exited;

    assert.strictEqual(code, 1);
    assert.ok(errors.some((e) => e.includes('Access denied')));
    assert.strictEqual(fs.existsSync(path.join(tempDir, '.pawthy', 'config.json')), false);
  });
});
