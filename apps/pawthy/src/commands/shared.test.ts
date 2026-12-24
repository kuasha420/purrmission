import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { getKeysWhitelist, writeFileAtomic } from './shared.js';

describe('Command Shared Helpers', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-shared-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('getKeysWhitelist', () => {
    it('prioritizes explicit CLI keys over config keys and trims whitespace', () => {
      const set = getKeysWhitelist(' FOO , , BAR ', { keys: ['IGNORED'] });
      assert.deepStrictEqual(Array.from(set ?? []), ['FOO', 'BAR']);
    });

    it('falls back to config.keys and then config.syncKeys', () => {
      assert.deepStrictEqual(
        Array.from(getKeysWhitelist(undefined, { keys: [' A '], syncKeys: ['B'] }) ?? []),
        ['A']
      );
      assert.deepStrictEqual(Array.from(getKeysWhitelist(undefined, { syncKeys: [' C '] }) ?? []), [
        'C',
      ]);
      assert.strictEqual(getKeysWhitelist(' , ', { keys: [] }), null);
      assert.strictEqual(getKeysWhitelist(undefined, null), null);
    });
  });

  describe('writeFileAtomic', () => {
    it('writes content atomically with mode 0600 and leaves no temp files behind', async () => {
      const target = path.join(tempDir, '.env');
      await writeFileAtomic(target, 'SECRET=value\n', 0o600);

      assert.strictEqual(await fs.readFile(target, 'utf-8'), 'SECRET=value\n');
      assert.strictEqual((await fs.stat(target)).mode & 0o777, 0o600);
      assert.deepStrictEqual(await fs.readdir(tempDir), ['.env']);
    });
  });
});
