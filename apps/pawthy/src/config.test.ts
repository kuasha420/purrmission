import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import fs from 'fs';
import path from 'path';
import Conf from 'conf';
import {
  clearGlobalToken,
  clearLocalToken,
  config,
  DEFAULT_API_URL,
  findProjectRoot,
  getApiUrl,
  getProjectConfig,
  getToken,
  getTokenWithSource,
  setToken,
} from './config.js';
import { PawthyCliError } from './errors.js';

describe('Config', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    mock.restoreAll();
  });

  it('should prioritize PAWTHY_API_URL from shell environment', () => {
    process.env = { ...originalEnv, PAWTHY_API_URL: 'https://shell.example.com' };
    assert.strictEqual(getApiUrl(), 'https://shell.example.com');
  });

  it('should prioritize config file over default if env var is missing', () => {
    process.env = { ...originalEnv };
    delete process.env.PAWTHY_API_URL;

    mock.method(config, 'get', (key: string) => {
      return key === 'apiUrl' ? 'https://config.example.com' : undefined;
    });

    assert.strictEqual(getApiUrl(), 'https://config.example.com');
  });

  it('should fall back to the real default production URL when env var and config value are unset', async () => {
    process.env = { ...originalEnv };
    delete process.env.PAWTHY_API_URL;

    // Verify both getApiUrl() fallback and a fresh Conf store's actual default
    mock.method(config, 'get', () => undefined);
    assert.strictEqual(getApiUrl(), DEFAULT_API_URL);

    const tempStoreDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pawthy-conf-default-'));
    try {
      const freshStore = new Conf<{ apiUrl?: string }>({
        cwd: tempStoreDir,
        projectName: 'pawthy-default-test',
        defaults: { apiUrl: DEFAULT_API_URL },
      });
      assert.strictEqual(freshStore.get('apiUrl'), 'https://purrmission.infra.purrfecthq.com');
    } finally {
      await fs.promises.rm(tempStoreDir, { recursive: true, force: true });
    }
  });

  describe('findProjectRoot', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pawthy-find-root-'));
    });

    afterEach(async () => {
      try {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    });

    it('should return starting directory if .pawthyrc exists', async () => {
      await fs.promises.writeFile(path.join(tempDir, '.pawthyrc'), '{}');
      assert.strictEqual(findProjectRoot(tempDir), tempDir);
    });

    it('should walk up to find .pawthyrc in parent directory', async () => {
      await fs.promises.writeFile(path.join(tempDir, '.pawthyrc'), '{}');
      const subDir = path.join(tempDir, 'sub1', 'sub2');
      await fs.promises.mkdir(subDir, { recursive: true });
      assert.strictEqual(findProjectRoot(subDir), tempDir);
    });

    it('should walk up to find .git in parent directory', async () => {
      await fs.promises.mkdir(path.join(tempDir, '.git'), { recursive: true });
      const subDir = path.join(tempDir, 'sub1', 'sub2');
      await fs.promises.mkdir(subDir, { recursive: true });
      assert.strictEqual(findProjectRoot(subDir), tempDir);
    });

    it('should fallback to the resolved startDir if no project root indicators are found', () => {
      assert.strictEqual(findProjectRoot(tempDir), path.resolve(tempDir));
    });

    it('should return starting directory if .pawthy directory exists', async () => {
      await fs.promises.mkdir(path.join(tempDir, '.pawthy'), { recursive: true });
      assert.strictEqual(findProjectRoot(tempDir), tempDir);
    });

    it('should not match .pawthy if it is a file, not a directory', async () => {
      await fs.promises.writeFile(path.join(tempDir, '.pawthy'), 'fake file');
      assert.strictEqual(findProjectRoot(tempDir), path.resolve(tempDir));
    });
  });

  describe('local config security, warnings & token lifecycle', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pawthy-local-cfg-'));
      mock.method(process, 'cwd', () => tempDir);
      mock.method(config, 'get', () => undefined);
    });

    afterEach(async () => {
      try {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    });

    it('writes local config atomically and hardens existing permissive .pawthy dir to 0700/0600', async () => {
      const pawthyDir = path.join(tempDir, '.pawthy');
      await fs.promises.mkdir(pawthyDir, { recursive: true });
      await fs.promises.chmod(pawthyDir, 0o755);
      await fs.promises.writeFile(path.join(tempDir, '.gitignore'), 'node_modules\n');

      const stderr: string[] = [];
      const stdout: string[] = [];
      mock.method(console, 'error', (msg: string) => stderr.push(msg));
      mock.method(console, 'log', (msg: string) => stdout.push(msg));

      setToken('local-secret-tok', 'local');

      assert.strictEqual(stdout.length, 0, 'Must never write config warnings/notes to stdout');
      assert.ok(stderr.some((line) => line.includes('.gitignore')));

      const dirMode = fs.statSync(pawthyDir).mode & 0o777;
      const fileMode = fs.statSync(path.join(pawthyDir, 'config.json')).mode & 0o777;
      assert.strictEqual(dirMode, 0o700);
      assert.strictEqual(fileMode, 0o600);
      assert.deepStrictEqual(getTokenWithSource(), {
        token: 'local-secret-tok',
        source: 'local',
      });
    });

    it('warns on stderr (never stdout) when .pawthy/config.json contains JSON null or primitives', async () => {
      const pawthyDir = path.join(tempDir, '.pawthy');
      await fs.promises.mkdir(pawthyDir, { recursive: true });
      await fs.promises.writeFile(path.join(pawthyDir, 'config.json'), 'null');

      const stderr: string[] = [];
      const stdout: string[] = [];
      mock.method(console, 'error', (msg: string) => stderr.push(msg));
      mock.method(console, 'log', (msg: string) => stdout.push(msg));

      assert.strictEqual(getToken(), undefined);
      assert.strictEqual(stdout.length, 0);
      assert.ok(stderr.some((line) => line.includes('Expected a JSON object')));
    });

    it('warns on stderr (never stdout) when .pawthy/config.json is malformed JSON', async () => {
      const pawthyDir = path.join(tempDir, '.pawthy');
      await fs.promises.mkdir(pawthyDir, { recursive: true });
      await fs.promises.writeFile(path.join(pawthyDir, 'config.json'), '{not-json');

      const stderr: string[] = [];
      const stdout: string[] = [];
      mock.method(console, 'error', (msg: string) => stderr.push(msg));
      mock.method(console, 'log', (msg: string) => stdout.push(msg));

      assert.strictEqual(getToken(), undefined);
      assert.strictEqual(stdout.length, 0);
      assert.ok(stderr.some((line) => line.includes('Could not read local config')));
    });

    it('clears local and global tokens cleanly via clearLocalToken and clearGlobalToken', async () => {
      const pawthyDir = path.join(tempDir, '.pawthy');
      await fs.promises.mkdir(pawthyDir, { recursive: true });
      const configPath = path.join(pawthyDir, 'config.json');
      await fs.promises.writeFile(configPath, JSON.stringify({ token: 'tok-local' }));

      assert.strictEqual(clearLocalToken(), true);
      assert.strictEqual(fs.existsSync(configPath), false);
      assert.strictEqual(clearLocalToken(), false);

      let deletedKey: string | undefined;
      mock.method(config, 'get', (key: string) => (key === 'token' ? 'tok-global' : undefined));
      mock.method(config, 'delete', (key: string) => {
        deletedKey = key;
      });
      assert.strictEqual(clearGlobalToken(), true);
      assert.strictEqual(deletedKey, 'token');
    });
  });

  describe('getProjectConfig', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pawthy-get-config-'));
      mock.method(process, 'cwd', () => tempDir);
    });

    afterEach(async () => {
      try {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    });

    it('should return null if neither config file exists', async () => {
      const result = await getProjectConfig();
      assert.strictEqual(result, null);
    });

    it('should load .pawthyrc if it exists', async () => {
      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify({ projectId: 'project-1', envId: 'env-1', keys: ['KEY_1'] })
      );

      const result = await getProjectConfig();
      assert.deepStrictEqual(result, { projectId: 'project-1', envId: 'env-1', keys: ['KEY_1'] });
    });

    it('should load and merge both .pawthyrc and .pawthyrc.local', async () => {
      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify({ projectId: 'project-1', envId: 'env-1', keys: ['KEY_1'] })
      );
      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc.local'),
        JSON.stringify({ envId: 'env-override', keys: ['KEY_OVERRIDE'], syncKeys: ['SK_1'] })
      );

      const result = await getProjectConfig();
      assert.deepStrictEqual(result, {
        projectId: 'project-1',
        envId: 'env-override',
        keys: ['KEY_OVERRIDE'],
        syncKeys: ['SK_1'],
      });
    });

    it('throws PawthyCliError (never process.exit) for malformed or invalid .pawthyrc shape', async () => {
      await fs.promises.writeFile(path.join(tempDir, '.pawthyrc'), '{invalid');
      await assert.rejects(
        () => getProjectConfig(),
        (err: unknown) => err instanceof PawthyCliError && /malformed/.test(err.message)
      );

      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify(['not-an-object'])
      );
      await assert.rejects(
        () => getProjectConfig(),
        (err: unknown) =>
          err instanceof PawthyCliError && /Expected a JSON object/.test(err.message)
      );

      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify({ projectId: 123 })
      );
      await assert.rejects(
        () => getProjectConfig(),
        (err: unknown) => err instanceof PawthyCliError && /Invalid 'projectId'/.test(err.message)
      );

      await fs.promises.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify({ keys: ['GOOD', 42] })
      );
      await assert.rejects(
        () => getProjectConfig(),
        (err: unknown) => err instanceof PawthyCliError && /Invalid 'keys'/.test(err.message)
      );
    });
  });
});
