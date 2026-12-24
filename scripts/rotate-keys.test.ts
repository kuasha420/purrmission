import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { decryptValue, encryptValue } from '../apps/purrmission-bot/src/infra/crypto.js';
import { rotateAllEncryptedFields, RotationRollbackError } from './rotate-keys.js';

function applyAllMigrations(databasePath: string): void {
  const migrationsRoot = path.join(process.cwd(), 'prisma', 'migrations');
  const migrations = fs
    .readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const migration of migrations) {
    const sql = fs.readFileSync(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8');
    execFileSync('sqlite3', ['-bail', databasePath], { input: sql });
  }
}

describe('rotate-keys (real SQLite)', () => {
  const tempDirs: string[] = [];
  const oldKey = Buffer.alloc(32, 0x11);
  const newKey = Buffer.alloc(32, 0x22);
  const wrongKey = Buffer.alloc(32, 0x33);

  function createDb(label: string): { dbPath: string; prisma: PrismaClient } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purrmission-rotate-${label}-`));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    applyAllMigrations(dbPath);
    const prisma = new PrismaClient({
      datasources: { db: { url: `file:${dbPath}` } },
    });
    return { dbPath, prisma };
  }

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-encrypts TOTPAccount.secret, TOTPAccount.backupKey, and ResourceField.value cleanly', async () => {
    const { prisma } = createDb('happy');
    try {
      const resource = await prisma.resource.create({
        data: {
          name: 'rotation-test',
          mode: 'ONE_OF_N',
        },
      });
      await prisma.resourceField.create({
        data: {
          resourceId: resource.id,
          name: 'API_TOKEN',
          value: encryptValue('super-secret-value', oldKey),
        },
      });
      await prisma.tOTPAccount.create({
        data: {
          ownerDiscordUserId: 'user-1',
          accountName: 'with-backup',
          secret: encryptValue('JBSWY3DPEHPK3PXP', oldKey),
          backupKey: encryptValue('RECOVERY-KEY-1234', oldKey),
        },
      });
      await prisma.tOTPAccount.create({
        data: {
          ownerDiscordUserId: 'user-2',
          accountName: 'without-backup',
          secret: encryptValue('otpauth://totp/Test:user?secret=ABCDEF', oldKey),
          backupKey: null,
        },
      });

      const summaries = await rotateAllEncryptedFields(prisma, {
        dryRun: false,
        batchSize: 10,
        oldKey,
        newKey,
      });

      assert.equal(summaries.length, 3);
      assert.deepEqual(
        summaries.map((s) => ({ model: s.model, field: s.field, failed: s.failed })),
        [
          { model: 'TOTPAccount', field: 'secret', failed: 0 },
          { model: 'TOTPAccount', field: 'backupKey', failed: 0 },
          { model: 'ResourceField', field: 'value', failed: 0 },
        ]
      );

      const withBackup = await prisma.tOTPAccount.findUnique({
        where: {
          ownerDiscordUserId_accountName: {
            ownerDiscordUserId: 'user-1',
            accountName: 'with-backup',
          },
        },
      });
      assert.ok(withBackup);
      assert.equal(decryptValue(withBackup.secret, newKey), 'JBSWY3DPEHPK3PXP');
      assert.ok(withBackup.backupKey);
      const rotatedBackupKey = withBackup.backupKey;
      assert.equal(decryptValue(rotatedBackupKey, newKey), 'RECOVERY-KEY-1234');
      assert.throws(() => decryptValue(rotatedBackupKey, oldKey));

      const withoutBackup = await prisma.tOTPAccount.findUnique({
        where: {
          ownerDiscordUserId_accountName: {
            ownerDiscordUserId: 'user-2',
            accountName: 'without-backup',
          },
        },
      });
      assert.ok(withoutBackup);
      assert.equal(
        decryptValue(withoutBackup.secret, newKey),
        'otpauth://totp/Test:user?secret=ABCDEF'
      );
      assert.equal(withoutBackup.backupKey, null);

      const field = await prisma.resourceField.findFirst({
        where: { resourceId: resource.id, name: 'API_TOKEN' },
      });
      assert.ok(field);
      assert.equal(decryptValue(field.value, newKey), 'super-secret-value');
      assert.throws(() => decryptValue(field.value, oldKey));
    } finally {
      await prisma.$disconnect();
    }
  });

  it('does not modify rows in dry-run mode', async () => {
    const { prisma } = createDb('dry-run');
    try {
      const originalSecret = encryptValue('DRYRUNSECRET', oldKey);
      const originalBackup = encryptValue('DRYRUNBACKUP', oldKey);
      await prisma.tOTPAccount.create({
        data: {
          ownerDiscordUserId: 'user-dry',
          accountName: 'dry-account',
          secret: originalSecret,
          backupKey: originalBackup,
        },
      });

      const summaries = await rotateAllEncryptedFields(prisma, {
        dryRun: true,
        batchSize: 10,
        oldKey,
        newKey,
      });

      assert.equal(
        summaries.every((s) => s.failed === 0),
        true
      );
      const account = await prisma.tOTPAccount.findFirst({
        where: { ownerDiscordUserId: 'user-dry' },
      });
      assert.ok(account);
      assert.equal(account.secret, originalSecret);
      assert.equal(account.backupKey, originalBackup);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rolls back all updates atomically when any field fails to decrypt', async () => {
    const { prisma } = createDb('rollback');
    try {
      const resource = await prisma.resource.create({
        data: {
          name: 'rollback-test',
          mode: 'ONE_OF_N',
        },
      });
      const goodFieldCiphertext = encryptValue('good-field-value', oldKey);
      const goodSecretCiphertext = encryptValue('GOODSECRET', oldKey);
      const corruptBackupCiphertext = encryptValue('WRONGKEYBACKUP', wrongKey);

      await prisma.resourceField.create({
        data: {
          resourceId: resource.id,
          name: 'GOOD_KEY',
          value: goodFieldCiphertext,
        },
      });
      await prisma.tOTPAccount.create({
        data: {
          ownerDiscordUserId: 'user-rb',
          accountName: 'rb-account',
          secret: goodSecretCiphertext,
          backupKey: corruptBackupCiphertext,
        },
      });

      await assert.rejects(
        () =>
          rotateAllEncryptedFields(prisma, {
            dryRun: false,
            batchSize: 10,
            oldKey,
            newKey,
          }),
        RotationRollbackError
      );

      // All prior updates (including TOTPAccount.secret!) must have been rolled back
      const account = await prisma.tOTPAccount.findFirst({
        where: { ownerDiscordUserId: 'user-rb' },
      });
      assert.ok(account);
      assert.equal(account.secret, goodSecretCiphertext);
      assert.equal(decryptValue(account.secret, oldKey), 'GOODSECRET');
      assert.equal(account.backupKey, corruptBackupCiphertext);

      const field = await prisma.resourceField.findFirst({
        where: { resourceId: resource.id, name: 'GOOD_KEY' },
      });
      assert.ok(field);
      assert.equal(field.value, goodFieldCiphertext);
      assert.equal(decryptValue(field.value, oldKey), 'good-field-value');
    } finally {
      await prisma.$disconnect();
    }
  });
});
