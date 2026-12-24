import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient, type Prisma } from '@prisma/client';

import {
  PrismaApprovalGrantRepository,
  PrismaApprovalRequestRepository,
  PrismaAuditRepository,
  PrismaAuthRepository,
  PrismaCallbackDestinationRepository,
  PrismaCredentialRepository,
  PrismaGuardianRepository,
  PrismaOutboxRepository,
  PrismaProjectRepository,
  PrismaResourceFieldRepository,
  PrismaResourceRepository,
  PrismaTOTPRepository,
  PrismaWebSessionRepository,
  type Repositories,
} from '../domain/repositories.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MIGRATIONS_ROOT = path.join(REPO_ROOT, 'prisma', 'migrations');

let templateDir: string | null = null;
let templateDbPath: string | null = null;

function ensureTemplateDatabase(): string {
  if (templateDbPath && fs.existsSync(templateDbPath)) {
    return templateDbPath;
  }

  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-sqlite-template-'));
  const dbPath = path.join(templateDir, 'template.db');

  const migrations = fs
    .readdirSync(MIGRATIONS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const migration of migrations) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_ROOT, migration, 'migration.sql'), 'utf8');
    execFileSync('sqlite3', ['-bail', dbPath], { input: sql });
  }

  templateDbPath = dbPath;

  process.once('exit', () => {
    if (templateDir) {
      try {
        fs.rmSync(templateDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures during process exit
      }
      templateDir = null;
      templateDbPath = null;
    }
  });

  return dbPath;
}

export function createPrismaRepositories(prisma: PrismaClient): Repositories {
  return {
    transaction: <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(callback),
    resources: new PrismaResourceRepository(prisma),
    guardians: new PrismaGuardianRepository(prisma),
    approvalRequests: new PrismaApprovalRequestRepository(prisma),
    totp: new PrismaTOTPRepository(prisma),
    resourceFields: new PrismaResourceFieldRepository(prisma),
    audit: new PrismaAuditRepository(prisma),
    auth: new PrismaAuthRepository(prisma),
    projects: new PrismaProjectRepository(prisma),
    outbox: new PrismaOutboxRepository(prisma),
    credentials: new PrismaCredentialRepository(prisma),
    approvalGrants: new PrismaApprovalGrantRepository(prisma),
    callbackDestinations: new PrismaCallbackDestinationRepository(prisma),
    webSessions: new PrismaWebSessionRepository(prisma),
  };
}

export interface SqliteTestDb {
  prisma: PrismaClient;
  repositories: Repositories;
  dbPath: string;
  cleanup: () => Promise<void>;
}

/**
 * Create an isolated migrated SQLite database for a single test or suite.
 * Copies a process-wide migrated template DB so each test gets full real SQLite
 * semantics (constraints, transactions, atomic updateMany, raw SQL) quickly.
 */
export function createSqliteTestDb(label = 'test'): SqliteTestDb {
  const sourceTemplate = ensureTemplateDatabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purrmission-db-${label}-`));
  const dbPath = path.join(dir, 'test.db');
  fs.copyFileSync(sourceTemplate, dbPath);

  const prisma = new PrismaClient({
    datasources: { db: { url: `file:${dbPath}` } },
  });
  const repositories = createPrismaRepositories(prisma);

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await prisma.$disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { prisma, repositories, dbPath, cleanup };
}
