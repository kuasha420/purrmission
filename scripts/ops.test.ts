import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import {
  classifyMigrationDatabaseTables,
  runMigrationPreflight,
  stageLegacyHardeningRows,
} from './deploy-migrations.js';
import { selectCanonicalGuardianRow } from './reconcile-guardians-owners.js';

describe('Operations Scripts', () => {
  const temporaryDirectories: string[] = [];
  let preInvariantTemplateNoHistory = '';
  let preInvariantTemplateWithHistory = '';
  let freshDeployedTemplate = '';

  const applySqlToFile = (databasePath: string, sql: string): void => {
    execFileSync('sqlite3', ['-bail', databasePath], { input: sql });
  };

  const buildPreInvariantTemplate = (
    databasePath: string,
    recordMigrationHistory: boolean
  ): void => {
    const sourceMigrationsRoot = path.join(process.cwd(), 'prisma', 'migrations');
    if (recordMigrationHistory) {
      applySqlToFile(
        databasePath,
        `CREATE TABLE "_prisma_migrations" (
           "id" TEXT PRIMARY KEY NOT NULL,
           "checksum" TEXT NOT NULL,
           "finished_at" DATETIME,
           "migration_name" TEXT NOT NULL,
           "logs" TEXT,
           "rolled_back_at" DATETIME,
           "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
           "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
         );`
      );
    }
    const migrations = fs
      .readdirSync(sourceMigrationsRoot)
      .filter((name) => name < '20260724110100_guardian_assignment_invariant')
      .sort();
    for (const migration of migrations) {
      const sql = fs.readFileSync(
        path.join(sourceMigrationsRoot, migration, 'migration.sql'),
        'utf8'
      );
      applySqlToFile(databasePath, sql);
      if (recordMigrationHistory) {
        const checksum = createHash('sha256').update(sql).digest('hex');
        applySqlToFile(
          databasePath,
          `INSERT INTO "_prisma_migrations"
             ("id", "checksum", "finished_at", "migration_name", "started_at", "applied_steps_count")
           VALUES
             ('fixture-${migration}', '${checksum}', CURRENT_TIMESTAMP, '${migration}', CURRENT_TIMESTAMP, 1);`
        );
      }
    }
  };

  before(() => {
    const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-ops-templates-'));
    temporaryDirectories.push(templateRoot);

    preInvariantTemplateNoHistory = path.join(templateRoot, 'pre-no-history.db');
    preInvariantTemplateWithHistory = path.join(templateRoot, 'pre-with-history.db');
    freshDeployedTemplate = path.join(templateRoot, 'fresh-deployed.db');

    buildPreInvariantTemplate(preInvariantTemplateNoHistory, false);
    buildPreInvariantTemplate(preInvariantTemplateWithHistory, true);
    applySqlToFile(freshDeployedTemplate, 'VACUUM;');
    const deployResult = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/deploy-migrations.ts'],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${freshDeployedTemplate}` },
        encoding: 'utf8',
      }
    );
    assert.equal(
      deployResult.status,
      0,
      `Template deploy failed:\n${deployResult.stdout}\n${deployResult.stderr}`
    );
  });

  after(() => {
    for (const directory of temporaryDirectories) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  // rotate-keys.ts is harder to test without a full Prisma mock setup,
  // but we can verify it exports what we expect and doesn't crash on import.
  describe('rotate-keys', () => {
    it('should be importable without side effects', async () => {
      const module = await import('./rotate-keys.js');
      assert.ok(module);
    });
  });

  describe('supported migration command', () => {
    it('does not document a raw Prisma deployment bypass in operational files', () => {
      const operationalFiles = [
        'README.md',
        'DEPLOY.md',
        'AGENTS.md',
        'docs/deployment-checklist.md',
        'apps/purrmission-bot/README.md',
        'scripts/quick-start.sh',
        '.github/workflows/deploy.yml',
        'package.json',
      ];
      const rawDeployCommand = /\b(?:npx|pnpm\s+exec)\s+prisma\s+migrate\s+deploy\b/;

      for (const file of operationalFiles) {
        assert.doesNotMatch(
          fs.readFileSync(path.join(process.cwd(), file), 'utf8'),
          rawDeployCommand,
          `${file} must direct operators through pnpm prisma:deploy`
        );
      }
      assert.doesNotMatch(
        fs.readFileSync(path.join(process.cwd(), 'scripts/quick-start.sh'), 'utf8'),
        /prisma:deploy\s*\|\|/,
        'quick-start must propagate migration deployment failures'
      );

      const deployWorkflow = fs.readFileSync(
        path.join(process.cwd(), '.github/workflows/deploy.yml'),
        'utf8'
      );
      assert.match(deployWorkflow, /pnpm prisma:deploy/);
      assert.match(deployWorkflow, /scripts\/deploy-migrations\.ts/);
      assert.match(deployWorkflow, /scripts\/reconcile-guardians-owners\.ts/);
      assert.match(deployWorkflow, /dist-scripts\/backup-db-cli\.js/);
      assert.ok(
        deployWorkflow.indexOf('nvm install "$pinned_node_version"') <
          deployWorkflow.indexOf('dist-scripts/backup-db-cli.js'),
        'the deploy host must install the pinned Node runtime before running backup verification'
      );
      assert.match(
        deployWorkflow,
        /NVM is required on the deploy host/,
        'missing NVM must fail with an actionable deployment diagnostic'
      );
      assert.ok(
        deployWorkflow.indexOf('dist-scripts/backup-db-cli.js') <
          deployWorkflow.indexOf('pnpm prisma:deploy'),
        'verified offsite restore must complete before migrations'
      );
      assert.ok(
        deployWorkflow.indexOf('dist-scripts/backup-db-cli.js') <
          deployWorkflow.indexOf('pm2 stop Purrmission'),
        'a backup-gate failure must leave the existing production process running'
      );
      assert.doesNotMatch(
        deployWorkflow,
        /cp\s+[^\n]*\.(?:db|sqlite)[^\n]*backups/,
        'deploy workflow must not substitute a plaintext local copy for verified backup'
      );
      for (const script of [
        'scripts/backup-db.ts',
        'scripts/backup-db-cli.ts',
        'scripts/deploy-migrations.ts',
        'scripts/reconcile-guardians-owners.ts',
        'scripts/validate-env.cjs',
      ]) {
        assert.match(
          deployWorkflow,
          new RegExp(`- ['"]${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`),
          `${script} must trigger the deploy workflow when it changes`
        );
      }
    });
  });

  describe('guardian-owner reconciliation', () => {
    const at = (day: number) => new Date(`2026-07-${String(day).padStart(2, '0')}T00:00:00Z`);

    it('preserves Writer plus explicit Guardian when a stale OWNER mirror is duplicated', () => {
      const rows = [
        {
          id: 'stale-owner-mirror',
          resourceId: 'resource-1',
          discordUserId: 'writer-and-guardian',
          role: 'OWNER' as const,
          createdAt: at(20),
        },
        {
          id: 'explicit-guardian',
          resourceId: 'resource-1',
          discordUserId: 'writer-and-guardian',
          role: 'GUARDIAN' as const,
          createdAt: at(21),
        },
      ];

      const kept = selectCanonicalGuardianRow(rows, 'canonical-project-owner');
      assert.equal(kept.id, 'explicit-guardian');
      assert.equal(kept.role, 'GUARDIAN');
    });

    it('retains OWNER for the canonical Project Owner and standalone Resource Owner', () => {
      const rows = [
        {
          id: 'guardian',
          resourceId: 'resource-1',
          discordUserId: 'canonical-project-owner',
          role: 'GUARDIAN' as const,
          createdAt: at(20),
        },
        {
          id: 'owner',
          resourceId: 'resource-1',
          discordUserId: 'canonical-project-owner',
          role: 'OWNER' as const,
          createdAt: at(21),
        },
      ];

      assert.equal(selectCanonicalGuardianRow(rows, 'canonical-project-owner').role, 'OWNER');
      assert.equal(selectCanonicalGuardianRow(rows).role, 'OWNER');
    });

    it('does not promote an ambiguous stale OWNER-only row to Guardian authority', () => {
      const staleOwnerOnly = [
        {
          id: 'ambiguous-stale-owner',
          resourceId: 'resource-1',
          discordUserId: 'former-owner',
          role: 'OWNER' as const,
          createdAt: at(20),
        },
      ];

      const kept = selectCanonicalGuardianRow(staleOwnerOnly, 'canonical-project-owner');
      assert.equal(kept.role, 'OWNER');
      assert.notEqual(kept.role, 'GUARDIAN');
    });
  });

  describe('safe migration deployment', () => {
    const createTemporaryDatabase = (name: string): string => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `purrmission-${name}-`));
      temporaryDirectories.push(directory);
      return path.join(directory, 'test.db');
    };

    const applySql = (databasePath: string, sql: string): void => {
      execFileSync('sqlite3', ['-bail', databasePath], { input: sql });
    };

    const applyMigrationsBeforeGuardianInvariant = (
      databasePath: string,
      recordMigrationHistory = false
    ): void => {
      const source = recordMigrationHistory
        ? preInvariantTemplateWithHistory
        : preInvariantTemplateNoHistory;
      fs.copyFileSync(source, databasePath);
    };

    const runSupportedDeploy = (databasePath: string) =>
      spawnSync(process.execPath, ['--import', 'tsx', 'scripts/deploy-migrations.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${databasePath}` },
        encoding: 'utf8',
      });

    it('classifies a fresh database and fails closed on initialized partial schemas', () => {
      assert.equal(classifyMigrationDatabaseTables([]), 'FRESH');
      assert.throws(
        () => classifyMigrationDatabaseTables(['_prisma_migrations', 'Guardian']),
        /missing required table\(s\)/
      );
    });

    it('returns nonzero for an initialized database missing reconciliation tables', () => {
      const databasePath = createTemporaryDatabase('corrupt-deploy');
      applySql(databasePath, 'CREATE TABLE "Guardian" ("id" TEXT PRIMARY KEY);');

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 1);
      assert.match(`${result.stdout}\n${result.stderr}`, /missing required table\(s\)/);
    });

    it('reconciles populated data before applying the published Guardian invariant', async () => {
      const databasePath = createTemporaryDatabase('guardian-upgrade');
      applyMigrationsBeforeGuardianInvariant(databasePath);
      applySql(
        databasePath,
        `PRAGMA foreign_keys=ON;
         INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
           VALUES ('resource-1', 'Protected', 'ONE_OF_N', 'key');
         INSERT INTO "Project" ("id", "name", "ownerId", "updatedAt")
           VALUES ('project-1', 'Project', 'canonical-owner', '2026-07-01T00:00:00Z');
         INSERT INTO "ProjectMember" ("id", "projectId", "userId", "role", "addedBy", "updatedAt")
           VALUES ('member-1', 'project-1', 'writer-guardian', 'WRITER', 'canonical-owner', '2026-07-01T00:00:00Z');
         INSERT INTO "Environment" ("id", "name", "slug", "projectId", "updatedAt", "resourceId")
           VALUES ('environment-1', 'Production', 'prod', 'project-1', '2026-07-01T00:00:00Z', 'resource-1');
         INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
           VALUES ('stale-owner', 'resource-1', 'writer-guardian', 'OWNER', '2026-07-01T00:00:00Z');
         INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
           VALUES ('explicit-guardian', 'resource-1', 'writer-guardian', 'GUARDIAN', '2026-07-02T00:00:00Z');
         INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
           VALUES ('ambiguous-owner-only', 'resource-1', 'former-owner', 'OWNER', '2026-07-03T00:00:00Z');`
      );

      const prisma = new PrismaClient({
        datasources: { db: { url: `file:${databasePath}` } },
      });
      try {
        assert.equal(await runMigrationPreflight(prisma), 'INITIALIZED');
      } finally {
        await prisma.$disconnect();
      }

      applySql(
        databasePath,
        fs.readFileSync(
          path.join(
            process.cwd(),
            'prisma/migrations/20260724110100_guardian_assignment_invariant/migration.sql'
          ),
          'utf8'
        )
      );

      const rows = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "discordUserId" || ':' || "role" FROM "Guardian" ORDER BY "discordUserId";`,
        ],
        { encoding: 'utf8' }
      )
        .trim()
        .split('\n');
      assert.deepEqual(rows, ['former-owner:OWNER', 'writer-guardian:GUARDIAN']);
    });

    it('preserves populated legacy AuditLog rows through the published hardening migration', () => {
      const databasePath = createTemporaryDatabase('audit-history-blocker');
      applyMigrationsBeforeGuardianInvariant(databasePath, true);
      applySql(
        databasePath,
        `INSERT INTO "AuditLog" ("id", "action", "status")
         VALUES ('legacy-audit', 'FIELD_ACCESSED', 'SUCCESS');`
      );

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

      const auditRow = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "eventType" || ':' || "outcomeCode" || ':' || "actorType"
           FROM "AuditLog" WHERE "id" = 'legacy-audit';`,
        ],
        { encoding: 'utf8' }
      ).trim();
      assert.equal(auditRow, 'FIELD_ACCESSED:SUCCESS:SERVICE');
      assert.equal(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            databasePath,
            `SELECT COUNT(*) FROM "sqlite_master"
             WHERE "type" = 'table' AND "name" LIKE '_purrmission_stage_%';`,
          ],
          { encoding: 'utf8' }
        ).trim(),
        '0'
      );
    });

    it('safely maps legacy audit context through the signed v2 restoration path', () => {
      const databasePath = createTemporaryDatabase('audit-context-blocker');
      applyMigrationsBeforeGuardianInvariant(databasePath, true);
      applySql(
        databasePath,
        `INSERT INTO "AuditLog" ("id", "action", "status", "context")
         VALUES ('legacy-audit-context', 'FIELD_ACCESSED', 'SUCCESS', '{"unknown":"value"}');`
      );

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            databasePath,
            `SELECT "schemaVersion" || ':' || "eventType" FROM "AuditLog" WHERE "id" = 'legacy-audit-context';`,
          ],
          { encoding: 'utf8' }
        ).trim(),
        '2:FIELD_ACCESSED'
      );
    });

    it('preserves Guardian data and supplies stable compatibility versions on populated deploy', () => {
      const databasePath = createTemporaryDatabase('version-history-blocker');
      applyMigrationsBeforeGuardianInvariant(databasePath, true);
      applySql(
        databasePath,
        `INSERT INTO "TOTPAccount"
           ("id", "ownerDiscordUserId", "accountName", "secret", "shared", "createdAt", "updatedAt")
           VALUES ('legacy-shared-totp', 'seed-owner', 'Legacy shared', 'encrypted-seed', 1,
                   '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z');
         INSERT INTO "Resource" ("id", "name", "mode", "apiKey", "totpAccountId")
           VALUES ('resource-1', 'Protected', 'ONE_OF_N', 'key', 'legacy-shared-totp');
         INSERT INTO "ApiToken" ("id", "token", "userId", "name", "expiresAt")
           VALUES ('legacy-token', 'plaintext-equivalent-hash', 'legacy-user', 'Legacy token',
                   '2030-01-01T00:00:00Z');
         INSERT INTO "AuthSession" ("id", "deviceCode", "userCode", "status", "expiresAt", "updatedAt")
           VALUES ('legacy-session', 'legacy-device', 'LEGA-CY00', 'PENDING',
                   '2030-01-01T00:00:00Z', '2026-07-01T00:00:00Z');
         INSERT INTO "Project" ("id", "name", "ownerId", "updatedAt")
           VALUES ('project-1', 'Project', 'canonical-owner', '2026-07-01T00:00:00Z');
         INSERT INTO "Environment" ("id", "name", "slug", "projectId", "updatedAt", "resourceId")
           VALUES ('environment-1', 'Production', 'prod', 'project-1', '2026-07-01T00:00:00Z', 'resource-1');
         INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
           VALUES ('stale-owner', 'resource-1', 'writer-guardian', 'OWNER', '2026-07-01T00:00:00Z');
         INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
           VALUES ('explicit-guardian', 'resource-1', 'writer-guardian', 'GUARDIAN', '2026-07-02T00:00:00Z');
         INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
           VALUES ('resource-standalone', 'Standalone', 'ONE_OF_N', 'key-standalone');
         INSERT INTO "ResourceField" ("id", "resourceId", "name", "value", "createdAt", "updatedAt")
           VALUES ('field-1', 'resource-1', 'SECRET_KEY', 'v1:encrypted-value',
                   '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z');
         INSERT INTO "ApprovalRequest" ("id", "resourceId", "status", "context", "expiresAt")
           VALUES ('req-project', 'resource-1', 'APPROVED', '{"reason":"deploy"}', NULL);
         INSERT INTO "ApprovalRequest" ("id", "resourceId", "status", "context", "expiresAt")
           VALUES ('req-standalone', 'resource-standalone', 'EXPIRED', '{"reason":"check"}',
                   '2026-07-05T00:00:00Z');`
      );

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

      const preservedRequests = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "id" || '|' || "status" || '|' || "targetVersion" || '|' ||
                  CASE WHEN "policyVersion" LIKE '29:purrmission.target-version.v1|23:project-resource-policy|%' THEN 'project-policy' ELSE "policyVersion" END
           FROM "ApprovalRequest" ORDER BY "id";`,
        ],
        { encoding: 'utf8' }
      )
        .trim()
        .split('\n');
      assert.deepEqual(preservedRequests, [
        'req-project|APPROVED|legacy-resource-resource-1|project-policy',
        'req-standalone|EXPIRED|legacy-resource-resource-standalone|legacy-resource-resource-standalone',
      ]);
      const preservedField = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "value" || '|' || CASE WHEN "version" LIKE 'field-%' THEN 'versioned' ELSE "version" END
           FROM "ResourceField" WHERE "id" = 'field-1';`,
        ],
        { encoding: 'utf8' }
      ).trim();
      assert.equal(preservedField, 'v1:encrypted-value|versioned');

      const guardianRows = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "discordUserId" || ':' || "role" FROM "Guardian" ORDER BY "discordUserId";`,
        ],
        { encoding: 'utf8' }
      ).trim();
      assert.equal(guardianRows, 'writer-guardian:GUARDIAN');
      const compatibilityVersions = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT "policyVersion" FROM "Project" WHERE "id" = 'project-1';
           SELECT "version" FROM "Resource" WHERE "id" = 'resource-1';`,
        ],
        { encoding: 'utf8' }
      )
        .trim()
        .split('\n');
      assert.deepEqual(compatibilityVersions, [
        'legacy-policy-project-1',
        'legacy-resource-resource-1',
      ]);
      const custodyState = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT COUNT(*) FROM "TOTPAccount" WHERE "id" = 'legacy-shared-totp';
           SELECT COALESCE("totpAccountId", 'UNLINKED') FROM "Resource" WHERE "id" = 'resource-1';
           SELECT COUNT(*) FROM "TOTPLinkConsent";
           SELECT COUNT(*) FROM "TOTPDelegationConsent";`,
        ],
        { encoding: 'utf8' }
      )
        .trim()
        .split('\n');
      assert.deepEqual(custodyState, ['1', 'UNLINKED', '0', '0']);
      const credentialCutover = execFileSync(
        'sqlite3',
        [
          '-noheader',
          databasePath,
          `SELECT COUNT(*) FROM pragma_table_info('Resource') WHERE "name" = 'apiKey';
           SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'ApiToken';
           SELECT COUNT(*) FROM "AuthSession";
           SELECT COUNT(*) FROM "Credential";`,
        ],
        { encoding: 'utf8' }
      )
        .trim()
        .split('\n');
      assert.deepEqual(credentialCutover, ['0', '0', '0', '0']);
    });

    it('resumes safely after interruption leaves the complete pre-migration stage', async () => {
      const databasePath = createTemporaryDatabase('staged-resume');
      applyMigrationsBeforeGuardianInvariant(databasePath, true);
      applySql(
        databasePath,
        `INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
           VALUES ('resource-resume', 'Protected', 'ONE_OF_N', 'key');
         INSERT INTO "Project" ("id", "name", "ownerId", "updatedAt")
           VALUES ('project-resume', 'Project', 'owner', '2026-07-01T00:00:00Z');
         INSERT INTO "Environment" ("id", "name", "slug", "projectId", "updatedAt", "resourceId")
           VALUES ('environment-resume', 'Production', 'prod', 'project-resume', '2026-07-01T00:00:00Z', 'resource-resume');`
      );

      const prisma = new PrismaClient({
        datasources: { db: { url: `file:${databasePath}` } },
      });
      try {
        assert.equal(await stageLegacyHardeningRows(prisma), true);
      } finally {
        await prisma.$disconnect();
      }
      assert.equal(
        execFileSync('sqlite3', ['-noheader', databasePath, `SELECT COUNT(*) FROM "Resource";`], {
          encoding: 'utf8',
        }).trim(),
        '0'
      );

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            databasePath,
            `SELECT "version" FROM "Resource" WHERE "id" = 'resource-resume';`,
          ],
          { encoding: 'utf8' }
        ).trim(),
        'legacy-resource-resource-resume'
      );
    });

    it('resumes safely from a legacy three-table stage created by an earlier deploy wrapper', () => {
      const preMigrationDb = createTemporaryDatabase('legacy-three-table-pre');
      applyMigrationsBeforeGuardianInvariant(preMigrationDb, true);
      applySql(
        preMigrationDb,
        `INSERT INTO "TOTPAccount"
           ("id", "ownerDiscordUserId", "accountName", "secret", "shared", "createdAt", "updatedAt")
           VALUES ('legacy-3-totp', 'owner', 'Legacy 3', 'enc-seed', 0,
                   '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z');
         INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
           VALUES ('legacy-3-res', 'Protected', 'ONE_OF_N', 'key');
         INSERT INTO "Project" ("id", "name", "ownerId", "updatedAt")
           VALUES ('legacy-3-proj', 'Project', 'owner', '2026-07-01T00:00:00Z');
         INSERT INTO "Environment" ("id", "name", "slug", "projectId", "updatedAt", "resourceId")
           VALUES ('legacy-3-env', 'Prod', 'prod', 'legacy-3-proj', '2026-07-01T00:00:00Z', 'legacy-3-res');
         INSERT INTO "ApprovalRequest" ("id", "resourceId", "status", "context", "expiresAt")
           VALUES ('legacy-3-req', 'legacy-3-res', 'APPROVED', '{"reason":"resume"}', NULL);
         PRAGMA foreign_keys=OFF;
         CREATE TABLE "_purrmission_stage_Project" AS SELECT * FROM "Project";
         CREATE TABLE "_purrmission_stage_Resource" AS SELECT * FROM "Resource";
         CREATE TABLE "_purrmission_stage_TOTPAccount" AS SELECT * FROM "TOTPAccount";
         DELETE FROM "Project";
         DELETE FROM "Resource";
         DELETE FROM "TOTPAccount";
         PRAGMA foreign_keys=ON;`
      );

      const preResult = runSupportedDeploy(preMigrationDb);
      assert.equal(preResult.status, 0, `${preResult.stdout}\n${preResult.stderr}`);
      assert.deepEqual(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            preMigrationDb,
            `SELECT "version" FROM "Resource" WHERE "id" = 'legacy-3-res';
             SELECT "targetVersion" FROM "ApprovalRequest" WHERE "id" = 'legacy-3-req';
             SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" LIKE '_purrmission_stage_%';`,
          ],
          { encoding: 'utf8' }
        )
          .trim()
          .split('\n'),
        ['legacy-resource-legacy-3-res', 'legacy-resource-legacy-3-res', '0']
      );

      // Post-hardening resume with only the legacy three-table stage (ApprovalRequest already migrated)
      const postMigrationDb = createTemporaryDatabase('legacy-three-table-post');
      fs.copyFileSync(freshDeployedTemplate, postMigrationDb);
      applySql(
        postMigrationDb,
        `CREATE TABLE "_purrmission_stage_Project" AS SELECT * FROM "Project" WHERE 0;
         CREATE TABLE "_purrmission_stage_Resource" AS SELECT * FROM "Resource" WHERE 0;
         CREATE TABLE "_purrmission_stage_TOTPAccount" AS SELECT * FROM "TOTPAccount" WHERE 0;
         INSERT INTO "_purrmission_stage_Project"
           ("id", "name", "ownerId", "policyVersion", "createdAt", "updatedAt")
           VALUES ('post-3-proj', 'Project', 'owner', 'old', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
         INSERT INTO "_purrmission_stage_Resource"
           ("id", "name", "mode", "createdAt", "version", "totpLinkVersion")
           VALUES ('post-3-res', 'Protected', 'ONE_OF_N', CURRENT_TIMESTAMP, 'old', 'old');
         INSERT INTO "_purrmission_stage_TOTPAccount"
           ("id", "ownerDiscordUserId", "accountName", "secret", "version", "createdAt", "updatedAt")
           VALUES ('post-3-totp', 'owner', 'Legacy Post', 'enc-seed', 'old', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`
      );
      const postResult = runSupportedDeploy(postMigrationDb);
      assert.equal(postResult.status, 0, `${postResult.stdout}\n${postResult.stderr}`);
      assert.deepEqual(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            postMigrationDb,
            `SELECT "version" FROM "Resource" WHERE "id" = 'post-3-res';
             SELECT COUNT(*) FROM "TOTPAccount" WHERE "id" = 'post-3-totp';
             SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "name" LIKE '_purrmission_stage_%';`,
          ],
          { encoding: 'utf8' }
        )
          .trim()
          .split('\n'),
        ['legacy-resource-post-3-res', '1', '0']
      );
    });

    it('fails closed when any seed-bearing recovery stage table is residual by itself', () => {
      const databasePath = createTemporaryDatabase('partial-stage');
      fs.copyFileSync(freshDeployedTemplate, databasePath);
      applySql(
        databasePath,
        `CREATE TABLE "_purrmission_stage_TOTPAccount" AS
           SELECT * FROM "TOTPAccount" WHERE 0;
         INSERT INTO "_purrmission_stage_TOTPAccount"
           ("id", "ownerDiscordUserId", "accountName", "secret", "version", "createdAt", "updatedAt")
         VALUES
           ('residual-totp', 'owner', 'Residual', 'SENSITIVE-SEED', 'v1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`
      );

      const result = runSupportedDeploy(databasePath);
      assert.equal(result.status, 1);
      assert.match(`${result.stdout}\n${result.stderr}`, /Incomplete hardening recovery stage/);
      assert.equal(
        execFileSync(
          'sqlite3',
          [
            '-noheader',
            databasePath,
            `SELECT "secret" FROM "_purrmission_stage_TOTPAccount" WHERE "id" = 'residual-totp';`,
          ],
          { encoding: 'utf8' }
        ).trim(),
        'SENSITIVE-SEED'
      );
    });

    it('deploys every migration on a fresh empty database through the supported wrapper', () => {
      const databasePath = createTemporaryDatabase('fresh-deploy');
      fs.copyFileSync(freshDeployedTemplate, databasePath);

      const appliedCount = Number(
        execFileSync(
          'sqlite3',
          ['-noheader', databasePath, 'SELECT COUNT(*) FROM "_prisma_migrations";'],
          { encoding: 'utf8' }
        ).trim()
      );
      const migrationCount = fs
        .readdirSync(path.join(process.cwd(), 'prisma', 'migrations'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory()).length;
      assert.equal(appliedCount, migrationCount);
    });
  });
});
