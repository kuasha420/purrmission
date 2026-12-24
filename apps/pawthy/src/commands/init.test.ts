import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import inquirer from 'inquirer';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { initCommand } from './init.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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

  it('discovers projects/environments with URI-encoded project IDs and writes .pawthyrc', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-valid';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });

    const requestedUrls: string[] = [];
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/api/projects')) {
        return jsonResponse([{ id: 'proj/1', name: 'Core' }]);
      }
      if (url.endsWith('/api/projects/proj%2F1/environments')) {
        return jsonResponse([{ id: 'env-1', name: 'Production', slug: 'prod' }]);
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    let promptStep = 0;
    mock.method(inquirer, 'prompt', async () => {
      promptStep++;
      if (promptStep === 1) return { projectId: 'proj/1' };
      return { envId: 'env-1' };
    });

    await initCommand.parseAsync(['node', 'init']);

    assert.strictEqual(requestedUrls.length, 2);
    assert.strictEqual(
      requestedUrls[1],
      'http://localhost:3000/api/projects/proj%2F1/environments'
    );
    const written = JSON.parse(await fs.readFile(path.join(tempDir, '.pawthyrc'), 'utf8'));
    assert.deepStrictEqual(written, { projectId: 'proj/1', envId: 'env-1' });
  });

  it('handles 401 when fetching projects', async () => {
    mock.method(config, 'get', (key: string) => {
      if (key === 'token') return 'tok-expired';
      if (key === 'apiUrl') return 'http://localhost:3000';
      return undefined;
    });
    mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'unauthorized' }, 401));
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
    mock.method(globalThis, 'fetch', async () => jsonResponse({ error: 'forbidden' }, 403));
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
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ error: 'conflict' }, 409);
      return jsonResponse([]);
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
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') return jsonResponse({ error: 'forbidden' }, 403);
      if (url.endsWith('/api/projects')) return jsonResponse([{ id: 'proj-1', name: 'Core' }]);
      return jsonResponse([]);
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
