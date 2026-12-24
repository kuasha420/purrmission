import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PrismaClient, type Prisma } from '@prisma/client';
import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
} from 'discord.js';
import type { FastifyInstance } from 'fastify';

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
  type Repositories,
} from '../domain/repositories.js';
import { PAWTHY_SCOPES } from '../domain/auth.js';
import { createServices, type Services } from '../domain/services.js';
import { createHttpServer } from '../http/server.js';
import { AuditService, buildOutboxEvent } from '../domain/audit.js';
import { OutboxWorker } from '../domain/outbox_worker.js';
import { computeKeyedDigestRecord } from '../domain/crypto.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import { ConflictError } from '../domain/errors.js';
import { ForbiddenError } from '../domain/ports.js';
import { SSRFSafeWebhookClient } from '../domain/webhook.js';
import { createDiscordClient } from '../discord/client.js';
import { Events, type Message } from 'discord.js';
import { handleResourceAutocomplete, handleResourceCommand } from '../discord/commands/resource.js';
import { handleProjectCommand } from '../discord/commands/project.js';
import { handleGuardianCommand } from '../discord/commands/guardian.js';
import { handleAccessCommand } from '../discord/commands/access.js';
import { handleApprovalButton } from '../discord/interactions/approvalButtons.js';
import type { CommandContext } from '../discord/commands/context.js';
import { correlationStorage } from '../logging/correlationContext.js';
import { RateLimiter } from '../infra/rateLimit.js';
import { extractDiscordText } from './discordMock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');

const mockDiscordClient = {
  isReady: () => true,
  user: { tag: 'ConformanceBot#0000' },
  channels: { fetch: async () => null },
  users: { fetch: async () => null },
  login: async () => 'token',
  destroy: () => {},
  on: () => {},
  once: () => {},
} as unknown as Client;

function createMigratedSqliteDatabase(): { tempDir: string; dbPath: string; dbUrl: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-124-gate-'));
  const dbPath = path.join(tempDir, 'conformance.db');
  const migrationsRoot = path.join(REPO_ROOT, 'prisma', 'migrations');
  const migrationDirs = fs
    .readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    for (const dir of migrationDirs) {
      const sqlPath = path.join(migrationsRoot, dir, 'migration.sql');
      if (fs.existsSync(sqlPath)) {
        const sql = fs.readFileSync(sqlPath, 'utf8');
        sqlite.exec(sql);
      }
    }
  } finally {
    sqlite.close();
  }

  return { tempDir, dbPath, dbUrl: `file:${dbPath}?connection_limit=1&socket_timeout=10` };
}

function createPrismaBackedRepositories(prisma: PrismaClient): Repositories {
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
  };
}

function listTsSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsSourceFiles(fullPath));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Issue #124 Cross-Surface Integration & Production-SQLite Conformance Gate', () => {
  let tempDir: string;
  let dbPath: string;
  let prisma: PrismaClient;
  let repositories: Repositories;
  let services: Services;
  let server: FastifyInstance;

  const ownerA = 'owner-a-124';
  const writerA = 'writer-a-124';
  const readerA = 'reader-a-124';
  const guardianA = 'guardian-a-124';
  const guardianA2 = 'guardian-a2-124';
  const requesterA = 'requester-a-124';
  const mixedA = 'mixed-a-124'; // Project WRITER + Explicit GUARDIAN
  const ownerB = 'owner-b-124'; // Cross-project / cross-resource owner
  const custodyOwner = 'custody-owner-124';
  const staleOwnerMirror = 'stale-owner-mirror-124';

  const tokenOwnerA = 'paw_owner_a_124_token';
  const tokenWriterA = 'paw_writer_a_124_token';
  const tokenReaderA = 'paw_reader_a_124_token';
  const tokenGuardianA = 'paw_guardian_a_124_token';
  const tokenRequesterA = 'paw_requester_a_124_token';
  const tokenMixedA = 'paw_mixed_a_124_token';
  const tokenOwnerB = 'paw_owner_b_124_token';
  const tokenCustodyOwner = 'paw_custody_owner_124_token';
  const tokenWrongAudience = 'paw_wrong_audience_124_token';
  const tokenExpired = 'paw_expired_124_token';
  const tokenRevoked = 'paw_revoked_124_token';

  let projectAId: string;
  let envAId: string;
  let resourceAId: string;
  let resourceAApiKey: string;
  let projectBId: string;
  let envBId: string;
  let resourceBId: string;

  const ALL_SCOPES = [
    'project.create',
    'project.view',
    'project.members.view',
    'project.members.manage',
    'environment.create',
    'environment.view',
    'secret.metadata.read',
    'secret.value.read',
    'secret.write',
    'secret.delete',
    'totp.metadata.read',
    'totp.code.read',
    'totp.recovery.read',
    'totp.link.manage',
    'totp.account.manage',
    'resource.view',
    'resource.api-key.list',
    'resource.api-key.mint',
    'resource.api-key.rotate',
    'resource.api-key.revoke',
    'callback.destination.manage',
    'callback.destination.view',
    'request.create',
    'request.view-own',
    'request.cancel-own',
    'request.queue.view',
    'request.decide',
    'grant.consume',
  ];

  async function seedPawthyToken(
    plaintext: string,
    subjectId: string,
    scopes: string[],
    options?: { audience?: string; expiresAt?: Date; revokedAt?: Date | null }
  ) {
    const digest = computeKeyedDigestRecord(plaintext, 'PAWTHY_TOKEN');
    return repositories.credentials.create({
      type: 'PAWTHY_TOKEN',
      subjectId,
      name: `Conformance token for ${subjectId}`,
      digest: digest.digest,
      digestKeyId: digest.keyId,
      prefix: plaintext.slice(0, 12),
      scopes,
      audience: options?.audience ?? 'cli',
      targetType: 'ACCOUNT',
      targetId: subjectId,
      expiresAt: options?.expiresAt ?? new Date(Date.now() + 3_600_000),
      revokedAt: options?.revokedAt ?? null,
      revokedReason: options?.revokedAt ? 'conformance-revoked' : null,
    });
  }

  before(async () => {
    const db = createMigratedSqliteDatabase();
    tempDir = db.tempDir;
    dbPath = db.dbPath;
    prisma = new PrismaClient({ datasources: { db: { url: db.dbUrl } } });
    await prisma.$connect();

    repositories = createPrismaBackedRepositories(prisma);
    services = createServices({
      repositories,
      rateLimiter: new RateLimiter(60_000, 10_000),
    });

    // Seed tokens for every matrix principal
    await seedPawthyToken(tokenOwnerA, ownerA, ALL_SCOPES);
    await seedPawthyToken(tokenWriterA, writerA, ALL_SCOPES);
    await seedPawthyToken(tokenReaderA, readerA, ALL_SCOPES);
    await seedPawthyToken(tokenGuardianA, guardianA, ALL_SCOPES);
    await seedPawthyToken(tokenRequesterA, requesterA, ALL_SCOPES);
    await seedPawthyToken(tokenMixedA, mixedA, ALL_SCOPES);
    await seedPawthyToken(tokenOwnerB, ownerB, ALL_SCOPES);
    await seedPawthyToken(tokenCustodyOwner, custodyOwner, ALL_SCOPES);
    await seedPawthyToken(tokenWrongAudience, ownerA, ALL_SCOPES, { audience: 'web' });
    await seedPawthyToken(tokenExpired, ownerA, ALL_SCOPES, {
      expiresAt: new Date(Date.now() - 60_000),
    });
    await seedPawthyToken(tokenRevoked, ownerA, ALL_SCOPES, {
      revokedAt: new Date(Date.now() - 10_000),
    });

    // Seed Project A + Environment A + Resource A via real DomainPorts
    const projectA = await services.ports.createProject(createDiscordPrincipal(ownerA), {
      name: 'Conformance Project A',
      description: 'Primary project',
    });
    projectAId = projectA.id;
    const envA = await services.ports.createEnvironment(createDiscordPrincipal(ownerA), {
      projectId: projectAId,
      name: 'Production',
      slug: 'prod',
    });
    envAId = envA.id;
    assert.ok(envA.resourceId);
    resourceAId = envA.resourceId;

    const mintedA = await services.resource.mintApiKey(
      resourceAId,
      createDiscordPrincipal(ownerA),
      'Resource A Conformance Key'
    );
    resourceAApiKey = mintedA.plaintext;

    // Seed Project A memberships & Resource A guardians + stale legacy OWNER mirror
    await services.ports.addProjectMember(createDiscordPrincipal(ownerA), {
      projectId: projectAId,
      memberUserId: writerA,
      role: 'WRITER',
    });
    await services.ports.addProjectMember(createDiscordPrincipal(ownerA), {
      projectId: projectAId,
      memberUserId: readerA,
      role: 'READER',
    });
    await services.ports.addProjectMember(createDiscordPrincipal(ownerA), {
      projectId: projectAId,
      memberUserId: mixedA,
      role: 'WRITER',
    });

    await repositories.guardians.add({
      resourceId: resourceAId,
      discordUserId: guardianA,
      role: 'GUARDIAN',
    });
    await repositories.guardians.add({
      resourceId: resourceAId,
      discordUserId: guardianA2,
      role: 'GUARDIAN',
    });
    await repositories.guardians.add({
      resourceId: resourceAId,
      discordUserId: mixedA,
      role: 'GUARDIAN',
    });
    // Stale legacy OWNER mirror on project-linked Resource A (must never grant authority)
    await repositories.guardians.add({
      resourceId: resourceAId,
      discordUserId: staleOwnerMirror,
      role: 'OWNER',
    });

    // Seed initial secrets on Resource A
    await services.ports.setSecrets(createDiscordPrincipal(ownerA), {
      projectId: projectAId,
      envId: envAId,
      secrets: {
        SECRET_ALPHA: 'alpha-plaintext-value',
        SECRET_BETA: 'beta-plaintext-value',
      },
    });

    // Seed Project B + Environment B + Resource B (cross-project isolation)
    const projectB = await services.ports.createProject(createDiscordPrincipal(ownerB), {
      name: 'Conformance Project B',
      description: 'Isolated peer project',
    });
    projectBId = projectB.id;
    const envB = await services.ports.createEnvironment(createDiscordPrincipal(ownerB), {
      projectId: projectBId,
      name: 'Staging',
      slug: 'staging',
    });
    envBId = envB.id;
    assert.ok(envB.resourceId);
    resourceBId = envB.resourceId;
    await services.ports.setSecrets(createDiscordPrincipal(ownerB), {
      projectId: projectBId,
      envId: envBId,
      secrets: { PEER_SECRET: 'peer-only-value' },
    });

    server = createHttpServer({
      services,
      discordClient: mockDiscordClient,
    });
    await server.ready();
  });

  after(async () => {
    await server.close();
    await prisma.$disconnect();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Repository-Wide Static Legacy-Path Guard
  // =========================================================================
  describe('1. Static Legacy-Path Removal & Adapter Hygiene Guard', () => {
    it('proves removed legacy auth helpers and shared-TOTP ACLs do not exist in production code', () => {
      const botSrcDir = path.join(REPO_ROOT, 'apps', 'purrmission-bot', 'src');
      const prodFiles = listTsSourceFiles(botSrcDir);
      assert.ok(prodFiles.length >= 20, 'Expected to scan all bot production source files');

      const globallyForbidden = [
        /\bcheckAccessPolicy\b/,
        /\brequiresApproval\b/,
        /\bisEffectiveGuardian\b/,
        /\bisEffectiveOwner\b/,
        /\bgetGuardedResourcesForUser\b/,
        /\bisShared\b/,
        /\bfindShared\b/,
      ];

      const violations: Array<{ file: string; pattern: string }> = [];
      for (const file of prodFiles) {
        const content = fs.readFileSync(file, 'utf8');
        for (const pattern of globallyForbidden) {
          if (pattern.test(content)) {
            violations.push({ file: path.relative(REPO_ROOT, file), pattern: pattern.toString() });
          }
        }
      }
      assert.deepEqual(violations, []);
    });

    it('proves Discord and HTTP adapters never invoke getEffectiveGuardians or decrypting field-list helpers', () => {
      const adapterDirs = [
        path.join(REPO_ROOT, 'apps', 'purrmission-bot', 'src', 'discord'),
        path.join(REPO_ROOT, 'apps', 'purrmission-bot', 'src', 'http'),
      ];
      const forbiddenInAdapters = [
        /\bgetEffectiveGuardians\b/,
        /resourceFields\.findByResourceId\b/,
        /resourceFields\.findByResourceAndName\b/,
      ];

      const violations: Array<{ file: string; pattern: string }> = [];
      for (const dir of adapterDirs) {
        for (const file of listTsSourceFiles(dir)) {
          const content = fs.readFileSync(file, 'utf8');
          for (const pattern of forbiddenInAdapters) {
            if (pattern.test(content)) {
              violations.push({
                file: path.relative(REPO_ROOT, file),
                pattern: pattern.toString(),
              });
            }
          }
        }
      }
      assert.deepEqual(violations, []);
    });

    it('proves Pawthy pull uses authenticated POST /secrets/reveal with body grantId and never GET reveal', () => {
      const pullSource = fs.readFileSync(
        path.join(REPO_ROOT, 'apps', 'pawthy', 'src', 'commands', 'pull.ts'),
        'utf8'
      );
      const apiSource = fs.readFileSync(
        path.join(REPO_ROOT, 'apps', 'pawthy', 'src', 'api.ts'),
        'utf8'
      );
      assert.match(pullSource, /buildApiUrl\([\s\S]*?'secrets',\s*'reveal'/);
      assert.match(pullSource, /apiClient\.post[\s\S]*?revealUrl/);
      assert.doesNotMatch(
        pullSource,
        /(?:axios|apiClient)\.get(?:<[^>]*>)?\([^)]*(?:secrets|revealUrl)/
      );
      assert.doesNotMatch(pullSource, /\bfetch\s*\(/);
      assert.doesNotMatch(pullSource, /[?&]grantId=/);
      assert.match(apiSource, /pawthyRequestHeaders/);
    });
  });

  // =========================================================================
  // 2. Cross-Surface Role / Entity / Action Conformance Matrix
  // =========================================================================
  describe('2. Cross-Surface Role/Entity/Action Matrix (HTTP + Discord + DomainPorts)', () => {
    it('enforces authentication boundaries (unauthenticated, wrong-audience, expired, revoked -> 401)', async () => {
      const badHeaders: Array<[string, Record<string, string>]> = [
        ['unauthenticated', {}],
        ['wrong-audience', { Authorization: `Bearer ${tokenWrongAudience}` }],
        ['expired', { Authorization: `Bearer ${tokenExpired}` }],
        ['revoked', { Authorization: `Bearer ${tokenRevoked}` }],
      ];

      for (const [index, [label, headers]] of badHeaders.entries()) {
        // Use isolated TEST-NET-2 client IPs so intentional auth-failure checks do not trip global 127.0.0.1 throttling
        const remoteAddress = `198.51.100.${200 + index}`;
        const projRes = await server.inject({
          method: 'GET',
          url: '/api/projects',
          headers,
          remoteAddress,
        });
        assert.equal(projRes.statusCode, 401, `${label} must get 401 on GET /api/projects`);

        const revealRes = await server.inject({
          method: 'POST',
          url: `/api/projects/${projectAId}/environments/${envAId}/secrets/reveal`,
          headers,
          remoteAddress,
          payload: { keys: ['SECRET_ALPHA'] },
        });
        assert.equal(revealRes.statusCode, 401, `${label} must get 401 on secret reveal`);

        const reqRes = await server.inject({
          method: 'GET',
          url: `/api/requests/${crypto.randomUUID()}`,
          headers,
          remoteAddress,
        });
        assert.equal(reqRes.statusCode, 401, `${label} must get 401 on GET /api/requests/:id`);
      }
    });

    it('enforces project, environment, secret metadata, secret write, and secret reveal matrix over HTTP', async () => {
      const matrix: Array<{
        role: string;
        token: string;
        projectView: number;
        envCreate: number;
        secretMeta: number;
        secretWrite: number;
        secretReveal: number;
      }> = [
        {
          role: 'Owner',
          token: tokenOwnerA,
          projectView: 200,
          envCreate: 201,
          secretMeta: 200,
          secretWrite: 200,
          secretReveal: 200,
        },
        {
          role: 'Writer',
          token: tokenWriterA,
          projectView: 200,
          envCreate: 403,
          secretMeta: 200,
          secretWrite: 200,
          secretReveal: 200,
        },
        {
          role: 'Reader',
          token: tokenReaderA,
          projectView: 200,
          envCreate: 403,
          secretMeta: 200,
          secretWrite: 403,
          secretReveal: 200,
        },
        {
          role: 'Mixed (Writer+Guardian)',
          token: tokenMixedA,
          projectView: 200,
          envCreate: 403,
          secretMeta: 200,
          secretWrite: 200,
          secretReveal: 200,
        },
        {
          role: 'Guardian-only',
          token: tokenGuardianA,
          projectView: 404,
          envCreate: 404,
          secretMeta: 403,
          secretWrite: 404,
          secretReveal: 403,
        },
        {
          role: 'Requester',
          token: tokenRequesterA,
          projectView: 404,
          envCreate: 404,
          secretMeta: 404,
          secretWrite: 404,
          secretReveal: 404,
        },
        {
          role: 'Cross-project Owner B',
          token: tokenOwnerB,
          projectView: 404,
          envCreate: 404,
          secretMeta: 404,
          secretWrite: 404,
          secretReveal: 404,
        },
      ];

      for (const row of matrix) {
        const headers = { Authorization: `Bearer ${row.token}` };

        const pv = await server.inject({
          method: 'GET',
          url: `/api/projects/${projectAId}`,
          headers,
        });
        assert.equal(pv.statusCode, row.projectView, `${row.role}: GET /api/projects/:id`);

        const ec = await server.inject({
          method: 'POST',
          url: `/api/projects/${projectAId}/environments`,
          headers,
          payload: {
            name: `Env ${row.role}`,
            slug: `env-${row.role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          },
        });
        assert.equal(ec.statusCode, row.envCreate, `${row.role}: POST /environments`);

        const sm = await server.inject({
          method: 'GET',
          url: `/api/resources/${resourceAId}/fields`,
          headers,
        });
        assert.equal(sm.statusCode, row.secretMeta, `${row.role}: GET /fields metadata`);
        if (row.secretMeta === 200) {
          assert.deepEqual(sm.json(), ['SECRET_ALPHA', 'SECRET_BETA']);
        }

        const sw = await server.inject({
          method: 'PUT',
          url: `/api/projects/${projectAId}/environments/${envAId}/secrets`,
          headers,
          payload: { secrets: { SECRET_ALPHA: 'alpha-plaintext-value' } },
        });
        assert.equal(sw.statusCode, row.secretWrite, `${row.role}: PUT /secrets`);

        const sr = await server.inject({
          method: 'POST',
          url: `/api/projects/${projectAId}/environments/${envAId}/secrets/reveal`,
          headers,
          payload: { keys: ['SECRET_ALPHA'] },
        });
        assert.equal(sr.statusCode, row.secretReveal, `${row.role}: POST /secrets/reveal`);
        if (row.secretReveal === 200) {
          assert.equal(sr.headers['cache-control'], 'no-store');
          assert.deepEqual(sr.json(), { secrets: { SECRET_ALPHA: 'alpha-plaintext-value' } });
        }
      }

      // Cross-resource check: Owner A cannot enumerate Project B's secrets or Resource B's fields (404)
      const crossReveal = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectBId}/environments/${envBId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
        payload: { keys: ['PEER_SECRET'] },
      });
      assert.equal(crossReveal.statusCode, 404);

      const crossFieldMeta = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceBId}/fields`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      });
      assert.equal(crossFieldMeta.statusCode, 404);

      const crossFieldReveal = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceBId}/fields/reveal`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
        payload: { name: 'PEER_SECRET' },
      });
      assert.equal(crossFieldReveal.statusCode, 404);

      // Direct domain createField/deleteField enforce capability and record WRITER authority
      await assert.rejects(
        services.resource.createField(
          resourceAId,
          'READER_FORBIDDEN',
          'nope',
          createDiscordPrincipal(readerA)
        ),
        /No role|Only Owner or Writer/i
      );
      await assert.rejects(
        services.resource.deleteField(resourceAId, 'SECRET_ALPHA', createDiscordPrincipal(readerA)),
        /No role|Only Owner or Writer/i
      );
      await services.resource.createField(
        resourceAId,
        'WRITER_TEMP',
        'temp-val',
        createDiscordPrincipal(writerA)
      );
      await services.resource.deleteField(
        resourceAId,
        'WRITER_TEMP',
        createDiscordPrincipal(writerA)
      );
      const fieldAudit = await repositories.audit.findByScope({
        type: 'RESOURCE',
        id: resourceAId,
      });
      assert.ok(
        fieldAudit.some(
          (e) =>
            e.eventType === 'SECRET_CREATE' &&
            e.targetId === `${resourceAId}:WRITER_TEMP` &&
            e.reasonCode === 'WRITER'
        )
      );
      assert.ok(
        fieldAudit.some(
          (e) =>
            e.eventType === 'SECRET_DELETE' &&
            e.targetId === `${resourceAId}:WRITER_TEMP` &&
            e.reasonCode === 'WRITER'
        )
      );

      // GET /secrets returns metadata-only DTOs (zero plaintext values, private, no-store),
      // while legacy single-field GET reveal fails closed with 405 + no-store
      const metadataBundle = await server.inject({
        method: 'GET',
        url: `/api/projects/${projectAId}/environments/${envAId}/secrets`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      });
      assert.equal(metadataBundle.statusCode, 200);
      assert.equal(metadataBundle.headers['cache-control'], 'private, no-store');
      const metadataPayload = metadataBundle.json();
      assert.ok(Array.isArray(metadataPayload.items));
      for (const item of metadataPayload.items) {
        assert.equal('value' in item, false);
        assert.equal(item.kind, 'SECRET');
      }

      const legacyField = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceAId}/fields/SECRET_ALPHA`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      });
      assert.equal(legacyField.statusCode, 405);
      assert.equal(legacyField.headers['cache-control'], 'no-store');
    });

    it('enforces equivalent Discord slash command, autocomplete, and button semantics without metadata decryption', async () => {
      const commandContext: CommandContext = { repositories, services };

      // Wrap findByResourceId to PROVE Discord metadata list & autocomplete never decrypt
      const originalFindByResourceId = repositories.resourceFields.findByResourceId.bind(
        repositories.resourceFields
      );
      repositories.resourceFields.findByResourceId = async () => {
        throw new Error('Metadata path must never invoke decrypting findByResourceId');
      };

      try {
        // 1. /resource fields list: Reader allowed, Guardian denied, zero decryption
        const runFieldsList = async (userId: string): Promise<string> => {
          let replyText = '';
          const interaction = {
            id: `disc-list-${userId}`,
            user: { id: userId },
            options: {
              getSubcommandGroup: () => 'fields',
              getSubcommand: () => 'list',
              getString: (name: string) => (name === 'resource-id' ? resourceAId : null),
            },
            reply: async (payload: unknown) => {
              replyText = extractDiscordText(payload);
            },
          } as unknown as ChatInputCommandInteraction;
          await handleResourceCommand(interaction, commandContext);
          return replyText;
        };

        const readerList = await runFieldsList(readerA);
        assert.match(readerList, /SECRET_ALPHA/);
        assert.doesNotMatch(readerList, /alpha-plaintext-value/);

        const guardianList = await runFieldsList(guardianA);
        assert.match(guardianList, /do not have permission/i);

        // 2. Field autocomplete: Reader allowed, Guardian/Outsider receive []
        const runFieldAutocomplete = async (userId: string) => {
          let choices: Array<{ name: string; value: string }> = [];
          const interaction = {
            id: `disc-auto-${userId}`,
            user: { id: userId },
            options: {
              getSubcommandGroup: () => 'fields',
              getSubcommand: () => 'get',
              getFocused: () => ({ name: 'name', value: 'SECRET_' }),
              getString: (name: string) => (name === 'resource-id' ? resourceAId : null),
            },
            respond: async (items: Array<{ name: string; value: string }>) => {
              choices = items;
            },
          } as unknown as AutocompleteInteraction;
          await handleResourceAutocomplete(interaction, commandContext);
          return choices;
        };

        assert.equal((await runFieldAutocomplete(readerA)).length, 2);
        assert.deepEqual(await runFieldAutocomplete(guardianA), []);
        assert.deepEqual(await runFieldAutocomplete(ownerB), []);
        assert.deepEqual(await runFieldAutocomplete(staleOwnerMirror), []);

        // 3. /resource list, resource-id autocomplete, and DM status hide stale legacy OWNER mirror on linked Resource A
        let staleListReply = '';
        await handleResourceCommand(
          {
            id: 'disc-res-list-stale',
            user: { id: staleOwnerMirror },
            options: { getSubcommandGroup: () => null, getSubcommand: () => 'list' },
            reply: async (payload: unknown) => {
              staleListReply = extractDiscordText(payload);
            },
          } as unknown as ChatInputCommandInteraction,
          commandContext
        );
        assert.match(staleListReply, /do not own or guard any resources/i);

        let staleResAuto: Array<{ name: string; value: string }> = [];
        await handleResourceAutocomplete(
          {
            id: 'disc-res-auto-stale',
            user: { id: staleOwnerMirror },
            options: {
              getSubcommandGroup: () => 'fields',
              getSubcommand: () => 'list',
              getFocused: () => ({ name: 'resource-id', value: '' }),
              getString: () => null,
            },
            respond: async (items: Array<{ name: string; value: string }>) => {
              staleResAuto = items;
            },
          } as unknown as AutocompleteInteraction,
          commandContext
        );
        assert.deepEqual(staleResAuto, []);

        let guardianResAuto: Array<{ name: string; value: string }> = [];
        await handleResourceAutocomplete(
          {
            id: 'disc-res-auto-guardian',
            user: { id: guardianA },
            options: {
              getSubcommandGroup: () => 'fields',
              getSubcommand: () => 'list',
              getFocused: () => ({ name: 'resource-id', value: '' }),
              getString: () => null,
            },
            respond: async (items: Array<{ name: string; value: string }>) => {
              guardianResAuto = items;
            },
          } as unknown as AutocompleteInteraction,
          commandContext
        );
        assert.ok(guardianResAuto.some((choice) => choice.value === resourceAId));

        // DM `status` handler filters stale OWNER mirror via canonical `request.queue.view`
        const dmClient = createDiscordClient({ services, repositories });
        try {
          const emitDmStatus = async (userId: string): Promise<string> => {
            let replyContent = '';
            const fakeMsg = {
              id: `dm-status-${userId}`,
              partial: false,
              guildId: null,
              content: 'status',
              author: { id: userId, bot: false },
              reply: async (payload: unknown) => {
                replyContent = extractDiscordText(payload);
              },
            } as unknown as Message;
            const listeners = dmClient.listeners(Events.MessageCreate) as Array<
              (msg: Message) => Promise<void>
            >;
            for (const listener of listeners) {
              await listener(fakeMsg);
            }
            return replyContent;
          };

          const pendingForDm = await services.ports.createApprovalRequest(
            createDiscordPrincipal(requesterA),
            resourceAId,
            'secret.value.read',
            'SECRET_BETA',
            { reason: 'DM status visibility check' }
          );
          assert.ok(pendingForDm.request);

          const staleDmStatus = await emitDmStatus(staleOwnerMirror);
          assert.match(staleDmStatus, /not registered as a guardian/i);
          assert.doesNotMatch(staleDmStatus, new RegExp(resourceAId));
          assert.doesNotMatch(staleDmStatus, new RegExp(pendingForDm.request.id));

          const guardianDmStatus = await emitDmStatus(guardianA);
          assert.match(guardianDmStatus, new RegExp(resourceAId));
          assert.match(guardianDmStatus, new RegExp(pendingForDm.request.id));

          await services.ports.cancelApprovalRequest(
            createDiscordPrincipal(requesterA),
            pendingForDm.request.id
          );
        } finally {
          dmClient.destroy();
        }
      } finally {
        repositories.resourceFields.findByResourceId = originalFindByResourceId;
      }

      // 4. /resource fields get: Writer gets DM + real WRITER audit; Guardian creates outbox request without DM
      const dms: string[] = [];
      let writerReply = '';
      await correlationStorage.run({ correlationId: 'disc-get-writer', surface: 'DISCORD' }, () =>
        handleResourceCommand(
          {
            id: 'disc-get-writer',
            user: {
              id: writerA,
              createDM: async () => ({
                send: async (msg: unknown) => {
                  dms.push(extractDiscordText(msg));
                },
              }),
            },
            options: {
              getSubcommandGroup: () => 'fields',
              getSubcommand: () => 'get',
              getString: (name: string) =>
                name === 'resource-id' ? resourceAId : name === 'name' ? 'SECRET_ALPHA' : null,
            },
            reply: async (payload: unknown) => {
              writerReply = extractDiscordText(payload);
            },
          } as unknown as ChatInputCommandInteraction,
          commandContext
        )
      );
      assert.match(writerReply, /Sent to your DMs/i);
      assert.equal(dms.length, 1);
      assert.match(dms[0], /alpha-plaintext-value/);

      const auditEvents = await repositories.audit.findByScope({
        type: 'RESOURCE',
        id: resourceAId,
      });
      const writerRevealAudit = auditEvents.find(
        (e) => e.eventType === 'SECRET_REVEAL' && e.actorId === writerA && e.surface === 'DISCORD'
      );
      assert.ok(writerRevealAudit, 'Discord reveal must record SECRET_REVEAL with surface DISCORD');
      assert.equal(writerRevealAudit.reasonCode, 'WRITER');

      // 5. /guardian list & /project member add enforce Owner-only parity on Discord
      let guardianListDenied = '';
      await handleGuardianCommand(
        {
          id: 'disc-g-list-writer',
          user: { id: writerA },
          options: {
            getSubcommand: () => 'list',
            getString: () => resourceAId,
          },
          reply: async (payload: unknown) => {
            guardianListDenied = extractDiscordText(payload);
          },
        } as unknown as ChatInputCommandInteraction,
        commandContext
      );
      assert.match(guardianListDenied, /Only the resource owner/i);

      let memberAddDenied = '';
      await handleProjectCommand(
        {
          id: 'disc-proj-add-writer',
          user: { id: writerA },
          options: {
            getSubcommandGroup: () => 'member',
            getSubcommand: () => 'add',
            getString: (name: string) => (name === 'project_id' ? projectAId : 'READER'),
            getUser: () => ({ id: 'new-user-124' }),
          },
          deferReply: async () => {},
          editReply: async (payload: unknown) => {
            memberAddDenied = extractDiscordText(payload);
          },
        } as unknown as ChatInputCommandInteraction,
        commandContext
      );
      assert.match(memberAddDenied, /must be the project owner/i);

      // 6. Cross-surface request isolation: Writer/Reader/OwnerB CANNOT view Requester's request
      const reqCreated = await services.ports.createApprovalRequest(
        createDiscordPrincipal(requesterA),
        resourceAId,
        'secret.value.read',
        'SECRET_ALPHA',
        { reason: 'Cross-surface parity test', authFamily: 'PAWTHY_CLI', audience: 'cli' }
      );
      assert.equal(reqCreated.success, true);
      assert.ok(reqCreated.request);
      const reqId = reqCreated.request.id;

      // Writer & Reader & OwnerB get non-enumerating 404 over HTTP and ForbiddenError over DomainPorts
      for (const [label, token, subject] of [
        ['Writer', tokenWriterA, writerA],
        ['Reader', tokenReaderA, readerA],
        ['Owner B', tokenOwnerB, ownerB],
      ] as const) {
        const httpRes = await server.inject({
          method: 'GET',
          url: `/api/requests/${reqId}`,
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(httpRes.statusCode, 404, `${label} must receive non-enumerating 404`);
        await assert.rejects(
          services.ports.getApprovalRequest(createDiscordPrincipal(subject), reqId),
          (err: unknown) => err instanceof ForbiddenError
        );
      }

      // Writer-only cannot decide via Discord /access approve; Mixed-role (Writer+Guardian) CAN via button
      let writerApproveReply = '';
      await handleAccessCommand(
        {
          id: 'disc-approve-writer',
          user: { id: writerA },
          options: {
            getSubcommand: () => 'approve',
            getString: () => reqId,
          },
          reply: async (payload: unknown) => {
            writerApproveReply = extractDiscordText(payload);
          },
          client: mockDiscordClient,
        } as unknown as ChatInputCommandInteraction,
        commandContext
      );
      assert.match(writerApproveReply, /Failed to approve/i);

      let buttonEdited = false;
      await handleApprovalButton(
        {
          id: 'disc-button-mixed',
          customId: `purrmission:approve:${reqId}`,
          user: { id: mixedA },
          message: { embeds: [{ data: { title: 'Access Request' } }] },
          deferUpdate: async () => {},
          editReply: async () => {
            buttonEdited = true;
          },
          followUp: async () => {},
        } as unknown as ButtonInteraction,
        services,
        repositories,
        mockDiscordClient
      );
      assert.equal(buttonEdited, true, 'Mixed-role explicit Guardian must approve via button');
    });
  });

  // =========================================================================
  // 3. Real-SQLite Concurrency, Approval V2, Grants, and TOTP Custody
  // =========================================================================
  describe('3. Production-SQLite Concurrency, Grants, Version Invalidation & TOTP Custody', () => {
    it('enforces self-approval denial, idempotency replay/conflict, cancellation, expiry, and concurrent decision races in SQLite', async () => {
      const requesterPrincipal = createDiscordPrincipal(requesterA);
      const ownerPrincipal = createDiscordPrincipal(ownerA);
      const guardianPrincipal = createDiscordPrincipal(guardianA);

      // Idempotency replay vs conflict
      const idemKey = `idem-sqlite-${crypto.randomUUID()}`;
      const first = await services.approval.createApprovalRequest({
        resourceId: resourceAId,
        principal: requesterPrincipal,
        requesterId: requesterA,
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        action: 'secret.value.read',
        targetKey: 'SECRET_ALPHA',
        reason: 'Same reason',
        idempotencyKey: idemKey,
      });
      assert.equal(first.success, true);
      assert.ok(first.request);

      const replay = await services.approval.createApprovalRequest({
        resourceId: resourceAId,
        principal: requesterPrincipal,
        requesterId: requesterA,
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        action: 'secret.value.read',
        targetKey: 'SECRET_ALPHA',
        reason: 'Same reason',
        idempotencyKey: idemKey,
      });
      assert.equal(replay.request?.id, first.request.id);

      await assert.rejects(
        services.approval.createApprovalRequest({
          resourceId: resourceAId,
          principal: requesterPrincipal,
          requesterId: requesterA,
          requesterType: 'DISCORD_USER',
          authKind: 'DISCORD',
          action: 'secret.value.read',
          targetKey: 'SECRET_ALPHA',
          reason: 'Mutated reason',
          idempotencyKey: idemKey,
        }),
        (err: unknown) => err instanceof ConflictError
      );

      // Cancellation by non-requester fails; cancellation by requester succeeds & blocks approval
      const badCancel = await services.approval.cancelApprovalRequest(
        first.request.id,
        guardianPrincipal
      );
      assert.equal(badCancel.success, false);
      const okCancel = await services.approval.cancelApprovalRequest(
        first.request.id,
        requesterPrincipal
      );
      assert.equal(okCancel.success, true);
      const decideCancelled = await services.approval.recordDecision(
        first.request.id,
        'APPROVE',
        guardianPrincipal
      );
      assert.equal(decideCancelled.success, false);

      // Self-approval denied for Guardian and Owner
      const selfReq = await services.approval.createApprovalRequest({
        resourceId: resourceAId,
        principal: guardianPrincipal,
        requesterId: guardianA,
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        action: 'secret.value.read',
        targetKey: 'SECRET_BETA',
      });
      assert.ok(selfReq.request);
      const selfRes = await services.approval.recordDecision(
        selfReq.request.id,
        'APPROVE',
        guardianPrincipal
      );
      assert.equal(selfRes.success, false);
      assert.match(selfRes.error ?? '', /cannot approve their own/i);

      // Concurrent approve/deny race across Owner + Guardian 2 on SQLite -> exactly 1 winner
      const raceResults = await Promise.all([
        services.approval.recordDecision(selfReq.request.id, 'APPROVE', ownerPrincipal),
        services.approval.recordDecision(
          selfReq.request.id,
          'DENY',
          createDiscordPrincipal(guardianA2)
        ),
        services.approval.recordDecision(
          selfReq.request.id,
          'APPROVE',
          createDiscordPrincipal(mixedA)
        ),
      ]);
      const winners = raceResults.filter((r) => r.success);
      assert.equal(winners.length, 1, 'Exactly one concurrent SQLite decision racer must win');

      // Expired request fails closed and transitions to EXPIRED
      const expiredReq = await repositories.approvalRequests.create({
        id: crypto.randomUUID(),
        resourceId: resourceAId,
        projectId: projectAId,
        environmentId: envAId,
        status: 'PENDING',
        requesterId: requesterA,
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'SECRET',
        targetKey: 'SECRET_ALPHA',
        targetVersion: 'v1',
        policyVersion: 'v1',
        constraints: null,
        deliveryState: 'PENDING',
        expiresAt: new Date(Date.now() - 10_000),
      });
      const expDecision = await services.approval.recordDecision(
        expiredReq.id,
        'APPROVE',
        ownerPrincipal
      );
      assert.equal(expDecision.success, false);
      assert.equal(
        (await repositories.approvalRequests.findById(expiredReq.id))?.status,
        'EXPIRED'
      );
    });

    it('enforces one-time concurrent grant consumption and stale target/policy version invalidation in SQLite', async () => {
      const reqPrincipal = await services.auth.validateToken(tokenRequesterA, { audience: 'cli' });
      assert.ok(reqPrincipal);

      // Create & approve a grant bound to PAWTHY_CLI / cli for exact key SECRET_ALPHA
      const createRes = await services.ports.createApprovalRequest(
        reqPrincipal,
        resourceAId,
        'secret.value.read',
        null,
        {
          canonicalKeys: ['SECRET_ALPHA'],
          authFamily: 'PAWTHY_CLI',
          audience: 'cli',
          reason: 'One-time SQLite reveal',
        }
      );
      assert.equal(createRes.success, true);
      assert.ok(createRes.request);

      const decideRes = await services.approval.recordDecision(
        createRes.request.id,
        'APPROVE',
        createDiscordPrincipal(guardianA)
      );
      assert.equal(decideRes.success, true);
      assert.ok(decideRes.grant);
      const grantId = decideRes.grant.id;

      // 6-way concurrent HTTP POST /secrets/reveal race on the same grant -> exactly 1 succeeds!
      const raceResponses = await Promise.all(
        Array.from({ length: 6 }, () =>
          server.inject({
            method: 'POST',
            url: `/api/projects/${projectAId}/environments/${envAId}/secrets/reveal`,
            headers: { Authorization: `Bearer ${tokenRequesterA}` },
            payload: { keys: ['SECRET_ALPHA'], grantId },
          })
        )
      );
      const okResponses = raceResponses.filter((r) => r.statusCode === 200);
      assert.equal(okResponses.length, 1, 'Exactly one concurrent SQLite grant consumer must win');
      assert.deepEqual(okResponses[0].json(), {
        secrets: { SECRET_ALPHA: 'alpha-plaintext-value' },
      });
      assert.equal(okResponses[0].headers['cache-control'], 'no-store');

      // Replay fails closed (and approved request alone without grant fails closed)
      const replayRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectAId}/environments/${envAId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { keys: ['SECRET_ALPHA'], grantId },
      });
      assert.equal(replayRes.statusCode, 403);

      const noGrantRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectAId}/environments/${envAId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { keys: ['SECRET_ALPHA'] },
      });
      assert.equal(noGrantRes.statusCode, 404);

      // Stale target version invalidation: issue fresh grant, mutate secret, consume must fail!
      const req2 = await services.ports.createApprovalRequest(
        reqPrincipal,
        resourceAId,
        'secret.value.read',
        'SECRET_BETA',
        { authFamily: 'PAWTHY_CLI', audience: 'cli' }
      );
      assert.ok(req2.request);
      const dec2 = await services.approval.recordDecision(
        req2.request.id,
        'APPROVE',
        createDiscordPrincipal(guardianA)
      );
      assert.ok(dec2.grant);

      // Mutating SECRET_BETA rotates its targetVersion in SQLite
      await services.ports.setSecrets(createDiscordPrincipal(ownerA), {
        projectId: projectAId,
        envId: envAId,
        secrets: { SECRET_BETA: 'beta-rotated-value' },
      });

      const staleTargetRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/fields/reveal`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { name: 'SECRET_BETA', grantId: dec2.grant.id },
      });
      assert.equal(staleTargetRes.statusCode, 404);

      // Stale policy version invalidation: issue fresh grant, bump Project.policyVersion, consume must fail!
      const req3 = await services.ports.createApprovalRequest(
        reqPrincipal,
        resourceAId,
        'secret.value.read',
        'SECRET_BETA',
        { authFamily: 'PAWTHY_CLI', audience: 'cli' }
      );
      assert.ok(req3.request);
      const dec3 = await services.approval.recordDecision(
        req3.request.id,
        'APPROVE',
        createDiscordPrincipal(guardianA)
      );
      assert.ok(dec3.grant);

      await prisma.project.update({
        where: { id: projectAId },
        data: { policyVersion: `policy-rotated-${crypto.randomUUID()}` },
      });

      const stalePolicyRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/fields/reveal`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { name: 'SECRET_BETA', grantId: dec3.grant.id },
      });
      assert.equal(stalePolicyRes.statusCode, 404);
    });

    it('enforces two-stage TOTP custody consent, concurrent consent consumption, and recovery-owner isolation in SQLite', async () => {
      const custodyPrincipal = createDiscordPrincipal(custodyOwner);
      const totpAccount = await services.resource.createTOTPAccount(
        {
          ownerDiscordUserId: custodyOwner,
          accountName: 'SQLite Custody OTP',
          secret: 'JBSWY3DPEHPK3PXP',
          issuer: 'Purrmission',
          backupKey: 'RECOVERY-CUSTODY-ONLY-124',
        },
        custodyPrincipal
      );

      // 1. Recovery key allowed ONLY for personal custody owner; Resource Owner / Guardian denied
      const ownerRecRes = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpAccount.id}/recovery`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      });
      assert.equal(ownerRecRes.statusCode, 403);

      const custodyRecRes = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpAccount.id}/recovery`,
        headers: { Authorization: `Bearer ${tokenCustodyOwner}` },
      });
      assert.equal(custodyRecRes.statusCode, 200);
      assert.equal(custodyRecRes.headers['cache-control'], 'no-store');
      assert.equal(custodyRecRes.json().recoveryKey, 'RECOVERY-CUSTODY-ONLY-124');

      // 2. Link consent from custody owner -> consumed once when Resource Owner links
      const linkConsentRes = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpAccount.id}/link-consents`,
        headers: { Authorization: `Bearer ${tokenCustodyOwner}` },
        payload: {
          resourceId: resourceAId,
          initiatingResourceOwnerId: ownerA,
          delegationPolicy: {
            allowDelegation: true,
            allowedOperations: ['totp.code.read'],
            allowedAuthFamilies: ['PAWTHY_CLI'],
            allowedAudiences: ['cli'],
            maxGrantTtlSeconds: 300,
          },
        },
      });
      assert.equal(linkConsentRes.statusCode, 201);
      const linkConsent = linkConsentRes.json();

      const linkRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/2fa/link`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
        payload: { totpAccountId: totpAccount.id, consentId: linkConsent.id },
      });
      assert.equal(linkRes.statusCode, 200);

      // Replaying consumed link consent fails closed
      const linkReplay = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/2fa/link`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
        payload: { totpAccountId: totpAccount.id, consentId: linkConsent.id },
      });
      assert.equal(linkReplay.statusCode, 409);

      // 3. Delegated TOTP reveal: two requests racing on ONE delegation consent -> exactly 1 wins
      const reqPrincipal = await services.auth.validateToken(tokenRequesterA, { audience: 'cli' });
      assert.ok(reqPrincipal);

      const totpReq1 = await services.ports.createApprovalRequest(
        reqPrincipal,
        resourceAId,
        'totp.code.read',
        null,
        { authFamily: 'PAWTHY_CLI', audience: 'cli', idempotencyKey: 'totp-race-1' }
      );
      assert.ok(totpReq1.request);

      const totpReq2 = await repositories.approvalRequests.create({
        id: crypto.randomUUID(),
        resourceId: resourceAId,
        projectId: projectAId,
        environmentId: envAId,
        status: 'PENDING',
        requesterId: requesterA,
        requesterType: reqPrincipal.type,
        authKind: reqPrincipal.authKind,
        authFamily: 'PAWTHY_CLI',
        audience: 'cli',
        action: 'totp.code.read',
        targetType: 'TOTP_ACCOUNT',
        targetId: totpAccount.id,
        targetKey: null,
        targetVersion: totpReq1.request.targetVersion,
        policyVersion: totpReq1.request.policyVersion,
        constraints: null,
        deliveryState: 'PENDING',
        expiresAt: new Date(Date.now() + 300_000),
      });

      const delConsentRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/2fa/delegation-consents`,
        headers: { Authorization: `Bearer ${tokenCustodyOwner}` },
        payload: {
          requesterId: requesterA,
          operation: 'totp.code.read',
          authFamily: 'PAWTHY_CLI',
          audience: 'cli',
        },
      });
      assert.equal(delConsentRes.statusCode, 201);
      const delConsent = delConsentRes.json();

      const [decA, decB] = await Promise.all([
        services.approval.recordDecision(
          totpReq1.request.id,
          'APPROVE',
          createDiscordPrincipal(guardianA),
          delConsent.id
        ),
        services.approval.recordDecision(
          totpReq2.id,
          'APPROVE',
          createDiscordPrincipal(guardianA2),
          delConsent.id
        ),
      ]);
      const consentWinners = [decA, decB].filter((r) => r.success);
      assert.equal(
        consentWinners.length,
        1,
        'Single TOTP delegation consent must be consumed once'
      );
      assert.ok(consentWinners[0].grant);

      // Consume grant via POST /api/resources/:id/2fa/code -> works once, replay denied
      const codeRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/2fa/code`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { grantId: consentWinners[0].grant.id },
      });
      assert.equal(codeRes.statusCode, 200);
      assert.equal(codeRes.headers['cache-control'], 'no-store');
      assert.match(codeRes.json().code, /^\d{6}$/);

      const codeReplay = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/2fa/code`,
        headers: { Authorization: `Bearer ${tokenRequesterA}` },
        payload: { grantId: consentWinners[0].grant.id },
      });
      assert.equal(codeReplay.statusCode, 403);
    });
  });

  // =========================================================================
  // 4. Real-SQLite Credential HMAC Rotation & Legacy Rejection
  // =========================================================================
  describe('4. Production-SQLite Credential Rotation & Forced Legacy-Key Rejection', () => {
    it('rotates active/previous HMAC keys, rekeys on first use in SQLite, and rejects legacy plaintext keys', async () => {
      const prevKeysJson = process.env.CREDENTIAL_HMAC_KEYS_JSON;
      const prevActiveId = process.env.CREDENTIAL_HMAC_ACTIVE_KEY_ID;
      const prevLegacyKeys = process.env.CREDENTIAL_HMAC_KEYS;
      delete process.env.CREDENTIAL_HMAC_KEYS;

      try {
        // Mint under key-v1
        process.env.CREDENTIAL_HMAC_KEYS_JSON = JSON.stringify({
          'key-v1': '1'.repeat(32),
        });
        process.env.CREDENTIAL_HMAC_ACTIVE_KEY_ID = 'key-v1';

        const minted = await services.resource.mintApiKey(
          resourceAId,
          createDiscordPrincipal(ownerA),
          'Rotation Proof Key'
        );
        assert.equal(minted.credential.digestKeyId, 'key-v1');

        // Rotate active HMAC key to key-v2 while keeping key-v1 as previous verification key
        process.env.CREDENTIAL_HMAC_KEYS_JSON = JSON.stringify({
          'key-v2': '2'.repeat(32),
          'key-v1': '1'.repeat(32),
        });
        process.env.CREDENTIAL_HMAC_ACTIVE_KEY_ID = 'key-v2';

        // First use verifies under key-v1 and transparently rekeys row in SQLite to key-v2
        const verified = await services.resource.verifyApiKey(minted.plaintext);
        assert.ok(verified);
        assert.equal(verified.resource.id, resourceAId);
        const persisted = await repositories.credentials.findById(minted.credential.id);
        assert.equal(persisted?.digestKeyId, 'key-v2');
        assert.ok(persisted?.lastUsedAt);

        // Forced legacy plaintext key fails closed
        assert.equal(await services.resource.verifyApiKey('pur_legacy_unmigrated_plaintext'), null);

        // Revocation takes effect immediately
        await services.resource.revokeApiKey(
          resourceAId,
          minted.credential.id,
          createDiscordPrincipal(ownerA)
        );
        assert.equal(await services.resource.verifyApiKey(minted.plaintext), null);

        // Raw callbackUrl & channelId on POST /api/requests fail closed with 400
        const badReq = await server.inject({
          method: 'POST',
          url: '/api/requests',
          payload: {
            resourceId: resourceAId,
            apiKey: resourceAApiKey,
            callbackUrl: 'https://evil.example/hook',
          },
        });
        assert.equal(badReq.statusCode, 400);
      } finally {
        if (prevKeysJson === undefined) delete process.env.CREDENTIAL_HMAC_KEYS_JSON;
        else process.env.CREDENTIAL_HMAC_KEYS_JSON = prevKeysJson;
        if (prevActiveId === undefined) delete process.env.CREDENTIAL_HMAC_ACTIVE_KEY_ID;
        else process.env.CREDENTIAL_HMAC_ACTIVE_KEY_ID = prevActiveId;
        if (prevLegacyKeys === undefined) delete process.env.CREDENTIAL_HMAC_KEYS;
        else process.env.CREDENTIAL_HMAC_KEYS = prevLegacyKeys;
      }
    });
  });

  // =========================================================================
  // 5. Real-SQLite Atomicity, Rollback & Fail-Closed Audit
  // =========================================================================
  describe('5. Production-SQLite Transaction Rollback & Fail-Closed Audit', () => {
    it('rolls back bulk setSecrets atomically in SQLite on injected persistence failure', async () => {
      const originalCreate = repositories.resourceFields.create.bind(repositories.resourceFields);
      let callCount = 0;
      repositories.resourceFields.create = async (input, tx) => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error('Injected SQLite write failure on second secret');
        }
        return originalCreate(input, tx);
      };

      try {
        await assert.rejects(
          services.ports.setSecrets(createDiscordPrincipal(ownerA), {
            projectId: projectAId,
            envId: envAId,
            secrets: {
              ATOMIC_FIRST: 'must-rollback-1',
              ATOMIC_SECOND: 'must-rollback-2',
            },
          }),
          /Injected SQLite write failure/
        );
      } finally {
        repositories.resourceFields.create = originalCreate;
      }

      // Confirm ATOMIC_FIRST was rolled back in SQLite
      assert.equal(
        await repositories.resourceFields.findMetadataByResourceAndName(
          resourceAId,
          'ATOMIC_FIRST'
        ),
        null
      );
    });

    it('rolls back Resource + Guardian + Credential if Environment insert fails in SQLite', async () => {
      const beforeResourceCount = await prisma.resource.count();
      const beforeCredentialCount = await prisma.credential.count();
      const originalCreateEnv = repositories.projects.createEnvironment.bind(repositories.projects);
      repositories.projects.createEnvironment = async () => {
        throw new Error('Injected Environment insert failure');
      };

      try {
        await assert.rejects(
          services.ports.createEnvironment(createDiscordPrincipal(ownerA), {
            projectId: projectAId,
            name: 'Rollback Env',
            slug: 'rollback-env',
          }),
          /Injected Environment insert failure/
        );
      } finally {
        repositories.projects.createEnvironment = originalCreateEnv;
      }

      assert.equal(await prisma.resource.count(), beforeResourceCount);
      assert.equal(await prisma.credential.count(), beforeCredentialCount);
    });

    it('fails closed and never returns plaintext when audit persistence throws during reveal', async () => {
      const originalAuditCreate = repositories.audit.create.bind(repositories.audit);
      repositories.audit.create = async () => {
        throw new Error('Injected audit sink failure');
      };

      try {
        await assert.rejects(
          services.ports.revealSecrets(createDiscordPrincipal(ownerA), projectAId, envAId, {
            keys: ['SECRET_ALPHA'],
          }),
          /Injected audit sink failure/
        );

        await assert.rejects(
          services.resource.revealField(
            resourceAId,
            'SECRET_ALPHA',
            createDiscordPrincipal(ownerA)
          ),
          /Injected audit sink failure/
        );
      } finally {
        repositories.audit.create = originalAuditCreate;
      }
    });
  });

  // =========================================================================
  // 6. Real-SQLite Multi-Worker Outbox, Crash Recovery, Encrypted Secrets & SSRF
  // =========================================================================
  describe('6. Production-SQLite Outbox Delivery, Recovery, Encrypted Callback Secrets & SSRF', () => {
    it('claims outbox batches across concurrent workers without overlap, recovers expired leases, and preserves retry idempotency', async () => {
      const auditService = new AuditService({ repositories });

      // Clear outbox events created by earlier test suites so worker counts reflect this exact batch
      await prisma.outboxEvent.deleteMany({});

      // Enqueue 9 independent guardian notification events for eligible guardians into real SQLite
      const eventIds: string[] = [];
      for (let i = 0; i < 9; i += 1) {
        const workerGuardianId = `worker-guardian-${i}`;
        await repositories.guardians.add({
          resourceId: resourceAId,
          discordUserId: workerGuardianId,
          role: 'GUARDIAN',
        });
        const req = await repositories.approvalRequests.create({
          id: crypto.randomUUID(),
          resourceId: resourceAId,
          projectId: projectAId,
          environmentId: envAId,
          status: 'PENDING',
          requesterId: requesterA,
          requesterType: 'DISCORD_USER',
          authKind: 'DISCORD',
          authFamily: 'DISCORD',
          audience: 'purrmission-bot',
          action: 'secret.value.read',
          targetType: 'SECRET',
          targetKey: 'SECRET_ALPHA',
          targetVersion: 'v1',
          policyVersion: 'v1',
          constraints: null,
          deliveryState: 'PENDING',
          expiresAt: new Date(Date.now() + 60_000),
        });
        const ev = await repositories.outbox.create(
          buildOutboxEvent({
            eventType: 'REQUEST_CREATED_GUARDIAN_NOTIFICATION',
            resourceId: resourceAId,
            requestId: req.id,
            recipientId: workerGuardianId,
            payload: {
              requestId: req.id,
              resourceId: resourceAId,
              recipientId: workerGuardianId,
            },
          })
        );
        eventIds.push(ev.id);
      }

      const deliveredRecipients: string[] = [];
      const dmDiscord = {
        users: {
          fetch: async (userId: string) => ({
            createDM: async () => ({
              send: async () => {
                deliveredRecipients.push(userId);
                return { id: `dm-${userId}`, channelId: `ch-${userId}` };
              },
            }),
          }),
        },
      } as unknown as Client;

      const workers = [
        new OutboxWorker(repositories, auditService, dmDiscord, 3, 30_000, 6),
        new OutboxWorker(repositories, auditService, dmDiscord, 3, 30_000, 6),
        new OutboxWorker(repositories, auditService, dmDiscord, 3, 30_000, 6),
      ];

      // Drain all 9 events with concurrent worker rounds — zero duplicates across workers
      let totalProcessed = 0;
      for (let round = 0; round < 5 && totalProcessed < 9; round += 1) {
        const counts = await Promise.all(workers.map((w) => w.processEvents()));
        totalProcessed += counts.reduce((sum, n) => sum + n, 0);
      }
      assert.equal(totalProcessed, 9);
      assert.equal(deliveredRecipients.length, 9, 'Every event must be delivered exactly once');
      assert.equal(new Set(deliveredRecipients).size, 9);

      // Expired lease crash recovery + unavailable Discord retry preserves deliveryId
      await repositories.guardians.add({
        resourceId: resourceAId,
        discordUserId: 'crash-recovery-guardian',
        role: 'GUARDIAN',
      });
      const crashedReq = await repositories.approvalRequests.create({
        id: crypto.randomUUID(),
        resourceId: resourceAId,
        projectId: projectAId,
        environmentId: envAId,
        status: 'PENDING',
        requesterId: requesterA,
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'SECRET',
        targetKey: 'SECRET_ALPHA',
        targetVersion: 'v1',
        policyVersion: 'v1',
        constraints: null,
        deliveryState: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const expiredLeaseEvent = await repositories.outbox.create(
        buildOutboxEvent({
          eventType: 'REQUEST_CREATED_GUARDIAN_NOTIFICATION',
          resourceId: resourceAId,
          requestId: crashedReq.id,
          recipientId: 'crash-recovery-guardian',
          status: 'DELIVERY_IN_PROGRESS',
          claimedBy: 'dead-worker-1',
          claimedAt: new Date(Date.now() - 120_000),
          claimExpiresAt: new Date(Date.now() - 60_000),
          payload: {
            requestId: crashedReq.id,
            resourceId: resourceAId,
            recipientId: 'crash-recovery-guardian',
          },
        })
      );

      // First run with unavailable Discord fails delivery -> schedules retry, NOT PROCESSED
      const failingWorker = new OutboxWorker(repositories, auditService, undefined, 5, 30_000, 6);
      await failingWorker.processEvents();
      const afterFail = await repositories.outbox.findById(expiredLeaseEvent.id);
      assert.ok(afterFail);
      assert.equal(afterFail.status, 'PENDING');
      assert.equal(afterFail.attempts, 1);
      assert.equal(afterFail.deliveryId, expiredLeaseEvent.deliveryId);

      // Make immediately eligible and deliver successfully on retry
      await prisma.outboxEvent.update({
        where: { id: expiredLeaseEvent.id },
        data: { nextRetryAt: new Date(Date.now() - 1000) },
      });
      const recoveryWorker = new OutboxWorker(repositories, auditService, dmDiscord, 5, 30_000, 6);
      await recoveryWorker.processEvents();
      const afterRecovery = await repositories.outbox.findById(expiredLeaseEvent.id);
      assert.equal(afterRecovery?.status, 'PROCESSED');
      assert.ok(deliveredRecipients.includes('crash-recovery-guardian'));
    });

    it('stores encrypted callback signing secrets in SQLite, starts destinations PENDING_VERIFICATION, rejects non-2xx and private SSRF targets', async () => {
      const plaintextSecret = 'whsec_conformance_super_secret_124';
      const regRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceAId}/callbacks`,
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
        payload: {
          url: 'https://callbacks.example.com/purrmission',
          secret: plaintextSecret,
        },
      });
      assert.equal(regRes.statusCode, 201);
      const registered = regRes.json();
      assert.equal(registered.enabled, false, 'New destinations must start PENDING_VERIFICATION');

      // Inspect raw SQLite row to prove signing secret is encrypted at rest
      const rawDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = rawDb
          .prepare('SELECT status, encryptedSecret FROM CallbackDestination WHERE id = ?')
          .get(registered.id) as { status: string; encryptedSecret: string } | undefined;
        assert.ok(row);
        assert.equal(row.status, 'PENDING_VERIFICATION');
        assert.notEqual(row.encryptedSecret, plaintextSecret);
        assert.ok(!row.encryptedSecret.includes(plaintextSecret));
      } finally {
        rawDb.close();
      }

      // SSRF control blocks loopback / private IP destinations
      await assert.rejects(
        SSRFSafeWebhookClient.send('https://127.0.0.1/internal-hook', plaintextSecret, {
          eventType: 'REQUEST_DECIDED',
          requestId: 'req-ssrf',
          resourceId: resourceAId,
          status: 'APPROVED',
          targetVersion: 'v1',
        }),
        /SSRF Block|private IP/i
      );

      // Non-2xx response from local test server: HTTP client surfaces 503 and OutboxWorker retries instead of marking PROCESSED
      let receivedSignedCallbacks = 0;
      const non2xxServer = http.createServer((req, res) => {
        if (req.headers['x-purrmission-signature-256']) {
          receivedSignedCallbacks += 1;
        }
        res.statusCode = 503;
        res.end('service unavailable');
      });
      await new Promise<void>((resolve) => non2xxServer.listen(0, '127.0.0.1', resolve));
      const prevAllowPrivate = process.env.ALLOW_PRIVATE_WEBHOOKS;
      process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
      try {
        const port = (non2xxServer.address() as AddressInfo).port;
        const hookUrl = `http://127.0.0.1:${port}/hook`;
        const non2xxResponse = await SSRFSafeWebhookClient.send(hookUrl, plaintextSecret, {
          eventType: 'REQUEST_DECIDED',
          requestId: 'req-503-direct',
          resourceId: resourceAId,
          status: 'APPROVED',
          targetVersion: 'v1',
        });
        assert.equal(non2xxResponse.statusCode, 503);

        // Activate a callback destination pointing to the 503 server and verify OutboxWorker rejects non-2xx
        await prisma.outboxEvent.deleteMany({});
        const cbReq = await repositories.approvalRequests.create({
          id: crypto.randomUUID(),
          resourceId: resourceAId,
          projectId: projectAId,
          environmentId: envAId,
          status: 'APPROVED',
          requesterId: requesterA,
          requesterType: 'DISCORD_USER',
          authKind: 'DISCORD',
          authFamily: 'DISCORD',
          audience: 'purrmission-bot',
          action: 'secret.value.read',
          targetType: 'SECRET',
          targetKey: 'SECRET_ALPHA',
          targetVersion: 'v1',
          policyVersion: 'v1',
          constraints: null,
          deliveryState: 'PENDING',
          expiresAt: new Date(Date.now() + 60_000),
        });
        const activeDest = await prisma.callbackDestination.create({
          data: {
            resourceId: resourceAId,
            projectId: projectAId,
            url: hookUrl,
            status: 'ACTIVE',
            keyId: 'default',
            encryptedSecret: (
              await prisma.callbackDestination.findUniqueOrThrow({
                where: { id: registered.id },
                select: { encryptedSecret: true },
              })
            ).encryptedSecret,
          },
        });
        const cbEvent = await repositories.outbox.create(
          buildOutboxEvent({
            eventType: 'APPROVAL_CALLBACK',
            resourceId: resourceAId,
            requestId: cbReq.id,
            destinationId: activeDest.id,
            payload: {
              requestId: cbReq.id,
              destinationId: activeDest.id,
              status: 'APPROVED',
              targetVersion: 'v1',
            },
          })
        );
        const cbWorker = new OutboxWorker(
          repositories,
          new AuditService({ repositories }),
          mockDiscordClient,
          5,
          30_000,
          6
        );
        await cbWorker.processEvents();
        const afterNon2xx = await repositories.outbox.findById(cbEvent.id);
        assert.ok(afterNon2xx);
        assert.equal(
          receivedSignedCallbacks,
          2,
          'Both direct send and OutboxWorker must deliver signed callbacks'
        );
        assert.equal(
          afterNon2xx.status,
          'PENDING',
          'Non-2xx callback must be retried, never PROCESSED'
        );
        assert.equal(afterNon2xx.attempts, 1);
        assert.equal(afterNon2xx.deliveryId, cbEvent.deliveryId);
      } finally {
        if (prevAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_WEBHOOKS;
        else process.env.ALLOW_PRIVATE_WEBHOOKS = prevAllowPrivate;
        await new Promise<void>((resolve, reject) =>
          non2xxServer.close((err) => (err ? reject(err) : resolve()))
        );
      }
    });
  });

  describe('8. End-to-end Pawthy device-flow login -> init -> push -> pull -> tokens', () => {
    it('completes real device-flow login and exercises init, push, pull, grant consumption, and token revocation under least-privilege PAWTHY_SCOPES', async () => {
      const cliOwner = 'cli-e2e-owner-124';
      const cliRequester = 'cli-e2e-requester-124';

      const issueCliToken = async (userId: string): Promise<string> => {
        const startRes = await server.inject({
          method: 'POST',
          url: '/api/auth/device/code',
          remoteAddress: '198.51.100.240',
        });
        assert.equal(startRes.statusCode, 200);
        const { device_code, user_code } = startRes.json();
        const approved = await services.auth.approveSession(user_code, userId);
        assert.equal(approved, true);
        const tokenRes = await server.inject({
          method: 'POST',
          url: '/api/auth/token',
          payload: {
            device_code,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          },
          remoteAddress: '198.51.100.240',
        });
        assert.equal(tokenRes.statusCode, 200);
        const { access_token } = tokenRes.json();
        assert.match(access_token, /^paw_/);
        return access_token;
      };

      const ownerCliToken = await issueCliToken(cliOwner);
      const requesterCliToken = await issueCliToken(cliRequester);

      // 1. pawthy init: create project + create environment + list both
      const projRes = await server.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${ownerCliToken}` },
        payload: { name: 'CLI E2E Project', description: 'Device flow test' },
      });
      assert.equal(projRes.statusCode, 201);
      const proj = projRes.json();

      const envRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
        payload: { name: 'Staging', slug: 'staging' },
      });
      assert.equal(envRes.statusCode, 201);
      const env = envRes.json();

      const listProjectsRes = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(listProjectsRes.statusCode, 200);
      assert.ok(listProjectsRes.json().some((p: { id: string }) => p.id === proj.id));

      const listEnvsRes = await server.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}/environments`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(listEnvsRes.statusCode, 200);
      assert.ok(listEnvsRes.json().some((e: { id: string }) => e.id === env.id));

      // 2. pawthy push: write secrets with real device-flow token
      const pushRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
        payload: { secrets: { API_TOKEN: 'e2e-secret-value', MODE: 'strict' } },
      });
      assert.equal(pushRes.statusCode, 200);

      // 3. pawthy pull (Owner direct reveal): returns selected keys and logs OWNER attribution
      const pullRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
        payload: { keys: ['API_TOKEN'] },
      });
      assert.equal(pullRes.statusCode, 200);
      assert.deepEqual(pullRes.json().secrets, { API_TOKEN: 'e2e-secret-value' });

      const revealAudits = await prisma.auditLog.findMany({
        where: { eventType: 'SECRET_REVEAL', resourceId: env.resourceId },
        orderBy: { createdAt: 'asc' },
      });
      assert.equal(revealAudits.length, 2);
      assert.deepEqual(
        revealAudits.map((e) => e.outcomeCode),
        ['QUEUED', 'SUCCESS']
      );
      assert.equal(revealAudits[0].reasonCode, 'OWNER');
      assert.equal(revealAudits[0].surface, 'HTTP');

      // 4. Least privilege: device-flow token cannot access admin-only API key minting
      const adminDenied = await server.inject({
        method: 'POST',
        url: `/api/resources/${env.resourceId}/credentials`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
        payload: { name: 'should-fail' },
      });
      assert.equal(adminDenied.statusCode, 403);

      // 5. Requester device-flow token: denied direct pull, polls own request, consumes grant once
      const reqDirectPull = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${requesterCliToken}` },
        payload: { keys: ['API_TOKEN'] },
      });
      assert.equal(reqDirectPull.statusCode, 404);

      const reqPrincipal = await services.auth.validateToken(requesterCliToken, {
        audience: 'cli',
      });
      assert.ok(reqPrincipal);
      const createdReq = await services.approval.createApprovalRequest({
        resourceId: env.resourceId,
        principal: reqPrincipal,
        action: 'secret.value.read',
        canonicalKeys: ['API_TOKEN'],
        authFamily: 'PAWTHY_CLI',
        audience: 'cli',
        reason: 'E2E CLI pull grant test',
      });
      assert.ok(createdReq.success && createdReq.request);

      const approved = await services.approval.recordDecision(
        createdReq.request.id,
        'APPROVE',
        createDiscordPrincipal(cliOwner)
      );
      assert.ok(approved.success && approved.grant);

      const pollRes = await server.inject({
        method: 'GET',
        url: `/api/requests/${createdReq.request.id}`,
        headers: { authorization: `Bearer ${requesterCliToken}` },
      });
      assert.equal(pollRes.statusCode, 200);
      assert.equal(pollRes.json().grantId, approved.grant.id);

      const grantPullRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${requesterCliToken}` },
        payload: { keys: ['API_TOKEN'], grantId: approved.grant.id },
      });
      assert.equal(grantPullRes.statusCode, 200);
      assert.deepEqual(grantPullRes.json().secrets, { API_TOKEN: 'e2e-secret-value' });

      // 6. pawthy tokens list & revoke own token, then verify token is immediately rejected
      const listCreds = await server.inject({
        method: 'GET',
        url: '/api/auth/credentials',
        headers: { authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(listCreds.statusCode, 200);
      const creds = listCreds.json();
      assert.equal(creds.length, 1);
      assert.equal('digest' in creds[0], false);

      const revokeRes = await server.inject({
        method: 'DELETE',
        url: `/api/auth/credentials/${creds[0].id}`,
        headers: { authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(revokeRes.statusCode, 204);

      const afterRevoke = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(afterRevoke.statusCode, 401);
    });

    it('enforces subject-aware GET /api/requests, Bearer POST /api/requests, and Guardian 202 -> approve -> 200 -> replay 403 flow', async () => {
      const flowOwner = 'wave-c-owner-124';
      const flowGuardian = 'wave-c-guardian-124';
      const flowRequester = 'wave-c-requester-124';
      const flowOutsider = 'wave-c-outsider-124';

      const ownerToken = 'paw_wave_c_owner_token_0001';
      const guardianDefaultToken = 'paw_wave_c_guardian_default_0001';
      const guardianQueueToken = 'paw_wave_c_guardian_queue_0001';
      const requesterToken = 'paw_wave_c_requester_token_0001';
      const outsiderToken = 'paw_wave_c_outsider_token_0001';

      await seedPawthyToken(ownerToken, flowOwner, [...PAWTHY_SCOPES, 'request.queue.view']);
      await seedPawthyToken(guardianDefaultToken, flowGuardian, [...PAWTHY_SCOPES]);
      await seedPawthyToken(guardianQueueToken, flowGuardian, [
        ...PAWTHY_SCOPES,
        'request.queue.view',
      ]);
      await seedPawthyToken(requesterToken, flowRequester, [...PAWTHY_SCOPES]);
      await seedPawthyToken(outsiderToken, flowOutsider, [...PAWTHY_SCOPES, 'request.queue.view']);

      const proj = await services.ports.createProject(createDiscordPrincipal(flowOwner), {
        name: 'Wave C Approval Flow Project',
        description: 'P1-8 conformance project',
      });
      const env = await services.ports.createEnvironment(createDiscordPrincipal(flowOwner), {
        projectId: proj.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resId = env.resourceId;

      await services.ports.setSecrets(createDiscordPrincipal(flowOwner), {
        projectId: proj.id,
        envId: env.id,
        secrets: { API_TOKEN: 'wave-c-secret-val', OTHER_KEY: 'wave-c-other-val' },
      });

      await repositories.guardians.add({
        resourceId: resId,
        discordUserId: flowGuardian,
        role: 'GUARDIAN',
      });
      const mintedKey = await services.resource.mintApiKey(
        resId,
        createDiscordPrincipal(flowOwner),
        'Wave C API Key'
      );

      // 1. Ambiguous dual authentication (Bearer + body.apiKey) -> 401 AMBIGUOUS_AUTHENTICATION
      const ambiguousRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          apiKey: mintedKey.plaintext,
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
        },
      });
      assert.equal(ambiguousRes.statusCode, 401);
      assert.equal(ambiguousRes.json().error, 'AMBIGUOUS_AUTHENTICATION');

      // 2. Outsider Bearer POST /api/requests -> 404 (anti-enumeration)
      const outsiderCreateRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${outsiderToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
        },
      });
      assert.equal(outsiderCreateRes.statusCode, 404);

      // 3. Bearer POST /api/requests with forbidden fields or missing keys -> 400
      const badBearerFields = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
          context: { requesterId: flowOwner },
        },
      });
      assert.equal(badBearerFields.statusCode, 400);
      assert.equal(badBearerFields.headers['cache-control'], 'no-store');

      const missingSecretKeys = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
        },
      });
      assert.equal(missingSecretKeys.statusCode, 400);
      assert.equal(missingSecretKeys.headers['cache-control'], 'no-store');

      // Out-of-range expiresInMs rejected with 400 (prevents Date overflow / unbounded lifetime)
      const invalidExpiryTooLarge = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
          expiresInMs: 1e20,
        },
      });
      assert.equal(invalidExpiryTooLarge.statusCode, 400);

      const invalidExpiryTooSmall = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
          expiresInMs: 500,
        },
      });
      assert.equal(invalidExpiryTooSmall.statusCode, 400);

      // 4. Visible actor (Explicit Guardian) Bearer POST /api/requests -> 201
      const bearerCreateRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          targetKey: 'OTHER_KEY',
          reason: 'Need OTHER_KEY via Bearer API',
        },
      });
      assert.equal(bearerCreateRes.statusCode, 201);
      assert.equal(bearerCreateRes.headers['cache-control'], 'no-store');
      const bearerCreated = bearerCreateRes.json();
      assert.equal(bearerCreated.status, 'PENDING');
      assert.equal(bearerCreated.resourceId, resId);
      assert.ok(bearerCreated.requestId);
      assert.ok(bearerCreated.expiresAt);

      // 5. Outsider POST .../secrets/reveal with requestApproval: true -> 404 (never creates request)
      const outsiderRevealReq = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${outsiderToken}` },
        payload: { keys: ['API_TOKEN'], requestApproval: true },
      });
      assert.equal(outsiderRevealReq.statusCode, 404);

      // 6. Explicit Resource Guardian POST .../secrets/reveal without requestApproval -> 403 approvalAvailable: true
      const guardianDeniedNoOptIn = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { keys: ['API_TOKEN'] },
      });
      assert.equal(guardianDeniedNoOptIn.statusCode, 403);
      assert.equal(guardianDeniedNoOptIn.json().error, 'INSUFFICIENT_PERMISSIONS');
      assert.equal(guardianDeniedNoOptIn.json().approvalAvailable, true);

      // 7. Explicit Resource Guardian with requestApproval: true and NO keys -> 403 approvalAvailable: true
      const guardianDeniedNoKeys = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { requestApproval: true },
      });
      assert.equal(guardianDeniedNoKeys.statusCode, 403);
      assert.equal(guardianDeniedNoKeys.json().approvalAvailable, true);

      // 8. Explicit Resource Guardian POST .../secrets/reveal { keys: ['API_TOKEN'], requestApproval: true } -> 202
      const guardian202 = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { keys: ['API_TOKEN'], requestApproval: true, reason: 'Deploy hotfix' },
      });
      assert.equal(guardian202.statusCode, 202);
      assert.equal(guardian202.headers['cache-control'], 'no-store');
      const pendingBody = guardian202.json();
      assert.equal(pendingBody.status, 'PENDING');
      assert.ok(pendingBody.requestId);
      assert.ok(pendingBody.expiresAt);
      assert.deepEqual(pendingBody.keys, ['API_TOKEN']);

      // Seed a separate request owned by flowRequester to test own vs queue filtering
      const requesterPrincipal = await services.auth.validateToken(requesterToken, {
        audience: 'cli',
      });
      assert.ok(requesterPrincipal);
      const reqOwnedByRequester = await services.approval.createApprovalRequest({
        resourceId: resId,
        principal: requesterPrincipal,
        action: 'secret.value.read',
        targetKey: 'API_TOKEN',
        authFamily: 'PAWTHY_CLI',
        audience: 'cli',
        reason: 'Requester own request',
      });
      assert.ok(reqOwnedByRequester.success && reqOwnedByRequester.request);

      // 9. GET /api/requests subject-aware listing & post-authorization filtering
      const requesterList = await server.inject({
        method: 'GET',
        url: '/api/requests',
        headers: { authorization: `Bearer ${requesterToken}` },
      });
      assert.equal(requesterList.statusCode, 200);
      assert.equal(requesterList.headers['cache-control'], 'no-store');
      const requesterIds = requesterList.json().items.map((i: { id: string }) => i.id);
      assert.deepEqual(requesterIds, [reqOwnedByRequester.request.id]);

      const requesterQueueScope = await server.inject({
        method: 'GET',
        url: '/api/requests?scope=queue',
        headers: { authorization: `Bearer ${requesterToken}` },
      });
      assert.equal(requesterQueueScope.statusCode, 200);
      assert.deepEqual(requesterQueueScope.json().items, []);

      // Guardian with default PAWTHY_SCOPES (no request.queue.view) sees own requests only
      const guardianDefaultList = await server.inject({
        method: 'GET',
        url: '/api/requests',
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
      });
      assert.equal(guardianDefaultList.statusCode, 200);
      const guardianDefaultIds = new Set(
        guardianDefaultList.json().items.map((i: { id: string }) => i.id)
      );
      assert.ok(guardianDefaultIds.has(pendingBody.requestId));
      assert.ok(guardianDefaultIds.has(bearerCreated.requestId));
      assert.equal(guardianDefaultIds.has(reqOwnedByRequester.request.id), false);

      // Guardian WITH request.queue.view sees queue items (including requester's request)
      const guardianQueueList = await server.inject({
        method: 'GET',
        url: `/api/requests?scope=queue&status=PENDING&resourceId=${resId}`,
        headers: { authorization: `Bearer ${guardianQueueToken}` },
      });
      assert.equal(guardianQueueList.statusCode, 200);
      const guardianQueueIds = new Set(
        guardianQueueList.json().items.map((i: { id: string }) => i.id)
      );
      assert.ok(guardianQueueIds.has(reqOwnedByRequester.request.id));

      // Outsider sees empty list even when filtering by real resourceId and status=PENDING
      const outsiderList = await server.inject({
        method: 'GET',
        url: `/api/requests?status=PENDING&resourceId=${resId}`,
        headers: { authorization: `Bearer ${outsiderToken}` },
      });
      assert.equal(outsiderList.statusCode, 200);
      assert.deepEqual(outsiderList.json().items, []);
      assert.equal(outsiderList.json().nextCursor, null);

      // Invalid query params & malformed cursor rejected with 400
      const badQueryRes = await server.inject({
        method: 'GET',
        url: '/api/requests?scope=invalid',
        headers: { authorization: `Bearer ${requesterToken}` },
      });
      assert.equal(badQueryRes.statusCode, 400);

      const badCursorRes = await server.inject({
        method: 'GET',
        url: '/api/requests?cursor=invalid-cursor',
        headers: { authorization: `Bearer ${requesterToken}` },
      });
      assert.equal(badCursorRes.statusCode, 400);
      assert.equal(badCursorRes.json().error, 'validation_error');

      // 10. Owner approves Guardian's 202 request -> poll returns grantId -> reveal 200 -> replay 403
      const ownerApproval = await services.approval.recordDecision(
        pendingBody.requestId,
        'APPROVE',
        createDiscordPrincipal(flowOwner)
      );
      assert.ok(ownerApproval.success && ownerApproval.grant);

      const pollAfterApprove = await server.inject({
        method: 'GET',
        url: `/api/requests/${pendingBody.requestId}`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
      });
      assert.equal(pollAfterApprove.statusCode, 200);
      assert.equal(pollAfterApprove.json().status, 'APPROVED');
      assert.equal(pollAfterApprove.json().grantId, ownerApproval.grant.id);

      const redeemRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { keys: ['API_TOKEN'], grantId: ownerApproval.grant.id },
      });
      assert.equal(redeemRes.statusCode, 200);
      assert.deepEqual(redeemRes.json().secrets, { API_TOKEN: 'wave-c-secret-val' });

      const replayRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { keys: ['API_TOKEN'], grantId: ownerApproval.grant.id },
      });
      assert.equal(replayRes.statusCode, 403);

      // 11. Multi-key SECRET_BUNDLE via 202 reveal & Bearer POST /api/requests -> visible in GET /api/requests (own & queue) + intact cursor pagination
      const invalidApiKeyRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          resourceId: resId,
          apiKey: 'pur_invalid_key_0000',
          action: 'secret.value.read',
          targetKey: 'API_TOKEN',
        },
      });
      assert.equal(invalidApiKeyRes.statusCode, 401);
      assert.equal(invalidApiKeyRes.headers['cache-control'], 'no-store');

      const bundleRequester = 'flow-bundle-requester-124';
      const bundleRequesterToken = 'paw_wave_c_bundle_requester_0001';
      await seedPawthyToken(bundleRequesterToken, bundleRequester, [...PAWTHY_SCOPES]);
      await repositories.projects.addMember({
        projectId: proj.id,
        userId: bundleRequester,
        role: 'READER',
        addedBy: flowOwner,
      });

      const bundleBearerRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        headers: { authorization: `Bearer ${bundleRequesterToken}` },
        payload: {
          resourceId: resId,
          action: 'secret.value.read',
          canonicalKeys: ['OTHER_KEY', 'API_TOKEN'],
          reason: 'Multi-key Bearer bundle request',
        },
      });
      assert.equal(bundleBearerRes.statusCode, 201);
      assert.equal(bundleBearerRes.headers['cache-control'], 'no-store');
      const bundleBearerId = bundleBearerRes.json().requestId as string;

      // Also create a second multi-key request via opt-in 202 reveal (Guardian with no direct secret.value.read)
      await services.ports.setSecrets(createDiscordPrincipal(flowOwner), {
        projectId: proj.id,
        envId: env.id,
        secrets: { THIRD_KEY: 'wave-c-third-val' },
      });
      const bundle202Res = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: { authorization: `Bearer ${guardianDefaultToken}` },
        payload: { keys: ['THIRD_KEY', 'API_TOKEN'], requestApproval: true, reason: 'Bundle 202' },
      });
      assert.equal(bundle202Res.statusCode, 202);
      assert.equal(bundle202Res.headers['cache-control'], 'no-store');
      const bundle202Id = bundle202Res.json().requestId as string;
      assert.deepEqual(bundle202Res.json().keys, ['API_TOKEN', 'THIRD_KEY']);

      // Requester sees own SECRET_BUNDLE request via scope=own
      const bundleOwnList = await server.inject({
        method: 'GET',
        url: `/api/requests?scope=own&status=PENDING&resourceId=${resId}`,
        headers: { authorization: `Bearer ${bundleRequesterToken}` },
      });
      assert.equal(bundleOwnList.statusCode, 200);
      assert.equal(bundleOwnList.headers['cache-control'], 'no-store');
      const ownItems = bundleOwnList.json().items as Array<{
        id: string;
        target: { kind: string; canonicalKeySet?: string[]; canonicalKeyDigest?: string };
      }>;
      assert.equal(ownItems.length, 1);
      assert.equal(ownItems[0]?.id, bundleBearerId);
      assert.equal(ownItems[0]?.target.kind, 'SECRET_BUNDLE');
      assert.deepEqual(ownItems[0]?.target.canonicalKeySet, ['API_TOKEN', 'OTHER_KEY']);
      assert.ok(ownItems[0]?.target.canonicalKeyDigest?.startsWith('sha256:'));
      assert.equal(bundleOwnList.json().nextCursor, null);

      // Guardian queue sees BOTH SECRET_BUNDLE requests and paginates cleanly with limit=1
      const seenQueueIds: string[] = [];
      let queueCursor: string | null = null;
      do {
        const qs = new URLSearchParams({
          scope: 'queue',
          status: 'PENDING',
          resourceId: resId,
          limit: '1',
        });
        if (queueCursor) qs.set('cursor', queueCursor);
        const pageRes = await server.inject({
          method: 'GET',
          url: `/api/requests?${qs.toString()}`,
          headers: { authorization: `Bearer ${guardianQueueToken}` },
        });
        assert.equal(pageRes.statusCode, 200);
        const pageBody = pageRes.json() as {
          items: Array<{ id: string; status: string; target: { kind: string } }>;
          nextCursor: string | null;
        };
        assert.ok(pageBody.items.length <= 1);
        for (const item of pageBody.items) {
          assert.equal(item.status, 'PENDING');
          seenQueueIds.push(item.id);
        }
        queueCursor = pageBody.nextCursor;
      } while (queueCursor !== null);
      assert.ok(seenQueueIds.includes(bundleBearerId));
      assert.ok(seenQueueIds.includes(bundle202Id));
      assert.ok(seenQueueIds.includes(reqOwnedByRequester.request.id));
      assert.equal(new Set(seenQueueIds).size, seenQueueIds.length);
    });
  });
});
