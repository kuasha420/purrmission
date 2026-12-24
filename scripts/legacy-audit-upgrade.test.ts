import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  legacyAuditUpgradeInternals,
  restoreLegacyAuditLogs,
  stageLegacyAuditLogs,
} from './legacy-audit-upgrade.js';
import { classifyMigrationDatabaseTables, resolveSqliteDatabasePath } from './deploy-migrations.js';
import { AuditService } from '../apps/purrmission-bot/src/domain/audit.js';
import { createInMemoryRepositories } from '../apps/purrmission-bot/src/domain/repositories.mock.js';
import type { AuditLog } from '../apps/purrmission-bot/src/domain/models.js';

process.env.AUDIT_INTEGRITY_KEY ||= '11'.repeat(32);
process.env.AUDIT_INTEGRITY_KEY_ID ||= 'audit-test-v1';

function legacyDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE "AuditLog" (
      "id" TEXT NOT NULL PRIMARY KEY, "action" TEXT NOT NULL, "resourceId" TEXT,
      "actorId" TEXT, "resolverId" TEXT, "status" TEXT NOT NULL, "context" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO "AuditLog" VALUES
      ('audit-1', 'FIELD_ACCESSED', 'resource-1', 'actor-1', NULL, 'SUCCESS',
       '{"secret":"must-not-return"}', '2026-01-01T00:00:00.000Z'),
      ('audit-2', 'REQUEST_DENIED', 'resource-1', 'actor-2', 'guardian-1', 'DENIED',
       NULL, '2026-01-02T00:00:00.000Z');
  `);
  return db;
}

const migrationsRoot = path.join(process.cwd(), 'prisma', 'migrations');
const migrations = readdirSync(migrationsRoot)
  .filter((name) => /^\d/.test(name))
  .sort();

function applyMigrations(
  db: DatabaseSync,
  predicate: (migration: string) => boolean = () => true
): void {
  for (const migration of migrations.filter(predicate)) {
    db.exec(readFileSync(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8'));
  }
}

function installFinalAuditTable(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE "AuditLog";
    CREATE TABLE "AuditLog" (
      "id" TEXT NOT NULL PRIMARY KEY, "schemaVersion" INTEGER NOT NULL,
      "eventFamily" TEXT NOT NULL, "eventType" TEXT NOT NULL, "surface" TEXT NOT NULL,
      "operation" TEXT NOT NULL, "outcomeCode" TEXT NOT NULL, "capability" TEXT,
      "decisionCode" TEXT NOT NULL, "reasonCode" TEXT NOT NULL, "targetType" TEXT NOT NULL,
      "targetId" TEXT, "authoritySources" JSONB NOT NULL, "actorType" TEXT NOT NULL,
      "principalId" TEXT NOT NULL, "actorId" TEXT, "authKind" TEXT, "resolverType" TEXT,
      "resolverId" TEXT, "resourceId" TEXT, "projectId" TEXT, "environmentId" TEXT,
      "requestId" TEXT, "grantId" TEXT, "correlationId" TEXT, "causationId" TEXT,
      "statusCode" INTEGER, "durationMs" INTEGER, "retentionClass" TEXT NOT NULL,
      "integrityKeyId" TEXT NOT NULL, "integrityHash" TEXT NOT NULL, "payload" JSONB,
      "createdAt" DATETIME NOT NULL
    );
  `);
}

describe('legacy AuditLog populated upgrade', () => {
  it('backfills every persisted metadata target and request/grant binding', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, (migration) => migration < '20260820010000_metadata_target_versions');
    db.exec(`
      INSERT INTO "Project" ("id", "name", "ownerId", "policyVersion", "createdAt", "updatedAt")
      VALUES ('project-v', 'Versioned', 'owner', 'old-project-version', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "TOTPAccount"
        ("id", "ownerDiscordUserId", "accountName", "secret", "version", "createdAt", "updatedAt")
      VALUES ('totp-v', 'custody', 'OTP', 'encrypted', 'old-account-version', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "Resource"
        ("id", "name", "mode", "apiKey", "createdAt", "totpAccountId", "version")
      VALUES ('resource-v', 'Protected', 'ONE_OF_N', NULL, CURRENT_TIMESTAMP, 'totp-v', 'old-resource-version');
      INSERT INTO "Environment"
        ("id", "name", "slug", "projectId", "createdAt", "updatedAt", "resourceId")
      VALUES ('environment-v', 'Production', 'prod', 'project-v', CURRENT_TIMESTAMP,
              CURRENT_TIMESTAMP, 'resource-v');
      INSERT INTO "ResourceField"
        ("id", "resourceId", "name", "value", "createdAt", "updatedAt")
      VALUES ('field-v', 'resource-v', 'PASSWORD', 'encrypted', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO "ApprovalRequest"
        ("id", "resourceId", "status", "requesterId", "requesterType", "authKind", "action",
         "targetKey", "targetVersion", "policyVersion", "createdAt", "expiresAt")
      VALUES ('request-v', 'resource-v', 'PENDING', 'requester', 'DISCORD_USER', 'DISCORD',
              'secret.value.read', 'PASSWORD', 'old-request-target', 'old-request-policy', CURRENT_TIMESTAMP,
              '2030-01-01T00:00:00.000Z');
      INSERT INTO "ApprovalRequest"
        ("id", "resourceId", "status", "requesterId", "requesterType", "authKind", "action",
         "targetKey", "targetVersion", "policyVersion", "createdAt", "expiresAt")
      VALUES ('request-v-totp', 'resource-v', 'PENDING', 'requester', 'DISCORD_USER', 'DISCORD',
              'totp.code.read', NULL, 'old-request-target', 'old-request-policy', CURRENT_TIMESTAMP,
              '2030-01-01T00:00:00.000Z');
      INSERT INTO "ApprovalGrant"
        ("id", "requestId", "resourceId", "requesterId", "requesterType", "authKind", "action",
         "targetKey", "targetVersion", "policyVersion", "createdAt", "expiresAt")
      VALUES ('grant-v', 'request-v', 'resource-v', 'requester', 'DISCORD_USER', 'DISCORD',
              'secret.value.read', 'PASSWORD', 'old-grant-target', 'old-grant-policy', CURRENT_TIMESTAMP,
              '2030-01-01T00:00:00.000Z');
    `);

    db.exec(
      readFileSync(
        path.join(migrationsRoot, '20260820010000_metadata_target_versions', 'migration.sql'),
        'utf8'
      )
    );

    const row = db
      .prepare(
        `SELECT rf."version" AS fieldVersion, r."version" AS resourceVersion,
                r."totpLinkVersion" AS linkVersion, t."version" AS accountVersion,
                p."policyVersion" AS projectVersion, ar."targetVersion" AS requestTarget,
                ar."policyVersion" AS requestPolicy, ag."targetVersion" AS grantTarget,
                ag."policyVersion" AS grantPolicy, ag."revokedAt" AS grantRevokedAt
         FROM "ResourceField" rf
         JOIN "Resource" r ON r."id" = rf."resourceId"
         JOIN "TOTPAccount" t ON t."id" = r."totpAccountId"
         JOIN "Environment" e ON e."resourceId" = r."id"
         JOIN "Project" p ON p."id" = e."projectId"
         JOIN "ApprovalRequest" ar ON ar."resourceId" = r."id"
         JOIN "ApprovalGrant" ag ON ag."requestId" = ar."id"
         WHERE ar."id" = 'request-v'`
      )
      .get() as Record<string, string>;
    for (const [key, value] of Object.entries(row)) {
      assert.ok(value && value !== 'legacy', `${key} must be backfilled`);
    }
    assert.equal(row.requestTarget, row.fieldVersion);
    assert.equal(row.grantTarget, row.requestTarget);
    assert.equal(row.grantPolicy, row.requestPolicy);
    assert.ok(row.grantRevokedAt, 'pre-upgrade grant must be revoked rather than reauthorized');
    const encodeVersion = (kind: string, ...versions: string[]) =>
      ['purrmission.target-version.v1', kind, ...versions]
        .map((value) => `${Buffer.byteLength(value, 'utf8')}:${value}`)
        .join('|');
    assert.equal(
      db
        .prepare(`SELECT "targetVersion" FROM "ApprovalRequest" WHERE "id" = 'request-v-totp'`)
        .get()?.targetVersion,
      encodeVersion('totp-link', row.accountVersion, row.linkVersion)
    );
    assert.equal(
      db.prepare(`SELECT "targetKey" FROM "ApprovalRequest" WHERE "id" = 'request-v-totp'`).get()
        ?.targetKey,
      'totp-v'
    );
    assert.equal(
      row.requestPolicy,
      encodeVersion('project-resource-policy', row.projectVersion, row.resourceVersion)
    );
    db.close();
  });

  it('wires the supported deployment command through reconciliation and legacy staging', () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')
    ) as {
      scripts: Record<string, string>;
    };
    const wrapper = readFileSync(
      path.join(process.cwd(), 'scripts', 'deploy-migrations.ts'),
      'utf8'
    );
    const orchestration = wrapper.slice(wrapper.indexOf('export async function deployMigrations'));
    assert.equal(packageJson.scripts['prisma:deploy'], 'tsx scripts/deploy-migrations.ts');
    assert.ok(
      orchestration.indexOf('runMigrationPreflight') < orchestration.indexOf('stageLegacyAuditLogs')
    );
    assert.ok(
      orchestration.indexOf('stageLegacyAuditLogs') < orchestration.indexOf('runPrismaDeploy')
    );
    assert.ok(
      orchestration.indexOf('runPrismaDeploy') < orchestration.indexOf('restoreLegacyAuditLogs')
    );
    assert.equal(classifyMigrationDatabaseTables([]), 'FRESH');
    assert.throws(
      () => classifyMigrationDatabaseTables(['_prisma_migrations', 'Guardian']),
      /missing required table\(s\)/
    );
    assert.equal(
      resolveSqliteDatabasePath('file:./data/test.db', '/repo'),
      path.join('/repo', 'prisma', 'data', 'test.db')
    );
  });

  it('applies every migration to a fresh database', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db);
    const auditColumns = db.prepare('PRAGMA table_info("AuditLog")').all() as Array<{
      name: string;
    }>;
    assert.ok(auditColumns.some(({ name }) => name === 'eventFamily'));
    assert.ok(auditColumns.some(({ name }) => name === 'integrityHash'));
    const outboxColumns = db.prepare('PRAGMA table_info("OutboxEvent")').all() as Array<{
      name: string;
    }>;
    assert.ok(outboxColumns.some(({ name }) => name === 'lastErrorCode'));
    assert.equal(
      outboxColumns.some(({ name }) => name === 'lastError'),
      false
    );
  });

  it('rehearses the real non-empty migration chain with stage/deploy/restore', () => {
    const db = new DatabaseSync(':memory:');
    applyMigrations(db, (migration) => migration < '20260724110200');
    db.prepare(
      'INSERT INTO "AuditLog" ("id", "action", "resourceId", "actorId", "resolverId", "status", "context", "createdAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'real-legacy-audit',
      'FIELD_ACCESSED',
      null,
      'actor-1',
      null,
      'SUCCESS',
      '{"token":"must-not-return"}',
      '2026-01-01T00:00:00.000Z'
    );
    assert.equal(stageLegacyAuditLogs(db).rowCount, 1);
    applyMigrations(
      db,
      (migration) => migration === '20260724110200_rbac_dashboard_hardening_remediations'
    );
    db.prepare(
      'INSERT INTO "OutboxEvent" ("id", "eventType", "payload", "status", "attempts", "lastError", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'legacy-outbox',
      'APPROVAL_CALLBACK',
      '{"requestId":"request-1"}',
      'PENDING',
      1,
      'Bearer must-not-return',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    );
    applyMigrations(
      db,
      (migration) => migration > '20260724110200_rbac_dashboard_hardening_remediations'
    );
    assert.equal(restoreLegacyAuditLogs(db).rowCount, 1);
    const restored = db
      .prepare('SELECT "eventType", "payload" FROM "AuditLog" WHERE "id" = ?')
      .get('real-legacy-audit') as { eventType: string; payload: string };
    assert.equal(restored.eventType, 'FIELD_ACCESSED');
    assert.equal(restored.payload.includes('must-not-return'), false);
    const outbox = db
      .prepare('SELECT "payload", "status", "lastErrorCode" FROM "OutboxEvent" WHERE "id" = ?')
      .get('legacy-outbox') as { payload: string; status: string; lastErrorCode: string };
    assert.equal(outbox.payload, '{"legacyPayloadDiscarded":1}');
    assert.equal(outbox.status, 'FAILED');
    assert.equal(outbox.lastErrorCode, 'LEGACY_UNVERIFIED');
  });

  it('runs the supported deploy wrapper against real populated migration history', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'purrmission-audit-deploy-'));
    const databasePath = path.join(directory, 'populated.db');
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`CREATE TABLE "_prisma_migrations" (
        "id" TEXT PRIMARY KEY NOT NULL, "checksum" TEXT NOT NULL, "finished_at" DATETIME,
        "migration_name" TEXT NOT NULL, "logs" TEXT, "rolled_back_at" DATETIME,
        "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
      )`);
      const applied = migrations.filter((migration) => migration < '20260724110100');
      for (const migration of applied) {
        const sql = readFileSync(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8');
        db.exec(sql);
        db.prepare(
          `INSERT INTO "_prisma_migrations"
            ("id", "checksum", "finished_at", "migration_name", "started_at", "applied_steps_count")
           VALUES (?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP, 1)`
        ).run(`fixture-${migration}`, createHash('sha256').update(sql).digest('hex'), migration);
      }
      db.prepare(
        `INSERT INTO "AuditLog" ("id", "action", "status", "context", "createdAt")
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'populated-legacy-audit',
        'FIELD_ACCESSED',
        'SUCCESS',
        '{"secret":"must-not-return"}',
        '2026-01-01T00:00:00.000Z'
      );
    } finally {
      db.close();
    }

    try {
      const result = spawnSync('pnpm', ['prisma:deploy'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_URL: `file:${databasePath}`,
          AUDIT_INTEGRITY_KEY: '11'.repeat(32),
          AUDIT_INTEGRITY_KEY_ID: 'audit-test-v1',
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const retry = spawnSync('pnpm', ['prisma:deploy'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_URL: `file:${databasePath}`,
          AUDIT_INTEGRITY_KEY: '11'.repeat(32),
          AUDIT_INTEGRITY_KEY_ID: 'audit-test-v1',
        },
        encoding: 'utf8',
      });
      assert.equal(retry.status, 0, `${retry.stdout}\n${retry.stderr}`);
      const verified = new DatabaseSync(databasePath);
      try {
        const row = verified
          .prepare(
            'SELECT "eventFamily", "integrityHash", "payload" FROM "AuditLog" WHERE "id" = ?'
          )
          .get('populated-legacy-audit') as {
          eventFamily: string;
          integrityHash: string;
          payload: string;
        };
        assert.equal(row.eventFamily, 'LEGACY');
        assert.match(row.integrityHash, /^[0-9a-f]{64}$/);
        assert.equal(row.payload.includes('must-not-return'), false);
      } finally {
        verified.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('stages non-empty legacy data idempotently and restores a redacted v2 envelope', () => {
    const db = legacyDatabase();
    const first = stageLegacyAuditLogs(db);
    assert.equal(first.state, 'STAGED');
    assert.equal(first.rowCount, 2);
    assert.equal(
      Number(
        (db.prepare('SELECT count(*) AS count FROM "AuditLog"').get() as { count: number }).count
      ),
      0
    );

    const retry = stageLegacyAuditLogs(db);
    assert.equal(retry.state, 'STAGED');
    assert.equal(retry.aggregateChecksum, first.aggregateChecksum);
    installFinalAuditTable(db);

    const restored = restoreLegacyAuditLogs(db);
    assert.equal(restored.state, 'RESTORED');
    assert.equal(restored.rowCount, 2);
    const rows = db.prepare('SELECT * FROM "AuditLog" ORDER BY "id"').all() as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].eventType, 'FIELD_ACCESSED');
    assert.equal(rows[0].eventFamily, 'LEGACY');
    assert.equal(String(rows[0].payload).includes('must-not-return'), false);
    assert.match(String(rows[0].integrityHash), /^[0-9a-f]{64}$/);
    const firstRow = rows[0];
    const restoredEnvelope: AuditLog = {
      ...(firstRow as unknown as AuditLog),
      authoritySources: JSON.parse(String(firstRow.authoritySources)),
      payload: JSON.parse(String(firstRow.payload)),
      createdAt: new Date(String(firstRow.createdAt)),
    };
    const verifier = new AuditService(
      { repositories: createInMemoryRepositories() },
      {
        auditIntegrityKey: Buffer.from(process.env.AUDIT_INTEGRITY_KEY ?? '', 'hex'),
        auditIntegrityKeyId: process.env.AUDIT_INTEGRITY_KEY_ID ?? 'audit-test-v1',
        outboxIntegrityKey: Buffer.alloc(32, 0x22),
        outboxIntegrityKeyId: 'outbox-test-v1',
        retentionDays: 365,
        checkpointInterval: 1000,
      }
    );
    assert.equal(verifier.verifyIntegrity(restoredEnvelope), true);
    assert.equal(
      Number(
        (
          db
            .prepare(`SELECT count(*) AS count FROM "${legacyAuditUpgradeInternals.STAGE_TABLE}"`)
            .get() as { count: number }
        ).count
      ),
      0
    );
    assert.equal(restoreLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');

    const originalKey = process.env.AUDIT_INTEGRITY_KEY;
    const originalId = process.env.AUDIT_INTEGRITY_KEY_ID;
    const originalRing = process.env.AUDIT_INTEGRITY_KEYS_JSON;
    try {
      process.env.AUDIT_INTEGRITY_KEY = '33'.repeat(32);
      process.env.AUDIT_INTEGRITY_KEY_ID = 'audit-test-v2';
      process.env.AUDIT_INTEGRITY_KEYS_JSON = JSON.stringify({
        [originalId ?? 'audit-test-v1']: originalKey ?? '11'.repeat(32),
      });
      assert.equal(restoreLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');
    } finally {
      process.env.AUDIT_INTEGRITY_KEY = originalKey;
      process.env.AUDIT_INTEGRITY_KEY_ID = originalId;
      if (originalRing === undefined) delete process.env.AUDIT_INTEGRITY_KEYS_JSON;
      else process.env.AUDIT_INTEGRITY_KEYS_JSON = originalRing;
    }
  });

  it('retains staging and fails nonzero when integrity validation is interrupted', () => {
    const db = legacyDatabase();
    stageLegacyAuditLogs(db);
    installFinalAuditTable(db);
    db.exec(
      `UPDATE "${legacyAuditUpgradeInternals.STAGE_TABLE}" SET "rowJson" = '{"tampered":true}' WHERE "id" = 'audit-1'`
    );
    assert.throws(() => restoreLegacyAuditLogs(db), /integrity validation failed/);
    assert.equal(
      Number(
        (
          db
            .prepare(`SELECT count(*) AS count FROM "${legacyAuditUpgradeInternals.STAGE_TABLE}"`)
            .get() as { count: number }
        ).count
      ),
      2
    );
    assert.equal(
      Number(
        (db.prepare('SELECT count(*) AS count FROM "AuditLog"').get() as { count: number }).count
      ),
      0
    );
  });

  it('fails closed on staged conflicts and re-verifies completed rows', () => {
    const conflicted = legacyDatabase();
    stageLegacyAuditLogs(conflicted);
    conflicted.exec(
      `UPDATE "${legacyAuditUpgradeInternals.STAGE_TABLE}" SET "checksum" = '${'0'.repeat(64)}' WHERE "id" = 'audit-1'`
    );
    assert.throws(() => stageLegacyAuditLogs(conflicted), /integrity validation failed/);

    const completed = legacyDatabase();
    stageLegacyAuditLogs(completed);
    installFinalAuditTable(completed);
    restoreLegacyAuditLogs(completed);
    completed.exec(`UPDATE "AuditLog" SET "operation" = 'tampered' WHERE "id" = 'audit-1'`);
    assert.throws(
      () => restoreLegacyAuditLogs(completed),
      /completed event integrity validation failed/
    );

    const tamperedAnchor = legacyDatabase();
    stageLegacyAuditLogs(tamperedAnchor);
    installFinalAuditTable(tamperedAnchor);
    restoreLegacyAuditLogs(tamperedAnchor);
    tamperedAnchor.exec(
      `UPDATE "${legacyAuditUpgradeInternals.ANCHOR_TABLE}" SET "sourceChecksum" = '${'1'.repeat(64)}' WHERE "id" = 'audit-1'`
    );
    assert.throws(
      () => restoreLegacyAuditLogs(tamperedAnchor),
      /completion anchor integrity validation failed/
    );

    const tamperedManifest = legacyDatabase();
    stageLegacyAuditLogs(tamperedManifest);
    installFinalAuditTable(tamperedManifest);
    restoreLegacyAuditLogs(tamperedManifest);
    tamperedManifest.exec(
      `UPDATE "${legacyAuditUpgradeInternals.MANIFEST_TABLE}" SET "rowCount" = 1`
    );
    assert.throws(
      () => restoreLegacyAuditLogs(tamperedManifest),
      /completion manifest integrity validation failed/
    );
  });

  it('normalizes SQLite integer epoch-ms createdAt on upgrade and passes idempotent re-runs', () => {
    const epochMs = Date.parse('2026-01-01T00:00:00.000Z');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE "AuditLog" (
        "id" TEXT NOT NULL PRIMARY KEY, "action" TEXT NOT NULL, "resourceId" TEXT,
        "actorId" TEXT, "resolverId" TEXT, "status" TEXT NOT NULL, "context" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO "AuditLog" VALUES
        ('audit-int-1', 'FIELD_ACCESSED', 'resource-1', 'actor-1', NULL, 'SUCCESS',
         '{"secret":"must-not-return"}', ${epochMs});
    `);

    assert.equal(stageLegacyAuditLogs(db).state, 'STAGED');
    installFinalAuditTable(db);
    assert.equal(restoreLegacyAuditLogs(db).state, 'RESTORED');

    const stored = db
      .prepare(
        'SELECT "createdAt", typeof("createdAt") AS "createdAtType" FROM "AuditLog" WHERE "id" = ?'
      )
      .get('audit-int-1') as { createdAt: string; createdAtType: string };
    assert.equal(stored.createdAtType, 'text');
    assert.equal(stored.createdAt, '2026-01-01T00:00:00.000Z');

    // Second idempotent pass must succeed without failing integrity validation.
    assert.equal(stageLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');
    assert.equal(restoreLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');

    // Runtime AuditService integrity check must also pass on the normalized timestamp.
    const audit = new AuditService(
      { repositories: createInMemoryRepositories() },
      {
        auditIntegrityKey: Buffer.from(process.env.AUDIT_INTEGRITY_KEY ?? '', 'hex'),
        auditIntegrityKeyId: process.env.AUDIT_INTEGRITY_KEY_ID ?? 'audit-test-v1',
        outboxIntegrityKey: Buffer.from('22'.repeat(32), 'hex'),
        outboxIntegrityKeyId: 'outbox-test-v1',
        retentionDays: 365,
        checkpointInterval: 1000,
      }
    );
    const fullRow = db
      .prepare('SELECT * FROM "AuditLog" WHERE "id" = ?')
      .get('audit-int-1') as Record<string, unknown>;
    const event: AuditLog = {
      ...(fullRow as unknown as AuditLog),
      authoritySources: JSON.parse(String(fullRow.authoritySources)),
      payload: JSON.parse(String(fullRow.payload)),
      createdAt: new Date(String(fullRow.createdAt)),
    };
    assert.equal(audit.verifyIntegrity(event), true);
  });

  it('verifies already-upgraded rows with integer createdAt signed with String(epochMs) and still rejects tampering', () => {
    const canonicalizeLocal = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonicalizeLocal).join(',')}]`;
      if (value && typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => `${JSON.stringify(key)}:${canonicalizeLocal(child)}`)
          .join(',')}}`;
      }
      if (typeof value === 'bigint') return JSON.stringify(value.toString());
      return JSON.stringify(value);
    };
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
    const keyHex = process.env.AUDIT_INTEGRITY_KEY ?? '';
    const keyId = process.env.AUDIT_INTEGRITY_KEY_ID ?? 'audit-test-v1';
    const key = Buffer.from(keyHex, 'hex');
    const hmac = (value: unknown) =>
      createHmac('sha256', key).update(canonicalizeLocal(value)).digest('hex');

    const epochMs = Date.parse('2026-01-02T00:00:00.000Z');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE "AuditLog" (
        "id" TEXT NOT NULL PRIMARY KEY, "action" TEXT NOT NULL, "resourceId" TEXT,
        "actorId" TEXT, "resolverId" TEXT, "status" TEXT NOT NULL, "context" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO "AuditLog" VALUES
        ('audit-legacy-num', 'FIELD_ACCESSED', 'resource-1', 'actor-1', NULL, 'SUCCESS',
         NULL, ${epochMs});
    `);
    const sourceRow = db.prepare('SELECT * FROM "AuditLog" WHERE "id" = ?').get('audit-legacy-num');
    const sourceChecksum = sha256(canonicalizeLocal(sourceRow));
    installFinalAuditTable(db);
    db.exec(`
      CREATE TABLE "${legacyAuditUpgradeInternals.MANIFEST_TABLE}" (
        "migration" TEXT NOT NULL PRIMARY KEY, "rowCount" INTEGER NOT NULL,
        "sourceAggregateChecksum" TEXT NOT NULL, "transformedAggregateChecksum" TEXT NOT NULL,
        "integrityKeyId" TEXT NOT NULL, "manifestHash" TEXT NOT NULL, "completedAt" TEXT NOT NULL
      );
      CREATE TABLE "${legacyAuditUpgradeInternals.ANCHOR_TABLE}" (
        "id" TEXT NOT NULL PRIMARY KEY, "sourceChecksum" TEXT NOT NULL,
        "transformedChecksum" TEXT NOT NULL, "integrityHash" TEXT NOT NULL,
        "integrityKeyId" TEXT NOT NULL, "anchorHash" TEXT NOT NULL
      );
    `);

    const payload = {
      legacyStatus: 'SUCCESS',
      legacyResolverPresent: false,
      legacyContextDiscarded: false,
      originalChecksum: sourceChecksum,
    };
    const unsigned = {
      id: 'audit-legacy-num',
      schemaVersion: 2,
      eventFamily: 'LEGACY',
      eventType: 'FIELD_ACCESSED',
      surface: 'SYSTEM',
      operation: 'legacy.import',
      outcomeCode: 'SUCCESS',
      capability: null,
      decisionCode: 'ALLOW',
      reasonCode: 'SERVICE',
      targetType: 'RESOURCE',
      targetId: 'resource-1',
      authoritySources: [],
      actorType: 'SERVICE',
      principalId: 'legacy:audit-legacy-num',
      actorId: 'actor-1',
      authKind: 'SERVICE',
      resolverType: null,
      resolverId: null,
      resourceId: 'resource-1',
      projectId: null,
      environmentId: null,
      requestId: null,
      grantId: null,
      correlationId: null,
      causationId: null,
      statusCode: null,
      durationMs: null,
      retentionClass: 'SECURITY',
      integrityKeyId: keyId,
      payload,
      createdAt: String(epochMs),
    };
    const legacySig = hmac(unsigned);
    db.prepare(
      `INSERT INTO "AuditLog" (
        "id", "schemaVersion", "eventFamily", "eventType", "surface", "operation",
        "outcomeCode", "decisionCode", "reasonCode", "targetType", "targetId",
        "authoritySources", "actorType", "principalId", "actorId", "authKind",
        "resolverType", "resolverId", "resourceId", "retentionClass", "integrityKeyId",
        "integrityHash", "payload", "createdAt"
      ) VALUES (?, 2, 'LEGACY', 'FIELD_ACCESSED', 'SYSTEM', 'legacy.import', 'SUCCESS', 'ALLOW', 'SERVICE', 'RESOURCE', 'resource-1',
        '[]', 'SERVICE', 'legacy:audit-legacy-num', 'actor-1', 'SERVICE', NULL, NULL, 'resource-1', 'SECURITY', ?, ?, ?, ?)`
    ).run('audit-legacy-num', keyId, legacySig, canonicalizeLocal(payload), String(epochMs));

    const persistedRow = db
      .prepare('SELECT * FROM "AuditLog" WHERE "id" = ?')
      .get('audit-legacy-num') as Record<string, unknown>;
    assert.equal(typeof persistedRow.createdAt, 'number');

    const transformedChecksum = sha256(canonicalizeLocal(persistedRow));
    const anchor = {
      id: 'audit-legacy-num',
      sourceChecksum,
      transformedChecksum,
      integrityHash: legacySig,
      integrityKeyId: keyId,
    };
    db.prepare(
      `INSERT INTO "${legacyAuditUpgradeInternals.ANCHOR_TABLE}" ("id", "sourceChecksum", "transformedChecksum", "integrityHash", "integrityKeyId", "anchorHash") VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      anchor.id,
      anchor.sourceChecksum,
      anchor.transformedChecksum,
      anchor.integrityHash,
      anchor.integrityKeyId,
      hmac(anchor)
    );

    const manifest = {
      migration: legacyAuditUpgradeInternals.MIGRATION,
      rowCount: 1,
      sourceAggregateChecksum: sha256(`audit-legacy-num:${sourceChecksum}`),
      transformedAggregateChecksum: sha256(`audit-legacy-num:${legacySig}`),
      integrityKeyId: keyId,
      completedAt: '2026-01-02T00:00:00.000Z',
    };
    db.prepare(
      `INSERT INTO "${legacyAuditUpgradeInternals.MANIFEST_TABLE}" ("migration", "rowCount", "sourceAggregateChecksum", "transformedAggregateChecksum", "integrityKeyId", "manifestHash", "completedAt") VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      manifest.migration,
      manifest.rowCount,
      manifest.sourceAggregateChecksum,
      manifest.transformedAggregateChecksum,
      manifest.integrityKeyId,
      hmac(manifest),
      manifest.completedAt
    );

    // Must accept the prior numeric-string HMAC signature cleanly.
    assert.equal(stageLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');
    assert.equal(restoreLegacyAuditLogs(db).state, 'ALREADY_COMPLETE');

    // Tampered createdAt or operation must still fail closed.
    db.exec(
      `UPDATE "AuditLog" SET "createdAt" = ${epochMs + 1000} WHERE "id" = 'audit-legacy-num'`
    );
    assert.throws(() => stageLegacyAuditLogs(db), /completed event integrity validation failed/);
  });
});
