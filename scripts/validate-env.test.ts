import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';

describe('validate-env.cjs', () => {
  const tempDir = path.join(os.tmpdir(), `purrmission-test-${Date.now()}`);
  const scriptPath = path.resolve(process.cwd(), 'scripts/validate-env.cjs');

  before(() => {
    fs.mkdirSync(tempDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runValidator(envContent: string | null) {
    const testEnvPath = path.join(tempDir, '.env.test');
    if (envContent !== null) {
      fs.writeFileSync(testEnvPath, envContent);
    }

    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ENV_PATH_OVERRIDE: envContent !== null ? testEnvPath : '/non/existent/.env',
    };

    return spawnSync('node', [scriptPath], {
      cwd: process.cwd(), // Run in root to find node_modules
      env: childEnv,
      encoding: 'utf-8',
    });
  }

  it('should fail if .env is missing', () => {
    const result = runValidator(null);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('CRITICAL: .env file missing'));
  });

  it('should pass with a perfectly valid configuration', () => {
    const validEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prod.db"
        `;
    const result = runValidator(validEnv);
    assert.strictEqual(result.status, 0, `Failed: ${result.stderr}`);
    assert.ok(result.stdout.includes('validation passed'));
  });

  it('should fail if a required key is missing', () => {
    const invalidEnv = `
DISCORD_BOT_TOKEN=token123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prod.db"
        `;
    const result = runValidator(invalidEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('DISCORD_CLIENT_ID is required'));
  });

  it('should fail if ENCRYPTION_KEY is not 64 hex characters', () => {
    const invalidEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=tooshort
DATABASE_URL="file:../data/prod.db"
        `;
    const result = runValidator(invalidEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('ENCRYPTION_KEY must be a 64-character hexadecimal string'));
  });

  it('should fail if DATABASE_URL points to prisma/ directory', () => {
    const fragileEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:./prisma/dev.db"
        `;
    const result = runValidator(fragileEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('points to a volatile directory'));
  });

  it('should fail if DATABASE_URL is not in a data/ directory', () => {
    const invalidDirEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:./mydb.sqlite"
        `;
    const result = runValidator(invalidDirEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('must point to a file inside a "data/" directory'));
  });

  it('should NOT fail for valid paths containing the string "prisma" but not as a segment', () => {
    const edgeCaseEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prisma-backup.db"
        `;
    const result = runValidator(edgeCaseEnv);
    assert.strictEqual(
      result.status,
      0,
      `Edge case failed but should have passed: ${result.stderr}`
    );
  });

  const validProdBase = `
NODE_ENV=production
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prod.db"
CREDENTIAL_HMAC_KEYS_JSON='{"cred-v1":"${'c'.repeat(32)}"}'
CREDENTIAL_HMAC_ACTIVE_KEY_ID=cred-v1
AUDIT_INTEGRITY_KEY=${'b'.repeat(64)}
OUTBOX_INTEGRITY_KEY=${'d'.repeat(64)}
AUDIT_RETENTION_DAYS=365
BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'
BACKUP_ACTIVE_KEY_ID=backup-v1
BACKUP_OFFSITE_DIR=/mnt/purrmission-offsite
`;

  it('should pass with a complete valid production configuration', () => {
    const result = runValidator(validProdBase);
    assert.strictEqual(result.status, 0, `Production config failed: ${result.stderr}`);
    assert.ok(result.stdout.includes('validation passed'));
  });

  it('should fail in production when credential, integrity, retention, or backup keys are missing', () => {
    const minimalProdEnv = `
NODE_ENV=production
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prod.db"
`;
    const result = runValidator(minimalProdEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('CREDENTIAL_HMAC_KEYS_JSON is required in production'));
    assert.ok(result.stderr.includes('AUDIT_INTEGRITY_KEY is required in production'));
    assert.ok(result.stderr.includes('OUTBOX_INTEGRITY_KEY is required in production'));
    assert.ok(result.stderr.includes('AUDIT_RETENTION_DAYS is required in production'));
    assert.ok(result.stderr.includes('BACKUP_ENCRYPTION_KEYS_JSON is required in production'));
    assert.ok(result.stderr.includes('BACKUP_OFFSITE_DIR is required in production'));
  });

  it('should fail if AUDIT_INTEGRITY_KEY and OUTBOX_INTEGRITY_KEY are identical', () => {
    const duplicateKeyEnv = validProdBase.replace(
      `OUTBOX_INTEGRITY_KEY=${'d'.repeat(64)}`,
      `OUTBOX_INTEGRITY_KEY=${'b'.repeat(64)}`
    );
    const result = runValidator(duplicateKeyEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('purpose-separated'));
  });

  it('should fail if CREDENTIAL_HMAC_ACTIVE_KEY_ID is absent or secret is too short', () => {
    const badRingEnv = validProdBase
      .replace(
        `CREDENTIAL_HMAC_KEYS_JSON='{"cred-v1":"${'c'.repeat(32)}"}'`,
        `CREDENTIAL_HMAC_KEYS_JSON='{"other":"short"}'`
      )
      .replace('CREDENTIAL_HMAC_ACTIVE_KEY_ID=cred-v1', 'CREDENTIAL_HMAC_ACTIVE_KEY_ID=cred-v1');
    const result = runValidator(badRingEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('at least 32 bytes'));
    assert.ok(result.stderr.includes('CREDENTIAL_HMAC_ACTIVE_KEY_ID is absent'));
  });

  it('should fail if BACKUP_ENCRYPTION_KEYS_JSON or BACKUP_ACTIVE_KEY_ID is invalid', () => {
    const badBackupEnv = validProdBase
      .replace(
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'`,
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"not-hex"}'`
      )
      .replace('BACKUP_ACTIVE_KEY_ID=backup-v1', 'BACKUP_ACTIVE_KEY_ID=missing-key');
    const result = runValidator(badBackupEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('64-character hexadecimal'));
    assert.ok(result.stderr.includes('BACKUP_ACTIVE_KEY_ID is absent'));
  });

  it('should fail if AUDIT_RETENTION_DAYS is non-positive or non-integer', () => {
    const badRetentionEnv = validProdBase.replace(
      'AUDIT_RETENTION_DAYS=365',
      'AUDIT_RETENTION_DAYS=0'
    );
    const result = runValidator(badRetentionEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('AUDIT_RETENTION_DAYS must be an integer between 1 and 3650'));
  });

  it('should report field-level errors for malformed or non-object key-ring JSON', () => {
    const malformedEnv = validProdBase
      .replace(
        `CREDENTIAL_HMAC_KEYS_JSON='{"cred-v1":"${'c'.repeat(32)}"}'`,
        'CREDENTIAL_HMAC_KEYS_JSON=not-json'
      )
      .replace(
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'`,
        `BACKUP_ENCRYPTION_KEYS_JSON='[]'`
      );
    const result = runValidator(malformedEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(
      result.stderr.includes(
        'CREDENTIAL_HMAC_KEYS_JSON: CREDENTIAL_HMAC_KEYS_JSON must be valid JSON'
      )
    );
    assert.ok(
      result.stderr.includes(
        'BACKUP_ENCRYPTION_KEYS_JSON: BACKUP_ENCRYPTION_KEYS_JSON must be a JSON object'
      )
    );
  });

  it('should fail if BACKUP_OFFSITE_DIR is relative', () => {
    const relativeDirEnv = validProdBase.replace(
      'BACKUP_OFFSITE_DIR=/mnt/purrmission-offsite',
      'BACKUP_OFFSITE_DIR=./relative-backup-dir'
    );
    const result = runValidator(relativeDirEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('BACKUP_OFFSITE_DIR must be an absolute path'));
  });

  it('should fail if BACKUP_ENCRYPTION_KEYS_JSON reuses app/audit/outbox keys', () => {
    for (const [label, keyHex] of [
      ['ENCRYPTION_KEY', 'A'.repeat(64)],
      ['AUDIT_INTEGRITY_KEY', 'B'.repeat(64)],
      ['OUTBOX_INTEGRITY_KEY', 'D'.repeat(64)],
    ] as const) {
      const reusedEnv = validProdBase.replace(
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'`,
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${keyHex}"}'`
      );
      const result = runValidator(reusedEnv);
      assert.strictEqual(result.status, 1);
      assert.ok(
        result.stderr.includes(`must not reuse ${label}`),
        `Expected reuse error for ${label}, got: ${result.stderr}`
      );
    }
  });

  it('should fail if backup key ID contains unsupported characters like colon', () => {
    const colonIdEnv = validProdBase
      .replace(
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'`,
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup:v1":"${'e'.repeat(64)}"}'`
      )
      .replace('BACKUP_ACTIVE_KEY_ID=backup-v1', 'BACKUP_ACTIVE_KEY_ID=backup:v1');
    const result = runValidator(colonIdEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('must match /^[A-Za-z0-9._-]{1,64}$/'));
  });

  it('should fail if BACKUP_ENCRYPTION_KEYS_JSON reuses rotation or historical keys', () => {
    const reusedExtra = `${validProdBase}
ENCRYPTION_KEY_OLD=${'1'.repeat(64)}
ENCRYPTION_KEY_NEW=${'2'.repeat(64)}
AUDIT_INTEGRITY_KEYS_JSON='{"audit-old":"${'3'.repeat(64)}"}'
OUTBOX_INTEGRITY_KEYS_JSON='{"outbox-old":"${'4'.repeat(64)}"}'
`;
    for (const [label, keyHex] of [
      ['ENCRYPTION_KEY_OLD', '1'.repeat(64)],
      ['ENCRYPTION_KEY_NEW', '2'.repeat(64)],
      ['AUDIT_INTEGRITY_KEYS_JSON["audit-old"]', '3'.repeat(64)],
      ['OUTBOX_INTEGRITY_KEYS_JSON["outbox-old"]', '4'.repeat(64)],
    ] as const) {
      const env = reusedExtra.replace(
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${'e'.repeat(64)}"}'`,
        `BACKUP_ENCRYPTION_KEYS_JSON='{"backup-v1":"${keyHex}"}'`
      );
      const result = runValidator(env);
      assert.strictEqual(result.status, 1);
      assert.ok(
        result.stderr.includes(`must not reuse ${label}`),
        `Expected reuse error for ${label}, got: ${result.stderr}`
      );
    }
  });
});
