import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import inquirer from 'inquirer';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { initCommand } from './init.js';
import { config } from '../config.js';

function makeAxiosError(
  status: number,
  data: unknown = {},
  message = `Request failed (${status})`
) {
  return new AxiosError(message, 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: String(status),
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

describe('Init Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;

  beforeEach(async () => {
    exitCode = null;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-init-'));
    mock.method(process, 'cwd', () => tempDir);
    mock.method(process, 'exit', (code?: number) => {
      exitCode = code ?? null;
      throw new Error(`process.exit called with ${code}`);
    });
    mock.method(console, 'log', () => {});
  });

  afterEach(async () => {
    mock.restoreAll();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('fails if not logged in', async () => {
    mock.method(config, 'get', () => undefined);
    const errors: string[] = [];
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    await assert.rejects(
      () => initCommand.parseAsync(['node', 'init']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('You must be logged in')));
  });

  it('discovers projects/environments and writes .pawthyrc', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-valid';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });

    const getMock = mock.method(axios, 'get', async (url: string) => {
      if (url.endsWith('/api/projects')) {
        return { data: [{ id: 'proj-1', name: 'Core' }] };
      }
      if (url.endsWith('/api/projects/proj-1/environments')) {
        return { data: [{ id: 'env-1', name: 'Production', slug: 'prod' }] };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    let promptStep = 0;
    mock.method(inquirer, 'prompt', async () => {
      promptStep++;
      if (promptStep === 1) return { projectId: 'proj-1' };
      return { envId: 'env-1' };
    });

    await initCommand.parseAsync(['node', 'init']);

    assert.strictEqual(getMock.mock.callCount(), 2);
    const written = JSON.parse(await fs.readFile(path.join(tempDir, '.pawthyrc'), 'utf8'));
    assert.deepStrictEqual(written, { projectId: 'proj-1', envId: 'env-1' });
  });

  it('handles 401 when fetching projects', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-expired';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(axios, 'get', async () => {
      throw makeAxiosError(401);
    });
    const errors: string[] = [];
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    await assert.rejects(
      () => initCommand.parseAsync(['node', 'init']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('Session expired or revoked')));
  });

  it('handles 403 when fetching projects', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-forbidden';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(axios, 'get', async () => {
      throw makeAxiosError(403);
    });
    const errors: string[] = [];
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    await assert.rejects(
      () => initCommand.parseAsync(['node', 'init']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('Access forbidden')));
  });

  it('handles 409 conflict when creating a project', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-valid';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(axios, 'get', async () => ({ data: [] }));
    mock.method(axios, 'post', async () => {
      throw makeAxiosError(409);
    });

    let promptStep = 0;
    mock.method(inquirer, 'prompt', async () => {
      promptStep++;
      if (promptStep === 1) return { shouldCreate: true };
      return { projectName: 'Duplicate', projectDescription: '' };
    });

    const errors: string[] = [];
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    await assert.rejects(
      () => initCommand.parseAsync(['node', 'init']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('already exists')));
  });

  it('handles 403 forbidden when creating an environment', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-valid';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(axios, 'get', async (url: string) => {
      if (url.endsWith('/api/projects')) return { data: [{ id: 'proj-1', name: 'Core' }] };
      return { data: [] };
    });
    mock.method(axios, 'post', async () => {
      throw makeAxiosError(403);
    });

    let promptStep = 0;
    mock.method(inquirer, 'prompt', async () => {
      promptStep++;
      if (promptStep === 1) return { projectId: 'proj-1' };
      if (promptStep === 2) return { shouldCreateEnv: true };
      return { envName: 'Production', envSlug: 'prod' };
    });

    const errors: string[] = [];
    mock.method(console, 'error', (msg: string) => errors.push(msg));

    await assert.rejects(
      () => initCommand.parseAsync(['node', 'init']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
    assert.ok(errors.some((e) => e.includes('do not have permission to create an environment')));
  });
});
