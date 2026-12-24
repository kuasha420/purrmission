import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { logoutCommand } from './logout.js';
import { config } from '../config.js';

describe('Logout Command', () => {
  let tempDir: string;
  let logs: string[];
  let globalToken: string | undefined;

  beforeEach(async () => {
    logs = [];
    globalToken = undefined;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-test-logout-'));

    logoutCommand.setOptionValueWithSource('local', undefined, 'default');
    logoutCommand.setOptionValueWithSource('global', undefined, 'default');
    logoutCommand.setOptionValue('local', undefined);
    logoutCommand.setOptionValue('global', undefined);

    mock.method(process, 'cwd', () => tempDir);
    mock.method(console, 'log', (msg: string) => logs.push(msg));
    mock.method(console, 'error', () => {});
    mock.method(config, 'get', (key: string) => (key === 'token' ? globalToken : undefined));
    mock.method(config, 'delete', (key: string) => {
      if (key === 'token') globalToken = undefined;
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('clears both local and global tokens by default without printing token values', async () => {
    const pawthyDir = path.join(tempDir, '.pawthy');
    await fs.mkdir(pawthyDir, { recursive: true });
    await fs.writeFile(
      path.join(pawthyDir, 'config.json'),
      JSON.stringify({ token: 'secret-local-token' })
    );
    globalToken = 'secret-global-token';

    await logoutCommand.parseAsync(['node', 'logout']);

    const exists = await fs
      .access(path.join(pawthyDir, 'config.json'))
      .then(() => true)
      .catch(() => false);
    assert.strictEqual(exists, false);
    assert.strictEqual(globalToken, undefined);

    const output = logs.join('\n');
    assert.ok(output.includes('local'));
    assert.ok(output.includes('global'));
    assert.ok(!output.includes('secret-local-token'));
    assert.ok(!output.includes('secret-global-token'));
  });

  it('respects --local flag and preserves global token', async () => {
    const pawthyDir = path.join(tempDir, '.pawthy');
    await fs.mkdir(pawthyDir, { recursive: true });
    await fs.writeFile(
      path.join(pawthyDir, 'config.json'),
      JSON.stringify({ token: 'secret-local-token' })
    );
    globalToken = 'keep-global-token';

    await logoutCommand.parseAsync(['node', 'logout', '--local']);

    const exists = await fs
      .access(path.join(pawthyDir, 'config.json'))
      .then(() => true)
      .catch(() => false);
    assert.strictEqual(exists, false);
    assert.strictEqual(globalToken, 'keep-global-token');
  });

  it('respects --global flag and preserves local token', async () => {
    const pawthyDir = path.join(tempDir, '.pawthy');
    await fs.mkdir(pawthyDir, { recursive: true });
    const configPath = path.join(pawthyDir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ token: 'keep-local-token' }));
    globalToken = 'secret-global-token';

    await logoutCommand.parseAsync(['node', 'logout', '--global']);

    const stored = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    assert.strictEqual(stored.token, 'keep-local-token');
    assert.strictEqual(globalToken, undefined);
  });

  it('is idempotent when no tokens are stored', async () => {
    await logoutCommand.parseAsync(['node', 'logout']);
    assert.ok(logs.some((line) => line.includes('No stored authentication tokens found')));
  });
});
