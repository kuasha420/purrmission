import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  Prisma,
  type ApprovalGrant as PrismaApprovalGrant,
  type ApprovalRequest as PrismaApprovalRequest,
  type PrismaClient,
} from '@prisma/client';

import {
  PrismaApprovalGrantRepository,
  PrismaApprovalRequestRepository,
  PrismaResourceFieldRepository,
  PrismaResourceRepository,
  PrismaTOTPRepository,
} from './repositories.js';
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
});
