import { describe, it, mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { pushCommand } from './push.js';
import { config } from '../config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseSecretsBody(init?: RequestInit): Record<string, string> {
  const parsed = JSON.parse(String(init?.body ?? '{}')) as { secrets?: Record<string, string> };
  return parsed.secrets ?? {};
}

describe('Push Command', () => {
  let exitCode: number | null = null;
  let tempDir: string;

  beforeEach(async () => {
    exitCode = null;

    pushCommand.setOptionValueWithSource('file', undefined, 'default');
    pushCommand.setOptionValueWithSource('format', undefined, 'default');
    pushCommand.setOptionValueWithSource('force', undefined, 'default');
    pushCommand.setOptionValueWithSource('projectId', undefined, 'default');
    pushCommand.setOptionValueWithSource('envId', undefined, 'default');
    pushCommand.setOptionValueWithSource('keys', undefined, 'default');
    pushCommand.setOptionValueWithSource('env', undefined, 'default');
    pushCommand.setOptionValue('keys', undefined);

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy test space-push-'));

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
    await fs.writeFile(path.join(tempDir, '.env'), 'MY_VAR=value');
  });

  afterEach(async () => {
    mock.restoreAll();
    delete process.env.PAWTHY_PROJECT_ID;
    delete process.env.PAWTHY_ENV_ID;

    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('should prioritize CLI flags over env vars and .pawthyrc', async () => {
    let requestedUrl = '';
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ success: true });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync([
      'node',
      'pawthy',
      'push',
      '--force',
      '-p',
      'flag-project',
      '-e',
      'flag-env',
    ]);

    assert.ok(requestedUrl.includes('/projects/flag-project/environments/flag-env/secrets'));
  });

  it('URI-encodes projectId and envId in push URL', async () => {
    let requestedUrl = '';
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync([
      'node',
      'pawthy',
      'push',
      '--force',
      '-p',
      'proj/1',
      '-e',
      'env 2',
    ]);

    assert.strictEqual(
      requestedUrl,
      'http://localhost:3000/api/projects/proj%2F1/environments/env%202/secrets'
    );
  });

  it('should prioritize .pawthyrc over env vars', async () => {
    let requestedUrl = '';
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ success: true });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);

    assert.ok(requestedUrl.includes('/projects/test-project/environments/test-env/secrets'));
  });

  it('should use env vars if .pawthyrc is missing', async () => {
    let requestedUrl = '';
    await fs.unlink(path.join(tempDir, '.pawthyrc'));
    process.env.PAWTHY_PROJECT_ID = 'env-project';
    process.env.PAWTHY_ENV_ID = 'env-env';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({ success: true });
    });

    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);

    assert.ok(requestedUrl.includes('/projects/env-project/environments/env-env/secrets'));
  });

  it('should exit with code 1 if project ID or environment ID is missing and no .pawthyrc', async () => {
    await fs.unlink(path.join(tempDir, '.pawthyrc'));
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await assert.rejects(
      () => pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
  });

  it('should support whitelisting via CLI keys flag, .pawthyrc, .pawthyrc.local, and syncKeys', async () => {
    let pushedSecrets: Record<string, string> = {};
    await fs.writeFile(
      path.join(tempDir, '.env'),
      ['DATABASE_URL=postgres://localhost/db', 'API_KEY=secret-key', 'LOCAL_VAR=123'].join('\n')
    );

    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      pushedSecrets = parseSecretsBody(init);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    // 1. CLI --keys
    await pushCommand.parseAsync([
      'node',
      'pawthy',
      'push',
      '--force',
      '-k',
      'DATABASE_URL, API_KEY',
    ]);
    assert.deepStrictEqual(pushedSecrets, {
      DATABASE_URL: 'postgres://localhost/db',
      API_KEY: 'secret-key',
    });

    // 2. .pawthyrc keys
    pushCommand.setOptionValueWithSource('keys', undefined, 'default');
    pushCommand.setOptionValue('keys', undefined);
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc'),
      JSON.stringify({ projectId: 'test-project', envId: 'test-env', keys: ['DATABASE_URL'] })
    );
    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);
    assert.deepStrictEqual(pushedSecrets, { DATABASE_URL: 'postgres://localhost/db' });

    // 3. .pawthyrc.local override
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc.local'),
      JSON.stringify({ keys: ['API_KEY'] })
    );
    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);
    assert.deepStrictEqual(pushedSecrets, { API_KEY: 'secret-key' });

    // 4. syncKeys alias
    await fs.unlink(path.join(tempDir, '.pawthyrc.local'));
    await fs.writeFile(
      path.join(tempDir, '.pawthyrc'),
      JSON.stringify({ projectId: 'test-project', envId: 'test-env', syncKeys: ['DATABASE_URL'] })
    );
    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);
    assert.deepStrictEqual(pushedSecrets, { DATABASE_URL: 'postgres://localhost/db' });
  });

  it('should load merged secrets from cascading env files and report which files were loaded', async () => {
    let pushedSecrets: Record<string, string> = {};
    const logs: string[] = [];

    await fs.writeFile(path.join(tempDir, '.env'), 'VAR1=base\nVAR2=base\nVAR3=base');
    await fs.writeFile(path.join(tempDir, '.env.development'), 'VAR1=dev');
    await fs.writeFile(path.join(tempDir, '.env.local'), 'VAR2=local');
    await fs.writeFile(path.join(tempDir, '.env.development.local'), 'VAR3=dev_local');

    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      pushedSecrets = parseSecretsBody(init);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', (msg: string) => logs.push(msg));
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force', '-E', 'development']);

    assert.deepStrictEqual(pushedSecrets, {
      VAR1: 'dev',
      VAR2: 'local',
      VAR3: 'dev_local',
    });
    assert.ok(
      logs.some(
        (line) =>
          line.includes('.env') &&
          line.includes('.env.development') &&
          line.includes('.env.local') &&
          line.includes('.env.development.local')
      ),
      'Should clearly report which cascading env files were loaded'
    );
  });

  it('handles missing intermediate cascading files and disambiguates -E vs -e', async () => {
    let requestedUrl = '';
    let pushedSecrets: Record<string, string> = {};

    await fs.writeFile(path.join(tempDir, '.env'), 'BASE=1\nOVERRIDE=base');
    await fs.writeFile(
      path.join(tempDir, '.env.staging.local'),
      'OVERRIDE=stg_local\nLOCAL_SECRET=secret'
    );

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      pushedSecrets = parseSecretsBody(init);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync([
      'node',
      'pawthy',
      'push',
      '--force',
      '-E',
      'staging',
      '-p',
      'remote_proj',
      '-e',
      'remote_env',
    ]);

    assert.ok(requestedUrl.includes('/projects/remote_proj/environments/remote_env/secrets'));
    assert.deepStrictEqual(pushedSecrets, {
      BASE: '1',
      OVERRIDE: 'stg_local',
      LOCAL_SECRET: 'secret',
    });
  });

  it('exits gracefully when zero candidate env files exist', async () => {
    await fs.unlink(path.join(tempDir, '.env'));
    let putCalled = false;
    mock.method(globalThis, 'fetch', async () => {
      putCalled = true;
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force', '-E', 'staging']);

    assert.strictEqual(putCalled, false);
    assert.strictEqual(exitCode, null);
  });

  it('should support standard cascading (.env < .env.local) when --env flag is not passed', async () => {
    let pushedSecrets: Record<string, string> = {};
    await fs.writeFile(path.join(tempDir, '.env'), 'FOO=base\nBAR=base');
    await fs.writeFile(path.join(tempDir, '.env.local'), 'FOO=local');

    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      pushedSecrets = parseSecretsBody(init);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']);

    assert.deepStrictEqual(pushedSecrets, { FOO: 'local', BAR: 'base' });
  });

  it('should preserve explicit -f flag override over cascading env loader', async () => {
    let pushedSecrets: Record<string, string> = {};
    await fs.writeFile(path.join(tempDir, '.env'), 'FOO=base');
    await fs.writeFile(path.join(tempDir, '.env.local'), 'FOO=local');
    await fs.writeFile(path.join(tempDir, 'custom.env'), 'FOO=custom');

    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      pushedSecrets = parseSecretsBody(init);
      return jsonResponse({ success: true });
    });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await pushCommand.parseAsync([
      'node',
      'pawthy',
      'push',
      '--force',
      '-f',
      'custom.env',
      '-E',
      'development',
    ]);

    assert.deepStrictEqual(pushedSecrets, { FOO: 'custom' });
  });

  it('exits with code 1 when explicit -f file does not exist', async () => {
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});

    await assert.rejects(
      () => pushCommand.parseAsync(['node', 'pawthy', 'push', '--force', '-f', 'missing.env']),
      /process.exit called with 1/
    );
    assert.strictEqual(exitCode, 1);
  });

  it('should display informative error message on 403 Forbidden response without asking to re-login', async () => {
    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({ error: 'INSUFFICIENT_PERMISSIONS' }, 403)
    );

    const consoleErrors: string[] = [];
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', (msg: string) => consoleErrors.push(msg));

    await assert.rejects(
      () => pushCommand.parseAsync(['node', 'pawthy', 'push', '--force']),
      /process.exit called with 1/
    );

    assert.strictEqual(exitCode, 1);
    assert.ok(
      consoleErrors.some((e) =>
        e.includes("Error: Insufficient permissions to push secrets to environment 'test-env'")
      )
    );
    assert.ok(
      !consoleErrors.some((e) => e.includes('Session expired. Please run `pawthy login` again.'))
    );
  });
});
