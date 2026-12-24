import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  resolveFileAndFormat,
  flattenSecrets,
  deserializeSecrets,
  serializeSecrets,
  getDefaultFilename,
  type SecretFormat,
} from './format.js';
import { pullCommand } from './commands/pull.js';
import { pushCommand } from './commands/push.js';
import { config } from './config.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Format Module (Issue #64)', () => {
  describe('getDefaultFilename', () => {
    it('returns correct default filename for each format', () => {
      assert.strictEqual(getDefaultFilename('env'), '.env');
      assert.strictEqual(getDefaultFilename('json'), 'secrets.json');
      assert.strictEqual(getDefaultFilename('yaml'), 'secrets.yaml');
      assert.strictEqual(getDefaultFilename('toml'), 'secrets.toml');
    });
  });

  describe('resolveFileAndFormat', () => {
    it('defaults to .env and env format when no options provided', () => {
      assert.deepStrictEqual(resolveFileAndFormat(undefined, undefined), {
        file: '.env',
        format: 'env',
      });
    });

    it('resolves explicit format flag with default file names', () => {
      assert.deepStrictEqual(resolveFileAndFormat(undefined, 'json'), {
        file: 'secrets.json',
        format: 'json',
      });
      assert.deepStrictEqual(resolveFileAndFormat(undefined, 'yaml'), {
        file: 'secrets.yaml',
        format: 'yaml',
      });
      assert.deepStrictEqual(resolveFileAndFormat(undefined, 'yml'), {
        file: 'secrets.yaml',
        format: 'yaml',
      });
      assert.deepStrictEqual(resolveFileAndFormat(undefined, 'toml'), {
        file: 'secrets.toml',
        format: 'toml',
      });
      assert.deepStrictEqual(resolveFileAndFormat(undefined, 'env'), {
        file: '.env',
        format: 'env',
      });
    });

    it('auto-detects format from file extension', () => {
      assert.deepStrictEqual(resolveFileAndFormat('custom.json'), {
        file: 'custom.json',
        format: 'json',
      });
      assert.deepStrictEqual(resolveFileAndFormat('custom.yaml'), {
        file: 'custom.yaml',
        format: 'yaml',
      });
      assert.deepStrictEqual(resolveFileAndFormat('custom.yml'), {
        file: 'custom.yml',
        format: 'yaml',
      });
      assert.deepStrictEqual(resolveFileAndFormat('custom.toml'), {
        file: 'custom.toml',
        format: 'toml',
      });
      assert.deepStrictEqual(resolveFileAndFormat('.env'), { file: '.env', format: 'env' });
      assert.deepStrictEqual(resolveFileAndFormat('.env.local'), {
        file: '.env.local',
        format: 'env',
      });
      assert.deepStrictEqual(resolveFileAndFormat('.env.staging.local'), {
        file: '.env.staging.local',
        format: 'env',
      });
      assert.deepStrictEqual(resolveFileAndFormat('my_secrets.env'), {
        file: 'my_secrets.env',
        format: 'env',
      });
    });

    it('prioritizes explicit format flag over file extension', () => {
      assert.deepStrictEqual(resolveFileAndFormat('config.txt', 'json'), {
        file: 'config.txt',
        format: 'json',
      });
      assert.deepStrictEqual(resolveFileAndFormat('config.json', 'yaml'), {
        file: 'config.json',
        format: 'yaml',
      });
      assert.deepStrictEqual(resolveFileAndFormat('config.toml', 'yml'), {
        file: 'config.toml',
        format: 'yaml',
      });
    });

    it('throws error for unsupported format string', () => {
      assert.throws(
        () => resolveFileAndFormat(undefined, 'xml'),
        (err: Error) =>
          err.message.includes("Unsupported format 'xml'") &&
          err.message.includes('Supported formats are: env, json, yaml, toml')
      );
    });

    it('throws error when format auto-detection fails for unrecognized extension', () => {
      assert.throws(
        () => resolveFileAndFormat('secrets.conf', undefined),
        (err: Error) =>
          err.message.includes("Could not auto-detect file format for 'secrets.conf'") &&
          err.message.includes('Please specify --format')
      );
    });
  });

  describe('flattenSecrets and primitive coercion', () => {
    it('coerces primitive numbers, booleans, and nulls to string', () => {
      assert.deepStrictEqual(
        flattenSecrets({
          str: 'hello',
          num: 123,
          boolTrue: true,
          boolFalse: false,
          nullVal: null,
        }),
        {
          str: 'hello',
          num: '123',
          boolTrue: 'true',
          boolFalse: 'false',
          nullVal: '',
        }
      );
    });

    it('flattens nested object structures with dot notation', () => {
      assert.deepStrictEqual(
        flattenSecrets({
          app: { name: 'Purrmission', port: 3000 },
          database: { connection: { host: 'localhost', ssl: false } },
        }),
        {
          'app.name': 'Purrmission',
          'app.port': '3000',
          'database.connection.host': 'localhost',
          'database.connection.ssl': 'false',
        }
      );
    });
  });

  describe('deserializeSecrets & quote handling', () => {
    it('deserializes .env format content', () => {
      assert.deepStrictEqual(deserializeSecrets('FOO=bar\nBAZ=123\n', 'env', '.env'), {
        FOO: 'bar',
        BAZ: '123',
      });
    });

    it('only unescapes \\" inside double-quoted .env values and keeps backslashes literal inside single quotes', () => {
      const content = [
        'DOUBLE="hello \\"world\\""',
        'SINGLE=\'hello \\"world\\"\'',
        "SINGLE_TRAILING_BS='C:\\path\\'",
        'UNQUOTED=foo\\"bar',
        'export EXPORTED_DBL="say \\"hi\\""',
      ].join('\n');

      const parsed = deserializeSecrets(content, 'env', '.env');
      assert.strictEqual(parsed.DOUBLE, 'hello "world"');
      assert.strictEqual(parsed.SINGLE, 'hello \\"world\\"');
      assert.strictEqual(parsed.SINGLE_TRAILING_BS, 'C:\\path\\');
      assert.strictEqual(parsed.UNQUOTED, 'foo\\"bar');
      assert.strictEqual(parsed.EXPORTED_DBL, 'say "hi"');
    });

    it('preserves trailing backslash single-quoted values during mergeEnvSecrets', () => {
      const existing = "WIN_PATH='C:\\old\\' # keep comment\n";
      const merged = serializeSecrets({ WIN_PATH: 'C:\\new\\' }, 'env', existing);
      assert.strictEqual(merged, "WIN_PATH='C:\\new\\' # keep comment\n");
    });

    it('deserializes JSON, YAML, and TOML format content with flattening', () => {
      assert.deepStrictEqual(
        deserializeSecrets(
          JSON.stringify({ FOO: 'bar', PORT: 8080, DEBUG: true, db: { host: 'localhost' } }),
          'json',
          'secrets.json'
        ),
        { FOO: 'bar', PORT: '8080', DEBUG: 'true', 'db.host': 'localhost' }
      );
      assert.deepStrictEqual(
        deserializeSecrets(
          'FOO: bar\nPORT: 8080\ndb:\n  host: localhost\n',
          'yaml',
          'secrets.yaml'
        ),
        { FOO: 'bar', PORT: '8080', 'db.host': 'localhost' }
      );
      assert.deepStrictEqual(
        deserializeSecrets(
          'FOO = "bar"\nPORT = 8080\n[db]\nhost = "localhost"\n',
          'toml',
          'secrets.toml'
        ),
        { FOO: 'bar', PORT: '8080', 'db.host': 'localhost' }
      );
    });

    it('returns empty object for empty content', () => {
      assert.deepStrictEqual(deserializeSecrets('', 'json', 'secrets.json'), {});
      assert.deepStrictEqual(deserializeSecrets('  \n ', 'yaml', 'secrets.yaml'), {});
      assert.deepStrictEqual(deserializeSecrets('', 'toml', 'secrets.toml'), {});
    });

    it('throws error for malformed JSON, YAML, and TOML syntax', () => {
      assert.throws(
        () => deserializeSecrets('{ invalid json ', 'json', 'secrets.json'),
        /Could not parse JSON file at secrets.json/
      );
      assert.throws(
        () => deserializeSecrets('FOO: [unclosed array', 'yaml', 'secrets.yaml'),
        /Could not parse YAML file at secrets.yaml/
      );
      assert.throws(
        () => deserializeSecrets('FOO = invalid toml', 'toml', 'secrets.toml'),
        /Could not parse TOML file at secrets.toml/
      );
    });

    it('throws error when top-level structure is not a key-value object', () => {
      assert.throws(
        () => deserializeSecrets('[1, 2, 3]', 'json', 'secrets.json'),
        /Top-level structure must be a key-value object\./
      );
      assert.throws(
        () => deserializeSecrets('"just a string"', 'json', 'secrets.json'),
        /Top-level structure must be a key-value object\./
      );
      assert.throws(
        () => deserializeSecrets('- item1\n- item2', 'yaml', 'secrets.yaml'),
        /Top-level structure must be a key-value object\./
      );
    });
  });

  describe('serializeSecrets & Roundtripping', () => {
    const specialSecrets: Record<string, string> = {
      API_KEY: 'secret_123',
      EQUALS_KEY: 'abc=def=123',
      COLON_KEY: 'http://localhost:8080/api:v1',
      DOUBLE_QUOTE_KEY: 'say "hello" world',
      SINGLE_QUOTE_KEY: "don't stop believing",
      HASH_KEY: 'color#ff0000#bg',
      NEWLINE_KEY: 'line1\nline2\nline3',
      CRLF_KEY: 'line1\r\nline2',
      SPACES_KEY: '   leading and trailing spaces   ',
      UNICODE_KEY: 'Pawthy Secrets €100 日本語',
      EMPTY_KEY: '',
      COMBINED_KEY: 'a=b:c "d" \'e\' #f \n g',
    };

    const formats: SecretFormat[] = ['env', 'json', 'yaml', 'toml'];

    for (const fmt of formats) {
      it(`roundtrips special characters, CRLF, and unicode in ${fmt.toUpperCase()}`, () => {
        const serialized = serializeSecrets(specialSecrets, fmt);
        const deserialized = deserializeSecrets(serialized, fmt, `test.${fmt}`);

        const expected =
          fmt === 'env'
            ? { ...specialSecrets, CRLF_KEY: specialSecrets.CRLF_KEY.replace(/\r\n/g, '\n') }
            : specialSecrets;
        assert.deepStrictEqual(deserialized, expected);
      });
    }

    it('merges secrets into existing JSON, YAML, and TOML files', () => {
      const base = { API_KEY: 'new_key', PORT: '3000' };
      assert.deepStrictEqual(
        deserializeSecrets(
          serializeSecrets(base, 'json', JSON.stringify({ EXISTING: 'old', API_KEY: 'old' })),
          'json',
          'secrets.json'
        ),
        { EXISTING: 'old', API_KEY: 'new_key', PORT: '3000' }
      );
      assert.deepStrictEqual(
        deserializeSecrets(
          serializeSecrets(base, 'yaml', 'EXISTING: old\nAPI_KEY: old\n'),
          'yaml',
          'secrets.yaml'
        ),
        { EXISTING: 'old', API_KEY: 'new_key', PORT: '3000' }
      );
      assert.deepStrictEqual(
        deserializeSecrets(
          serializeSecrets(base, 'toml', 'EXISTING = "old"\nAPI_KEY = "old"\n'),
          'toml',
          'secrets.toml'
        ),
        { EXISTING: 'old', API_KEY: 'new_key', PORT: '3000' }
      );
    });
  });

  describe('CLI Multi-Format Integration', () => {
    let tempDir: string;
    let exitCode: number | null = null;
    let consoleLogs: string[] = [];
    let consoleErrors: string[] = [];

    beforeEach(async () => {
      exitCode = null;
      consoleLogs = [];
      consoleErrors = [];

      pullCommand.setOptionValueWithSource('file', undefined, 'default');
      pullCommand.setOptionValueWithSource('format', undefined, 'default');
      pullCommand.setOptionValueWithSource('projectId', undefined, 'default');
      pullCommand.setOptionValueWithSource('envId', undefined, 'default');
      pullCommand.setOptionValueWithSource('keys', undefined, 'default');
      pullCommand.setOptionValueWithSource('merge', undefined, 'default');
      pullCommand.setOptionValueWithSource('env', undefined, 'default');

      pushCommand.setOptionValueWithSource('file', undefined, 'default');
      pushCommand.setOptionValueWithSource('format', undefined, 'default');
      pushCommand.setOptionValueWithSource('force', undefined, 'default');
      pushCommand.setOptionValueWithSource('projectId', undefined, 'default');
      pushCommand.setOptionValueWithSource('envId', undefined, 'default');
      pushCommand.setOptionValueWithSource('keys', undefined, 'default');
      pushCommand.setOptionValueWithSource('env', undefined, 'default');

      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pawthy-format-test-'));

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

      mock.method(console, 'log', (msg: string) => {
        consoleLogs.push(msg);
      });
      mock.method(console, 'error', (msg: string) => {
        consoleErrors.push(msg);
      });

      await fs.writeFile(
        path.join(tempDir, '.pawthyrc'),
        JSON.stringify({ projectId: 'test-proj', envId: 'test-env' })
      );
    });

    afterEach(async () => {
      mock.restoreAll();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    it('pawthy pull with --format json writes secrets.json', async () => {
      mock.method(globalThis, 'fetch', async () =>
        jsonResponse({ secrets: { DB_HOST: 'localhost', PORT: '5432' } })
      );

      await pullCommand.parseAsync(['node', 'pawthy', 'pull', '-F', 'json']);

      const fileContent = await fs.readFile(path.join(tempDir, 'secrets.json'), 'utf-8');
      assert.deepStrictEqual(JSON.parse(fileContent), { DB_HOST: 'localhost', PORT: '5432' });
    });

    it('pawthy pull auto-detects .yaml file extension', async () => {
      mock.method(globalThis, 'fetch', async () => jsonResponse({ secrets: { SERVICE: 'auth' } }));

      await pullCommand.parseAsync(['node', 'pawthy', 'pull', '-f', 'config.yaml']);

      const fileContent = await fs.readFile(path.join(tempDir, 'config.yaml'), 'utf-8');
      assert.ok(fileContent.includes('SERVICE: auth'));
    });

    it('pawthy push reads and parses .toml file', async () => {
      await fs.writeFile(path.join(tempDir, 'secrets.toml'), 'KEY = "value_123"\nNUM = 42\n');

      let pushedPayload: Record<string, string> | null = null;
      mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as { secrets: Record<string, string> };
        pushedPayload = parsed.secrets;
        return jsonResponse({ success: true });
      });

      await pushCommand.parseAsync(['node', 'pawthy', 'push', '-f', 'secrets.toml', '--force']);

      assert.deepStrictEqual(pushedPayload, { KEY: 'value_123', NUM: '42' });
    });

    it('pawthy push with explicit --format json overrides file extension', async () => {
      await fs.writeFile(
        path.join(tempDir, 'secrets.txt'),
        JSON.stringify({ CUSTOM_KEY: 'custom_val' })
      );

      let pushedPayload: Record<string, string> | null = null;
      mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as { secrets: Record<string, string> };
        pushedPayload = parsed.secrets;
        return jsonResponse({ success: true });
      });

      await pushCommand.parseAsync([
        'node',
        'pawthy',
        'push',
        '-f',
        'secrets.txt',
        '-F',
        'json',
        '--force',
      ]);

      assert.deepStrictEqual(pushedPayload, { CUSTOM_KEY: 'custom_val' });
    });

    it('pawthy push fails gracefully on invalid format string', async () => {
      await assert.rejects(
        () => pushCommand.parseAsync(['node', 'pawthy', 'push', '-F', 'invalidFormat']),
        /process.exit called with 1/
      );
      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes("Unsupported format 'invalidFormat'")));
    });

    it('pawthy push fails gracefully on unknown file extension without format flag', async () => {
      await assert.rejects(
        () => pushCommand.parseAsync(['node', 'pawthy', 'push', '-f', 'secrets.unknown']),
        /process.exit called with 1/
      );
      assert.strictEqual(exitCode, 1);
      assert.ok(
        consoleErrors.some((e) =>
          e.includes("Could not auto-detect file format for 'secrets.unknown'")
        )
      );
    });

    it('pawthy push fails gracefully on syntax error in JSON file', async () => {
      await fs.writeFile(path.join(tempDir, 'secrets.json'), '{ bad json content ');
      await assert.rejects(
        () => pushCommand.parseAsync(['node', 'pawthy', 'push', '-f', 'secrets.json']),
        /process.exit called with 1/
      );
      assert.strictEqual(exitCode, 1);
      assert.ok(consoleErrors.some((e) => e.includes('Could not parse JSON file at')));
    });
  });
});
