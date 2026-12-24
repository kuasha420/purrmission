import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('reconcile-guardians-owners CLI (real SQLite)', () => {
  let templateDir: string;
  let templateDbPath: string;
  const tempDirs: string[] = [];

  before(() => {
    templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-reconcile-tpl-'));
    templateDbPath = path.join(templateDir, 'pre-invariant.db');

    // Apply all migrations strictly prior to the unique (resourceId, discordUserId) invariant
    // so we can seed realistic duplicate/orphaned legacy Guardian rows.
    const migrationsRoot = path.join(process.cwd(), 'prisma', 'migrations');
    const migrations = fs
      .readdirSync(migrationsRoot)
      .filter((name) => name < '20260724110100_guardian_assignment_invariant')
      .sort();

    for (const migration of migrations) {
      const sql = fs.readFileSync(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8');
      execFileSync('sqlite3', ['-bail', templateDbPath], { input: sql });
    }
  });

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (templateDir) {
      fs.rmSync(templateDir, { recursive: true, force: true });
    }
  });

  function seedLegacyDb(label: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purrmission-reconcile-${label}-`));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    fs.copyFileSync(templateDbPath, dbPath);

    execFileSync('sqlite3', ['-bail', dbPath], {
      input: `
        INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
          VALUES ('res-linked', 'Linked Prod', 'ONE_OF_N', 'key-1');
        INSERT INTO "Resource" ("id", "name", "mode", "apiKey")
          VALUES ('res-standalone', 'Standalone', 'ONE_OF_N', 'key-2');
        INSERT INTO "Project" ("id", "name", "ownerId", "updatedAt")
          VALUES ('proj-1', 'Alpha', 'canonical-owner', '2026-07-01T00:00:00Z');
        INSERT INTO "Environment" ("id", "name", "slug", "projectId", "updatedAt", "resourceId")
          VALUES ('env-1', 'Prod', 'prod', 'proj-1', '2026-07-01T00:00:00Z', 'res-linked');

        -- Duplicate for non-canonical subject on project-linked resource: must keep GUARDIAN, delete stale OWNER
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-stale-owner', 'res-linked', 'writer-user', 'OWNER', '2026-07-01T00:00:00Z');
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-explicit-guard', 'res-linked', 'writer-user', 'GUARDIAN', '2026-07-02T00:00:00Z');

        -- Duplicate for canonical Project Owner: must keep OWNER, delete redundant GUARDIAN
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-owner-dup-guard', 'res-linked', 'canonical-owner', 'GUARDIAN', '2026-07-01T00:00:00Z');
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-owner-dup-owner', 'res-linked', 'canonical-owner', 'OWNER', '2026-07-02T00:00:00Z');

        -- Ambiguous orphaned OWNER-only row on project-linked resource: must be retained for review
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-ambiguous-owner', 'res-linked', 'former-owner', 'OWNER', '2026-07-03T00:00:00Z');

        -- Standalone resource OWNER row: untouched
        INSERT INTO "Guardian" ("id", "resourceId", "discordUserId", "role", "createdAt")
          VALUES ('g-standalone-owner', 'res-standalone', 'solo-owner', 'OWNER', '2026-07-01T00:00:00Z');
      `,
    });
    return dbPath;
  }

  function queryGuardians(dbPath: string): string[] {
    return execFileSync(
      'sqlite3',
      [
        '-noheader',
        dbPath,
        'SELECT "id" || \'|\' || "discordUserId" || \'|\' || "role" FROM "Guardian" ORDER BY "id";',
      ],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  }

  function runCli(dbPath: string, args: string[]) {
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/reconcile-guardians-owners.ts', ...args],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
        encoding: 'utf8',
      }
    );
  }

  it('reports duplicates and ambiguous OWNER rows in dry-run mode without modifying the database', () => {
    const dbPath = seedLegacyDb('dry-run');
    const beforeRows = queryGuardians(dbPath);

    const result = runCli(dbPath, []);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Mode: DRY-RUN/);
    assert.match(result.stdout, /Duplicate guardian rows to delete: 2/);
    assert.match(result.stdout, /Ambiguous project-linked OWNER rows retained for review: 2/);

    assert.deepEqual(queryGuardians(dbPath), beforeRows);
  });

  it('deletes only noncanonical duplicates in --execute mode and is idempotent on re-run', () => {
    const dbPath = seedLegacyDb('execute');

    const first = runCli(dbPath, ['--execute']);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /Mode: EXECUTE/);
    assert.match(first.stdout, /Successfully deleted 2 guardian rows/);

    assert.deepEqual(queryGuardians(dbPath), [
      'g-ambiguous-owner|former-owner|OWNER',
      'g-explicit-guard|writer-user|GUARDIAN',
      'g-owner-dup-owner|canonical-owner|OWNER',
      'g-standalone-owner|solo-owner|OWNER',
    ]);

    const second = runCli(dbPath, ['--execute']);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.match(second.stdout, /No duplicate Guardian assignments require reconciliation/);
  });
});
