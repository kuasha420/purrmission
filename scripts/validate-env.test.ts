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
DATABASE_URL="file:../other/mydb.sqlite"
        `;
    const result = runValidator(invalidDirEnv);
    assert.strictEqual(result.status, 1);
    assert.ok(result.stderr.includes('must point to a file inside a "data/" directory'));
  });

  it('should resolve relative SQLite URLs against prisma/ and strip query params', () => {
    const nestedInPrismaEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:./data/prod.db?mode=rwc"
        `;
    const badResult = runValidator(nestedInPrismaEnv);
    assert.strictEqual(badResult.status, 1);
    assert.ok(badResult.stderr.includes('points to a volatile directory'));

    const validQueryAndEncodingEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/my%20prod.db?connection_limit=1"
        `;
    const goodResult = runValidator(validQueryAndEncodingEnv);
    assert.strictEqual(goodResult.status, 0, `Unexpected failure: ${goodResult.stderr}`);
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

  it('should validate legacy CREDENTIAL_HMAC_KEYS when provided', () => {
    const badLegacyEnv = `
DISCORD_BOT_TOKEN=token123
DISCORD_CLIENT_ID=client123
DISCORD_GUILD_ID=guild123
ENCRYPTION_KEY=${'a'.repeat(64)}
DATABASE_URL="file:../data/prod.db"
CREDENTIAL_HMAC_KEYS=too-short
`;
    const badResult = runValidator(badLegacyEnv);
    assert.strictEqual(badResult.status, 1);
    assert.ok(badResult.stderr.includes('CREDENTIAL_HMAC_KEYS entries must each be at least 32'));

    const goodLegacyEnv = badLegacyEnv.replace(
      'CREDENTIAL_HMAC_KEYS=too-short',
      `CREDENTIAL_HMAC_KEYS=${'k'.repeat(32)},${'m'.repeat(32)}`
    );
    const goodResult = runValidator(goodLegacyEnv);
    assert.strictEqual(goodResult.status, 0, `Unexpected failure: ${goodResult.stderr}`);
  });

  it('should validate EXTERNAL_API_URL protocol and syntax when provided', () => {
    const badProto = `${validProdBase}\nEXTERNAL_API_URL=ftp://example.com\n`;
    const badProtoRes = runValidator(badProto);
    assert.strictEqual(badProtoRes.status, 1);
    assert.ok(badProtoRes.stderr.includes('EXTERNAL_API_URL must use http: or https: protocol'));

    const badUrl = `${validProdBase}\nEXTERNAL_API_URL=not-a-url\n`;
    const badUrlRes = runValidator(badUrl);
    assert.strictEqual(badUrlRes.status, 1);
    assert.ok(badUrlRes.stderr.includes('EXTERNAL_API_URL must be a valid URL'));

    const goodUrl = `${validProdBase}\nEXTERNAL_API_URL=https://api.example.com\n`;
    const goodUrlRes = runValidator(goodUrl);
    assert.strictEqual(goodUrlRes.status, 0, `Unexpected failure: ${goodUrlRes.stderr}`);
  });

  it('should validate AUDIT_CHECKPOINT_INTERVAL and BACKUP_* numeric bounds when provided', () => {
    const badBounds = `${validProdBase}
AUDIT_CHECKPOINT_INTERVAL=0
BACKUP_RETENTION_DAYS=4000
BACKUP_MIN_RECOVERY_COPIES=0
BACKUP_MAX_AGE_MINUTES=-5
BACKUP_MAX_DATABASE_BYTES=999999999
`;
    const badRes = runValidator(badBounds);
    assert.strictEqual(badRes.status, 1);
    assert.ok(badRes.stderr.includes('AUDIT_CHECKPOINT_INTERVAL must be an integer'));
    assert.ok(badRes.stderr.includes('BACKUP_RETENTION_DAYS must be an integer'));
    assert.ok(badRes.stderr.includes('BACKUP_MIN_RECOVERY_COPIES must be an integer'));
    assert.ok(badRes.stderr.includes('BACKUP_MAX_AGE_MINUTES must be an integer'));
    assert.ok(badRes.stderr.includes('BACKUP_MAX_DATABASE_BYTES must be an integer'));

    const goodBounds = `${validProdBase}
AUDIT_CHECKPOINT_INTERVAL=500
BACKUP_RETENTION_DAYS=30
BACKUP_MIN_RECOVERY_COPIES=3
BACKUP_MAX_AGE_MINUTES=60
BACKUP_MAX_DATABASE_BYTES=10485760
`;
    const goodRes = runValidator(goodBounds);
    assert.strictEqual(goodRes.status, 0, `Unexpected failure: ${goodRes.stderr}`);
  });

  it('should fail closed in production when web OAuth is partially configured or uses HTTP', () => {
    const partialProd = `${validProdBase}
DISCORD_CLIENT_SECRET=super-secret
`;
    const partialRes = runValidator(partialProd);
    assert.strictEqual(partialRes.status, 1);
    assert.ok(partialRes.stderr.includes('DISCORD_OAUTH_REDIRECT_URI is required'));
    assert.ok(partialRes.stderr.includes('PURRMISSION_WEB_ORIGIN is required'));
    assert.ok(partialRes.stderr.includes('WEB_SESSION_DIGEST_KEY is required'));
    assert.ok(partialRes.stderr.includes('WEB_OAUTH_ATTEMPT_KEY is required'));
    assert.ok(partialRes.stderr.includes('WEB_CSRF_HMAC_KEY is required'));

    const httpProd = `${validProdBase}
DISCORD_CLIENT_SECRET=super-secret
DISCORD_OAUTH_REDIRECT_URI=http://localhost:3000/api/auth/discord/callback
PURRMISSION_WEB_ORIGIN=http://localhost:5173
WEB_SESSION_DIGEST_KEY=${'1'.repeat(64)}
WEB_OAUTH_ATTEMPT_KEY=${'2'.repeat(64)}
WEB_CSRF_HMAC_KEY=${'3'.repeat(64)}
`;
    const httpRes = runValidator(httpProd);
    assert.strictEqual(httpRes.status, 1);
    assert.ok(httpRes.stderr.includes('PURRMISSION_WEB_ORIGIN must use https: in production'));
    assert.ok(httpRes.stderr.includes('DISCORD_OAUTH_REDIRECT_URI must use https: in production'));
  });

  it('should pass with valid purpose-separated web OAuth production config and reject key reuse', () => {
    const validWebProd = `${validProdBase}
DISCORD_CLIENT_SECRET=super-secret
DISCORD_OAUTH_REDIRECT_URI=https://app.purrmission.dev/api/auth/discord/callback
PURRMISSION_WEB_ORIGIN=https://app.purrmission.dev
WEB_SESSION_IDLE_TTL_SECONDS=1800
WEB_SESSION_ABSOLUTE_TTL_SECONDS=43200
WEB_OAUTH_ATTEMPT_TTL_SECONDS=600
WEB_SESSION_DIGEST_KEY=${'1'.repeat(64)}
WEB_OAUTH_ATTEMPT_KEY=${'2'.repeat(64)}
WEB_CSRF_HMAC_KEY=${'3'.repeat(64)}
`;
    const goodRes = runValidator(validWebProd);
    assert.strictEqual(goodRes.status, 0, `Valid web OAuth prod failed: ${goodRes.stderr}`);

    const reusedWebKey = validWebProd.replace(
      `WEB_CSRF_HMAC_KEY=${'3'.repeat(64)}`,
      `WEB_CSRF_HMAC_KEY=${'1'.repeat(64)}`
    );
    const reuseRes = runValidator(reusedWebKey);
    assert.strictEqual(reuseRes.status, 1);
    assert.ok(reuseRes.stderr.includes('must be purpose-separated'));

    const reusedAppKey = validWebProd.replace(
      `WEB_SESSION_DIGEST_KEY=${'1'.repeat(64)}`,
      `WEB_SESSION_DIGEST_KEY=${'a'.repeat(64)}`
    );
    const appReuseRes = runValidator(reusedAppKey);
    assert.strictEqual(appReuseRes.status, 1);
    assert.ok(appReuseRes.stderr.includes('must not reuse ENCRYPTION_KEY'));
  });
});
