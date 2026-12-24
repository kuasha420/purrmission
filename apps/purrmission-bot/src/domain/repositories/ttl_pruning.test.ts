import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteTestDb } from '../../test/sqliteTestDb.js';
import {
  InMemoryApprovalGrantRepository,
  InMemoryOutboxRepository,
  InMemoryTOTPRepository,
} from '../repositories.mock.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makeGrantInput(
  overrides: Partial<Parameters<InMemoryApprovalGrantRepository['create']>[0]> = {}
) {
  const now = new Date();
  return {
    id: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    resourceId: crypto.randomUUID(),
    requesterId: 'user-1',
    requesterType: 'DISCORD_USER',
    authKind: 'DISCORD',
    authFamily: 'DISCORD',
    audience: 'purrmission-bot',
    action: 'resource.view',
    targetVersion: 'v1',
    policyVersion: 'p1',
    resolverId: 'owner-1',
    resolverType: 'DISCORD_USER',
    createdAt: now,
    expiresAt: new Date(now.getTime() + HOUR_MS),
    ...overrides,
  };
}

function makeOutboxInput(
  overrides: Partial<Parameters<InMemoryOutboxRepository['create']>[0]> = {}
) {
  return {
    id: crypto.randomUUID(),
    schemaVersion: 1,
    eventType: 'APPROVAL_CALLBACK',
    correlationId: crypto.randomUUID(),
    integrityKeyId: 'k1',
    integrityHash: 'deadbeef',
    payload: { ok: true },
    status: 'PENDING' as const,
    attempts: 0,
    ...overrides,
  };
}

describe('TTL Pruning & Index Hygiene', () => {
  it('prunes expired TOTP link and delegation consents while keeping active ones (SQLite)', async () => {
    const db = createSqliteTestDb('ttl-totp');
    try {
      const now = new Date('2026-12-24T12:00:00.000Z');
      const expiredAt = new Date(now.getTime() - 1000);
      const futureAt = new Date(now.getTime() + HOUR_MS);

      const expiredLink = await db.repositories.totp.createLinkConsent({
        accountId: 'acc-1',
        resourceId: 'res-1',
        ownerDiscordUserId: 'owner-1',
        initiatingResourceOwnerId: 'owner-1',
        accountVersion: 'v1',
        linkPolicyVersion: 'lp1',
        delegationPolicy: { mode: 'EXPLICIT' },
        expiresAt: expiredAt,
      });
      const activeLink = await db.repositories.totp.createLinkConsent({
        accountId: 'acc-1',
        resourceId: 'res-1',
        ownerDiscordUserId: 'owner-1',
        initiatingResourceOwnerId: 'owner-1',
        accountVersion: 'v1',
        linkPolicyVersion: 'lp1',
        delegationPolicy: { mode: 'EXPLICIT' },
        expiresAt: futureAt,
      });

      const expiredDelegation = await db.repositories.totp.createDelegationConsent({
        resourceId: 'res-1',
        totpAccountId: 'acc-1',
        operation: 'CODE',
        requesterId: 'req-1',
        ownerDiscordUserId: 'owner-1',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        accountVersion: 'v1',
        linkVersion: 'lv1',
        maxGrantExpiresAt: expiredAt,
        expiresAt: expiredAt,
      });
      const activeDelegation = await db.repositories.totp.createDelegationConsent({
        resourceId: 'res-1',
        totpAccountId: 'acc-1',
        operation: 'CODE',
        requesterId: 'req-1',
        ownerDiscordUserId: 'owner-1',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        accountVersion: 'v1',
        linkVersion: 'lv1',
        maxGrantExpiresAt: futureAt,
        expiresAt: futureAt,
      });

      const pruned = await db.repositories.totp.pruneExpiredConsents(now);
      assert.deepEqual(pruned, { linkConsents: 1, delegationConsents: 1 });

      assert.equal(await db.repositories.totp.findLinkConsentById(expiredLink.id), null);
      assert.ok(await db.repositories.totp.findLinkConsentById(activeLink.id));
      assert.equal(
        await db.repositories.totp.findDelegationConsentById(expiredDelegation.id),
        null
      );
      assert.ok(await db.repositories.totp.findDelegationConsentById(activeDelegation.id));
    } finally {
      await db.cleanup();
    }
  });

  it('prunes expired and stale consumed ApprovalGrant rows while preserving active & recent consumed grants (SQLite)', async () => {
    const db = createSqliteTestDb('ttl-grants');
    try {
      const now = new Date('2026-12-24T12:00:00.000Z');
      const expired = await db.repositories.approvalGrants.create(
        makeGrantInput({ expiresAt: new Date(now.getTime() - 1000) })
      );
      const oldConsumed = await db.repositories.approvalGrants.create(
        makeGrantInput({
          expiresAt: new Date(now.getTime() + HOUR_MS),
          consumedAt: new Date(now.getTime() - 2 * DAY_MS),
        })
      );
      const recentConsumed = await db.repositories.approvalGrants.create(
        makeGrantInput({
          expiresAt: new Date(now.getTime() + HOUR_MS),
          consumedAt: new Date(now.getTime() - HOUR_MS),
        })
      );
      const activeUnconsumed = await db.repositories.approvalGrants.create(
        makeGrantInput({ expiresAt: new Date(now.getTime() + HOUR_MS) })
      );

      const pruned = await db.repositories.approvalGrants.pruneStaleGrants({
        now,
        consumedRetentionMs: DAY_MS,
      });
      assert.equal(pruned, 2);

      assert.equal(await db.repositories.approvalGrants.findById(expired.id), null);
      assert.equal(await db.repositories.approvalGrants.findById(oldConsumed.id), null);
      assert.ok(await db.repositories.approvalGrants.findById(recentConsumed.id));
      assert.ok(await db.repositories.approvalGrants.findById(activeUnconsumed.id));
    } finally {
      await db.cleanup();
    }
  });

  it('prunes only old terminal OutboxEvent rows (PROCESSED/FAILED) and never active ones (SQLite)', async () => {
    const db = createSqliteTestDb('ttl-outbox');
    try {
      const now = new Date('2026-12-24T12:00:00.000Z');
      const oldDate = new Date(now.getTime() - 45 * DAY_MS);
      const recentDate = new Date(now.getTime() - 5 * DAY_MS);

      const oldProcessed = await db.repositories.outbox.create(
        makeOutboxInput({ status: 'PROCESSED' })
      );
      const oldFailed = await db.repositories.outbox.create(makeOutboxInput({ status: 'FAILED' }));
      const recentProcessed = await db.repositories.outbox.create(
        makeOutboxInput({ status: 'PROCESSED' })
      );
      const oldPending = await db.repositories.outbox.create(
        makeOutboxInput({ status: 'PENDING' })
      );
      const oldInProgress = await db.repositories.outbox.create(
        makeOutboxInput({ status: 'DELIVERY_IN_PROGRESS' })
      );
      const oldPendingAudit = await db.repositories.outbox.create(
        makeOutboxInput({ status: 'DELIVERED_PENDING_AUDIT' })
      );

      const oldIds = [
        oldProcessed.id,
        oldFailed.id,
        oldPending.id,
        oldInProgress.id,
        oldPendingAudit.id,
      ];
      for (const id of oldIds) {
        await db.prisma.$executeRawUnsafe(
          'UPDATE "OutboxEvent" SET "updatedAt" = ? WHERE "id" = ?',
          oldDate.getTime(),
          id
        );
      }
      await db.prisma.$executeRawUnsafe(
        'UPDATE "OutboxEvent" SET "updatedAt" = ? WHERE "id" = ?',
        recentDate.getTime(),
        recentProcessed.id
      );

      const pruned = await db.repositories.outbox.pruneTerminalEvents({
        now,
        retentionMs: 30 * DAY_MS,
      });
      assert.equal(pruned, 2);

      assert.equal(await db.repositories.outbox.findById(oldProcessed.id), null);
      assert.equal(await db.repositories.outbox.findById(oldFailed.id), null);
      assert.ok(await db.repositories.outbox.findById(recentProcessed.id));
      assert.ok(await db.repositories.outbox.findById(oldPending.id));
      assert.ok(await db.repositories.outbox.findById(oldInProgress.id));
      assert.ok(await db.repositories.outbox.findById(oldPendingAudit.id));
    } finally {
      await db.cleanup();
    }
  });

  it('matches TTL pruning behavior in in-memory repositories', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const totp = new InMemoryTOTPRepository();
    await totp.createLinkConsent({
      accountId: 'acc-1',
      resourceId: 'res-1',
      ownerDiscordUserId: 'o1',
      initiatingResourceOwnerId: 'o1',
      accountVersion: 'v1',
      linkPolicyVersion: 'lp1',
      delegationPolicy: { mode: 'EXPLICIT' },
      expiresAt: new Date(now.getTime() - 1000),
    });
    await totp.createDelegationConsent({
      resourceId: 'res-1',
      totpAccountId: 'acc-1',
      operation: 'CODE',
      requesterId: 'r1',
      ownerDiscordUserId: 'o1',
      authFamily: 'DISCORD',
      audience: 'purrmission-bot',
      accountVersion: 'v1',
      linkVersion: 'lv1',
      maxGrantExpiresAt: new Date(now.getTime() + HOUR_MS),
      expiresAt: new Date(now.getTime() + HOUR_MS),
    });
    assert.deepEqual(await totp.pruneExpiredConsents(now), {
      linkConsents: 1,
      delegationConsents: 0,
    });

    const grants = new InMemoryApprovalGrantRepository();
    await grants.create(makeGrantInput({ expiresAt: new Date(now.getTime() - 1000) }));
    await grants.create(makeGrantInput({ expiresAt: new Date(now.getTime() + HOUR_MS) }));
    assert.equal(await grants.pruneStaleGrants({ now }), 1);

    const outbox = new InMemoryOutboxRepository();
    const oldEvent = await outbox.create(makeOutboxInput({ status: 'PROCESSED' }));
    oldEvent.updatedAt = new Date(now.getTime() - 40 * DAY_MS);
    const pendingEvent = await outbox.create(makeOutboxInput({ status: 'PENDING' }));
    pendingEvent.updatedAt = new Date(now.getTime() - 40 * DAY_MS);
    assert.equal(await outbox.pruneTerminalEvents({ now }), 1);
    assert.equal(await outbox.findById(oldEvent.id), null);
    assert.ok(await outbox.findById(pendingEvent.id));
  });

  it('applies index hygiene migration cleanly with redundant indexes dropped and new indexes created', async () => {
    const db = createSqliteTestDb('index-hygiene');
    try {
      const sqlite = new DatabaseSync(db.dbPath, { readOnly: true });
      try {
        const names = (
          sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
            name: string;
          }>
        ).map((row) => row.name);

        for (const dropped of [
          'ResourceField_resourceId_idx',
          'Guardian_resourceId_idx',
          'Environment_projectId_idx',
          'Credential_digest_idx',
          'OutboxEvent_status_idx',
          'CallbackDestination_resourceId_idx',
        ]) {
          assert.equal(
            names.includes(dropped),
            false,
            `Expected redundant index ${dropped} dropped`
          );
        }

        for (const added of [
          'AuditLog_environmentId_idx',
          'AuditLog_principalId_idx',
          'AuditLog_retentionClass_createdAt_idx',
          'AuthSession_status_idx',
          'ApprovalRequest_status_expiresAt_idx',
          'ApprovalRequest_resourceId_status_idx',
          'TOTPLinkConsent_expiresAt_idx',
          'TOTPDelegationConsent_expiresAt_idx',
        ]) {
          assert.equal(names.includes(added), true, `Expected index ${added} created`);
        }
      } finally {
        sqlite.close();
      }
    } finally {
      await db.cleanup();
    }
  });
});
