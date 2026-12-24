import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Prisma,
  PrismaClient,
  type ApprovalGrant as PrismaApprovalGrant,
  type ApprovalRequest as PrismaApprovalRequest,
} from '@prisma/client';

import {
  PrismaApprovalGrantRepository,
  PrismaApprovalRequestRepository,
  PrismaAuditRepository,
  PrismaResourceFieldRepository,
  PrismaResourceRepository,
  PrismaTOTPRepository,
  type Repositories,
} from './repositories.js';
import { AuditService } from './audit.js';
import { encryptValue } from '../infra/crypto.js';
import type { TOTPLinkEnvelope } from './models.js';

describe('Prisma repository domain adapters', () => {
  describe('PrismaResourceRepository.update', () => {
    it('maps explicit null totpDelegationEnvelope to Prisma.DbNull and preserves non-null envelopes', async () => {
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const mockPrisma = {
        resource: {
          update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
            capturedUpdates.push(args.data);
            return {
              id: args.where.id,
              name: 'prod-secrets',
              mode: 'ONE_OF_N',
              totpAccountId: (args.data.totpAccountId as string | null | undefined) ?? null,
              totpDelegationEnvelope:
                args.data.totpDelegationEnvelope === Prisma.DbNull
                  ? null
                  : (args.data.totpDelegationEnvelope ?? null),
              version: String(args.data.version),
              totpLinkVersion: String(args.data.totpLinkVersion ?? 'link-v1'),
              createdAt: new Date('2026-08-01T00:00:00Z'),
            };
          },
        },
      } as unknown as PrismaClient;

      const repo = new PrismaResourceRepository(mockPrisma);

      const envelope: TOTPLinkEnvelope = {
        schemaVersion: 1,
        consentId: 'consent-1',
        resourceId: 'res-1',
        initiatingResourceOwnerId: 'owner-1',
        delegationPolicy: {
          allowDelegation: true,
          allowedOperations: ['totp.code.read'],
          allowedAuthFamilies: ['DISCORD'],
          allowedAudiences: ['purrmission-bot'],
          maxGrantTtlSeconds: 300,
        },
        accountOwnerDiscordUserId: 'totp-owner-1',
        accountVersion: 'totp-v1',
        linkPolicyVersion: 'policy-v1',
        createdAt: '2026-08-01T00:00:00Z',
      };

      const linked = await repo.update('res-1', {
        totpAccountId: 'totp-1',
        totpDelegationEnvelope: envelope,
      });
      assert.strictEqual(capturedUpdates[0].totpDelegationEnvelope, envelope);
      assert.deepStrictEqual(linked.totpDelegationEnvelope, envelope);

      const unlinked = await repo.update('res-1', {
        totpAccountId: null,
        totpDelegationEnvelope: null,
      });
      assert.strictEqual(capturedUpdates[1].totpDelegationEnvelope, Prisma.DbNull);
      assert.strictEqual(unlinked.totpDelegationEnvelope, undefined);

      await repo.update('res-1', { version: 'res-v2' });
      assert.strictEqual(capturedUpdates[2].totpDelegationEnvelope, undefined);
    });
  });

  describe('PrismaApprovalRequestRepository.findPending', () => {
    it('maps Prisma ApprovalRequest rows to domain ApprovalRequest objects', async () => {
      const now = new Date('2026-08-01T00:00:00Z');
      const expiresAt = new Date('2026-08-01T01:00:00Z');
      const prismaRow: PrismaApprovalRequest = {
        id: 'req-1',
        resourceId: 'res-1',
        projectId: 'proj-1',
        environmentId: 'env-1',
        status: 'PENDING',
        context: { reason: 'deploy' },
        requesterId: 'user-1',
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'RESOURCE',
        targetId: 'res-1',
        targetKey: 'API_KEY',
        canonicalKeySet: ['API_KEY'],
        canonicalKeyDigest: 'digest-1',
        targetVersion: 'field-v1',
        policyVersion: 'policy-v1',
        reason: 'deploy',
        constraints: JSON.stringify({ maxUses: 1 }),
        callbackUrl: null,
        idempotencyKey: 'idem-1',
        payloadDigest: 'payload-1',
        deliveryState: 'PENDING',
        createdAt: now,
        expiresAt,
        resolvedBy: null,
        resolvedByType: null,
        resolvedAt: null,
        cancelledBy: null,
        cancelledAt: null,
        discordMessageId: null,
        discordChannelId: null,
      };

      const mockPrisma = {
        approvalRequest: {
          findFirst: async () => prismaRow,
        },
      } as unknown as PrismaClient;

      const repo = new PrismaApprovalRequestRepository(mockPrisma);
      const mapped = await repo.findPending('res-1', 'user-1', 'secret.value.read', 'API_KEY');
      assert.ok(mapped);
      assert.strictEqual(mapped.id, 'req-1');
      assert.strictEqual(mapped.status, 'PENDING');
      assert.deepStrictEqual(mapped.constraints, { maxUses: 1 });
      assert.deepStrictEqual(mapped.canonicalKeySet, ['API_KEY']);
      assert.strictEqual(mapped.callbackUrl, undefined);
    });
  });

  describe('PrismaApprovalGrantRepository.findById', () => {
    it('maps Prisma ApprovalGrant rows to domain ApprovalGrant objects', async () => {
      const now = new Date('2026-08-01T00:00:00Z');
      const expiresAt = new Date('2026-08-01T01:00:00Z');
      const prismaRow: PrismaApprovalGrant = {
        id: 'grant-1',
        requestId: 'req-1',
        resourceId: 'res-1',
        projectId: 'proj-1',
        environmentId: 'env-1',
        requesterId: 'user-1',
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'RESOURCE',
        targetId: 'res-1',
        targetKey: 'API_KEY',
        canonicalKeySet: ['API_KEY'],
        canonicalKeyDigest: 'digest-1',
        targetVersion: 'field-v1',
        policyVersion: 'policy-v1',
        constraints: JSON.stringify({ singleUse: true }),
        resolverId: 'guardian-1',
        resolverType: 'DISCORD_USER',
        resolverEvidence: { channelId: 'chan-1' },
        createdAt: now,
        expiresAt,
        consumedAt: null,
        revokedAt: null,
        revokedReason: null,
      };

      const mockPrisma = {
        approvalGrant: {
          findUnique: async () => prismaRow,
        },
      } as unknown as PrismaClient;

      const repo = new PrismaApprovalGrantRepository(mockPrisma);
      const mapped = await repo.findById('grant-1');
      assert.ok(mapped);
      assert.strictEqual(mapped.id, 'grant-1');
      assert.deepStrictEqual(mapped.constraints, { singleUse: true });
      assert.deepStrictEqual(mapped.resolverEvidence, { channelId: 'chan-1' });
      assert.strictEqual(mapped.consumedAt, null);
    });
  });

  describe('Transaction client forwarding in TOTP and ResourceField lookups', () => {
    it('routes findDelegationConsentById through tx when provided and prisma otherwise', async () => {
      const now = new Date('2026-08-01T00:00:00Z');
      const consentRow = {
        id: 'consent-1',
        resourceId: 'res-1',
        totpAccountId: 'totp-1',
        operation: 'totp.code.read',
        requesterId: 'req-1',
        ownerDiscordUserId: 'owner-1',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        accountVersion: 'v1',
        linkVersion: 'lv1',
        maxGrantExpiresAt: now,
        expiresAt: now,
        usedAt: null,
        createdAt: now,
      };
      let prismaCalls = 0;
      let txCalls = 0;
      const mockPrisma = {
        tOTPDelegationConsent: {
          findUnique: async () => {
            prismaCalls += 1;
            return consentRow;
          },
        },
      } as unknown as PrismaClient;
      const mockTx = {
        tOTPDelegationConsent: {
          findUnique: async () => {
            txCalls += 1;
            return consentRow;
          },
        },
      } as unknown as Prisma.TransactionClient;

      const repo = new PrismaTOTPRepository(mockPrisma);
      assert.strictEqual((await repo.findDelegationConsentById('consent-1'))?.id, 'consent-1');
      assert.strictEqual(
        (await repo.findDelegationConsentById('consent-1', mockTx))?.id,
        'consent-1'
      );
      assert.strictEqual(prismaCalls, 1);
      assert.strictEqual(txCalls, 1);
    });

    it('routes ResourceField findByResourceAndName and findMetadataByResourceAndName through tx when provided', async () => {
      const now = new Date('2026-08-01T00:00:00Z');
      const encryptedRow = {
        id: 'field-1',
        resourceId: 'res-1',
        name: 'API_KEY',
        value: encryptValue('plain-secret'),
        version: 'fv1',
        createdAt: now,
        updatedAt: now,
      };
      let prismaCalls = 0;
      let txCalls = 0;
      const mockPrisma = {
        resourceField: {
          findUnique: async () => {
            prismaCalls += 1;
            return encryptedRow;
          },
        },
      } as unknown as PrismaClient;
      const mockTx = {
        resourceField: {
          findUnique: async () => {
            txCalls += 1;
            return encryptedRow;
          },
        },
      } as unknown as Prisma.TransactionClient;

      const repo = new PrismaResourceFieldRepository(mockPrisma);
      assert.strictEqual(
        (await repo.findByResourceAndName('res-1', 'API_KEY'))?.value,
        'plain-secret'
      );
      assert.strictEqual(
        (await repo.findByResourceAndName('res-1', 'API_KEY', mockTx))?.value,
        'plain-secret'
      );
      assert.strictEqual(
        (await repo.findMetadataByResourceAndName('res-1', 'API_KEY'))?.name,
        'API_KEY'
      );
      assert.strictEqual(
        (await repo.findMetadataByResourceAndName('res-1', 'API_KEY', mockTx))?.name,
        'API_KEY'
      );
      assert.strictEqual(prismaCalls, 2);
      assert.strictEqual(txCalls, 2);
    });
  });

  describe('PrismaAuditRepository.findByScope(SUBJECT) (real SQLite)', () => {
    it('matches and pseudonymizes payload-only subject identifiers while skipping unrelated rows', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-audit-scope-'));
      const dbPath = path.join(tempDir, 'test.db');
      const repoRoot = path.resolve(process.cwd(), '../..');
      const migrationsRoot = path.join(repoRoot, 'prisma', 'migrations');
      const migrations = fs
        .readdirSync(migrationsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const migration of migrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8');
        execFileSync('sqlite3', ['-bail', dbPath], { input: sql });
      }

      const prisma = new PrismaClient({
        datasources: { db: { url: `file:${dbPath}` } },
      });
      try {
        const auditRepo = new PrismaAuditRepository(prisma);
        const repositories = {
          transaction: <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
            prisma.$transaction(callback),
          audit: auditRepo,
        } as Repositories;
        const securityConfig = {
          auditIntegrityKey: Buffer.alloc(32, 0x41),
          auditIntegrityKeyId: 'audit-test-v1',
          outboxIntegrityKey: Buffer.alloc(32, 0x42),
          outboxIntegrityKeyId: 'outbox-test-v1',
          retentionDays: 365,
          checkpointInterval: 1000,
        };
        const auditService = new AuditService({ repositories }, securityConfig);

        // Event where subject appears ONLY inside JSON payload (e.g. PROJECT_MEMBER_ADD)
        await auditService.log({
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_MEMBER_ADD',
          surface: 'HTTP',
          operation: 'project.member.add',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: 'proj-1',
          actorType: 'DISCORD_USER',
          principalId: 'discord:owner-1',
          actorId: 'owner-1',
          authKind: 'DISCORD',
          projectId: 'proj-1',
          payload: { memberUserId: 'payload-only-user-42', role: 'WRITER' },
        });

        // Unrelated event (must NOT match subject query)
        await auditService.log({
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_MEMBER_ADD',
          surface: 'HTTP',
          operation: 'project.member.add',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: 'proj-2',
          actorType: 'DISCORD_USER',
          principalId: 'discord:owner-2',
          actorId: 'owner-2',
          authKind: 'DISCORD',
          projectId: 'proj-2',
          payload: { memberUserId: 'someone-else-99', role: 'READER' },
        });

        const matchedBefore = await auditRepo.findByScope({
          type: 'SUBJECT',
          id: 'payload-only-user-42',
        });
        assert.strictEqual(matchedBefore.length, 1);
        assert.strictEqual(matchedBefore[0].projectId, 'proj-1');

        // JSON key names must not create false-positive subject matches
        const keyNameMatches = await auditRepo.findByScope({
          type: 'SUBJECT',
          id: 'memberUserId',
        });
        assert.strictEqual(keyNameMatches.length, 0);

        const pseudonymizedCount = await auditService.pseudonymizeSubject('payload-only-user-42');
        assert.strictEqual(pseudonymizedCount, 1);

        const matchedAfter = await auditRepo.findByScope({
          type: 'SUBJECT',
          id: 'payload-only-user-42',
        });
        assert.strictEqual(matchedAfter.length, 0);

        const persistedRows = await auditRepo.findThrough(new Date(Date.now() + 60_000));
        assert.strictEqual(JSON.stringify(persistedRows).includes('payload-only-user-42'), false);
        assert.ok(persistedRows.every((row) => auditService.verifyIntegrity(row)));
      } finally {
        await prisma.$disconnect();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
