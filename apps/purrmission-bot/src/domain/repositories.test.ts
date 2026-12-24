import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteTestDb, type SqliteTestDb } from '../test/sqliteTestDb.js';
import { AuditService } from './audit.js';
import { DuplicateError } from './errors.js';
import { decryptValue } from '../infra/crypto.js';
import type { TOTPLinkEnvelope } from './models.js';

describe('Prisma repositories (real migrated SQLite)', () => {
  let db: SqliteTestDb;

  beforeEach(() => {
    db = createSqliteTestDb('repos');
  });

  afterEach(async () => {
    await db.cleanup();
  });

  describe('PrismaResourceRepository & PrismaGuardianRepository', () => {
    it('creates, updates totpDelegationEnvelope (value vs explicit null vs omitted), and reads metadata', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-env',
        name: 'prod-secrets',
        mode: 'ONE_OF_N',
      });
      const initialLinkVersion = resource.totpLinkVersion;

      const totp = await db.repositories.totp.create({
        ownerDiscordUserId: 'totp-owner-1',
        accountName: 'prod-otp',
        secret: 'JBSWY3DPEHPK3PXP',
      });

      const envelope: TOTPLinkEnvelope = {
        schemaVersion: 1,
        consentId: 'consent-1',
        resourceId: resource.id,
        initiatingResourceOwnerId: 'owner-1',
        delegationPolicy: {
          allowDelegation: true,
          allowedOperations: ['totp.code.read'],
          allowedAuthFamilies: ['DISCORD'],
          allowedAudiences: ['purrmission-bot'],
          maxGrantTtlSeconds: 300,
        },
        accountOwnerDiscordUserId: 'totp-owner-1',
        accountVersion: totp.version,
        linkPolicyVersion: 'policy-v1',
        createdAt: '2026-08-01T00:00:00.000Z',
      };

      const linked = await db.repositories.resources.update(resource.id, {
        totpAccountId: totp.id,
        totpDelegationEnvelope: envelope,
      });
      assert.equal(linked.totpAccountId, totp.id);
      assert.deepEqual(linked.totpDelegationEnvelope, envelope);
      assert.notEqual(linked.totpLinkVersion, initialLinkVersion);

      // Omitting totpDelegationEnvelope preserves existing envelope
      const versionBump = await db.repositories.resources.update(resource.id, {
        version: 'res-v2',
      });
      assert.equal(versionBump.version, 'res-v2');
      assert.deepEqual(versionBump.totpDelegationEnvelope, envelope);

      // Explicit null clears totpDelegationEnvelope to SQL NULL
      const unlinked = await db.repositories.resources.update(resource.id, {
        totpAccountId: null,
        totpDelegationEnvelope: null,
      });
      assert.equal(unlinked.totpAccountId, undefined);
      assert.equal(unlinked.totpDelegationEnvelope, undefined);
      const rawRow = await db.prisma.resource.findUnique({ where: { id: resource.id } });
      assert.equal(rawRow?.totpDelegationEnvelope, null);

      // Metadata queries return projection
      const meta = await db.repositories.resources.findMetadataById(resource.id);
      assert.equal(meta?.name, 'prod-secrets');
      const many = await db.repositories.resources.findMetadataManyByIds([resource.id, 'missing']);
      assert.deepEqual(
        many.map((r) => r.id),
        [resource.id]
      );
    });

    it('manages guardians and rotates parent resource version on add/remove', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-guard',
        name: 'guarded',
        mode: 'ONE_OF_N',
      });
      const v1 = resource.version;

      const added = await db.repositories.guardians.add({
        resourceId: resource.id,
        discordUserId: 'guard-1',
        role: 'GUARDIAN',
      });
      assert.equal(added.role, 'GUARDIAN');
      const afterAdd = await db.repositories.resources.findById(resource.id);
      assert.notEqual(afterAdd?.version, v1);

      assert.equal((await db.repositories.guardians.list(resource.id)).length, 1);
      assert.equal((await db.repositories.guardians.findByUserId('guard-1')).length, 1);
      assert.equal(
        (await db.repositories.guardians.findByResourceAndUser(resource.id, 'guard-1'))?.id,
        added.id
      );

      // Duplicate (resourceId, discordUserId) fails with P2002
      await assert.rejects(
        () =>
          db.repositories.guardians.add({
            resourceId: resource.id,
            discordUserId: 'guard-1',
            role: 'OWNER',
          }),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002'
      );

      const v2 = afterAdd?.version;
      await db.repositories.guardians.remove(resource.id, 'guard-1');
      assert.equal((await db.repositories.guardians.findByResourceId(resource.id)).length, 0);
      assert.notEqual((await db.repositories.resources.findById(resource.id))?.version, v2);
    });
  });

  describe('PrismaResourceFieldRepository & PrismaTOTPRepository encryption at rest', () => {
    it('encrypts ResourceField.value at rest, decrypts on read, and handles P2002/P2025', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-fields',
        name: 'fields-res',
        mode: 'ONE_OF_N',
      });

      const created = await db.repositories.resourceFields.create({
        resourceId: resource.id,
        name: 'API_KEY',
        value: 'super-secret-plaintext',
      });

      // Raw DB row must store AES-GCM ciphertext, never plaintext
      const raw = await db.prisma.resourceField.findUnique({ where: { id: created.id } });
      assert.ok(raw);
      assert.ok(raw.value.startsWith('v1:'));
      assert.notEqual(raw.value, 'super-secret-plaintext');
      assert.equal(raw.value.includes('super-secret-plaintext'), false);
      assert.equal(decryptValue(raw.value), 'super-secret-plaintext');

      // Domain read decrypts properly
      const found = await db.repositories.resourceFields.findByResourceAndName(
        resource.id,
        'API_KEY'
      );
      assert.equal(found?.value, 'super-secret-plaintext');

      // Duplicate field name throws P2002
      await assert.rejects(
        () =>
          db.repositories.resourceFields.create({
            resourceId: resource.id,
            name: 'API_KEY',
            value: 'dup',
          }),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002'
      );

      // Update re-encrypts & rotates field and resource versions
      const updated = await db.repositories.resourceFields.update(created.id, 'rotated-secret');
      assert.equal(updated.value, 'rotated-secret');
      assert.notEqual(updated.version, created.version);
      const rawUpdated = await db.prisma.resourceField.findUnique({ where: { id: created.id } });
      assert.ok(rawUpdated && rawUpdated.value.startsWith('v1:'));
      assert.equal(rawUpdated.value.includes('rotated-secret'), false);

      // Metadata query never exposes value
      const metaList = await db.repositories.resourceFields.findMetadataByResourceId(resource.id);
      assert.equal(metaList.length, 1);
      assert.equal('value' in metaList[0], false);

      // Delete removes row and is idempotent on missing id (P2025 tolerance)
      await db.repositories.resourceFields.delete(created.id);
      assert.equal(await db.repositories.resourceFields.findById(created.id), null);
      await db.repositories.resourceFields.delete('non-existent-field-id');
    });

    it('encrypts TOTPAccount.secret and TOTPAccount.backupKey at rest and handles P2025 on delete', async () => {
      const account = await db.repositories.totp.create({
        ownerDiscordUserId: 'user-totp',
        accountName: 'github',
        issuer: 'GitHub',
        secret: 'JBSWY3DPEHPK3PXP',
        backupKey: 'RECOVERY-CODE-9999',
      });

      const raw = await db.prisma.tOTPAccount.findUnique({ where: { id: account.id } });
      assert.ok(raw);
      assert.ok(raw.secret.startsWith('v1:'));
      assert.equal(raw.secret.includes('JBSWY3DPEHPK3PXP'), false);
      assert.ok(raw.backupKey?.startsWith('v1:'));
      assert.equal(raw.backupKey.includes('RECOVERY-CODE-9999'), false);
      assert.equal(decryptValue(raw.secret), 'JBSWY3DPEHPK3PXP');
      assert.equal(decryptValue(raw.backupKey), 'RECOVERY-CODE-9999');

      // Domain read decrypts
      const fetched = await db.repositories.totp.findById(account.id);
      assert.equal(fetched?.secret, 'JBSWY3DPEHPK3PXP');
      assert.equal(fetched?.backupKey, 'RECOVERY-CODE-9999');

      // updateBackupKey encrypts at rest and returns metadata only
      const meta = await db.repositories.totp.updateBackupKey(account.id, 'NEW-BACKUP-5555');
      assert.equal('secret' in meta, false);
      assert.equal('backupKey' in meta, false);
      const rawAfter = await db.prisma.tOTPAccount.findUnique({ where: { id: account.id } });
      assert.ok(rawAfter?.backupKey?.startsWith('v1:'));
      assert.equal(decryptValue(rawAfter.backupKey), 'NEW-BACKUP-5555');

      // Delete works and ignores missing rows (P2025)
      await db.repositories.totp.deleteById(account.id);
      assert.equal(await db.repositories.totp.findById(account.id), null);
      await db.repositories.totp.deleteById('does-not-exist');
    });

    it('forwards tx client for TOTP delegation consent and ResourceField lookups', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-tx',
        name: 'tx-res',
        mode: 'ONE_OF_N',
      });
      const totp = await db.repositories.totp.create({
        ownerDiscordUserId: 'totp-owner',
        accountName: 'tx-otp',
        secret: 'JBSWY3DPEHPK3PXP',
      });

      await db.repositories.transaction(async (tx) => {
        const consent = await db.repositories.totp.createDelegationConsent(
          {
            resourceId: resource.id,
            totpAccountId: totp.id,
            operation: 'totp.code.read',
            requesterId: 'req-user',
            ownerDiscordUserId: 'totp-owner',
            authFamily: 'DISCORD',
            audience: 'purrmission-bot',
            accountVersion: totp.version,
            linkVersion: resource.totpLinkVersion,
            maxGrantExpiresAt: new Date(Date.now() + 300_000),
            expiresAt: new Date(Date.now() + 300_000),
          },
          tx
        );
        const insideTx = await db.repositories.totp.findDelegationConsentById(consent.id, tx);
        assert.equal(insideTx?.id, consent.id);

        await db.repositories.resourceFields.create(
          { resourceId: resource.id, name: 'TX_KEY', value: 'tx-secret' },
          tx
        );
        const fieldInsideTx = await db.repositories.resourceFields.findByResourceAndName(
          resource.id,
          'TX_KEY',
          tx
        );
        assert.equal(fieldInsideTx?.value, 'tx-secret');
        const metaInsideTx = await db.repositories.resourceFields.findMetadataByResourceAndName(
          resource.id,
          'TX_KEY',
          tx
        );
        assert.equal(metaInsideTx?.name, 'TX_KEY');
      });
    });
  });

  describe('PrismaProjectRepository (projects, environments, membership CRUD)', () => {
    it('supports full project membership CRUD, role upsert on P2002, idempotent P2025 remove, and duplicate env error', async () => {
      const ownerId = 'owner-proj';
      const readerId = 'reader-1';
      const writerId = 'writer-1';

      const project = await db.repositories.projects.createProject({
        name: 'Alpha',
        description: 'Main project',
        ownerId,
      });
      const initialPolicyVersion = project.policyVersion;

      // Environment creation + P2002 mapped to DuplicateError
      const resource = await db.repositories.resources.create({
        id: 'res-alpha-prod',
        name: 'Alpha:Prod',
        mode: 'ONE_OF_N',
      });
      const env = await db.repositories.projects.createEnvironment({
        name: 'Prod',
        slug: 'prod',
        projectId: project.id,
        resourceId: resource.id,
      });
      assert.equal(env.resourceId, resource.id);
      assert.equal(
        (await db.repositories.projects.findEnvironmentByResourceId(resource.id))?.id,
        env.id
      );
      assert.equal(
        (await db.repositories.projects.findEnvironment(project.id, 'prod'))?.id,
        env.id
      );
      assert.equal(
        (await db.repositories.projects.getEnvironmentById(project.id, env.id))?.id,
        env.id
      );
      await assert.rejects(
        () =>
          db.repositories.projects.createEnvironment({
            name: 'Prod Dup',
            slug: 'prod',
            projectId: project.id,
          }),
        DuplicateError
      );

      // Default role is READER
      const member = await db.repositories.projects.addMember({
        projectId: project.id,
        userId: readerId,
        addedBy: ownerId,
      });
      assert.equal(member.role, 'READER');
      assert.equal(await db.repositories.projects.getMemberRole(project.id, readerId), 'READER');
      assert.notEqual(
        (await db.repositories.projects.findById(project.id))?.policyVersion,
        initialPolicyVersion
      );

      // Explicit WRITER
      const writer = await db.repositories.projects.addMember({
        projectId: project.id,
        userId: writerId,
        role: 'WRITER',
        addedBy: ownerId,
      });
      assert.equal(writer.role, 'WRITER');

      // Re-adding upgrades role (P2002 upsert path) and rotates policyVersion
      const vBeforeUpgrade = (await db.repositories.projects.findById(project.id))?.policyVersion;
      const upgraded = await db.repositories.projects.addMember({
        projectId: project.id,
        userId: readerId,
        role: 'WRITER',
        addedBy: ownerId,
      });
      assert.equal(upgraded.role, 'WRITER');
      assert.equal(await db.repositories.projects.getMemberRole(project.id, readerId), 'WRITER');
      assert.notEqual(
        (await db.repositories.projects.findById(project.id))?.policyVersion,
        vBeforeUpgrade
      );

      // List members & memberships by user
      assert.equal((await db.repositories.projects.listMembers(project.id)).length, 2);
      assert.equal((await db.repositories.projects.listMembershipsByUser(readerId)).length, 1);
      assert.equal(
        await db.repositories.projects.getMemberRole(project.id, 'non-existent-user'),
        null
      );

      // Remove member + idempotent P2025 remove
      await db.repositories.projects.removeMember(project.id, readerId);
      assert.equal(await db.repositories.projects.getMemberRole(project.id, readerId), null);
      assert.equal((await db.repositories.projects.listMembers(project.id)).length, 1);
      await db.repositories.projects.removeMember(project.id, 'never-existed');
    });
  });

  describe('PrismaApprovalRequestRepository & PrismaApprovalGrantRepository atomic races', () => {
    it('maps requests/grants and enforces exactly-one winner on concurrent decision & grant consume', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-race',
        name: 'race-res',
        mode: 'ONE_OF_N',
      });
      const expiresAt = new Date(Date.now() + 60_000);
      const req = await db.repositories.approvalRequests.create({
        id: 'req-race',
        resourceId: resource.id,
        status: 'PENDING',
        context: { reason: 'deploy' },
        requesterId: 'user-1',
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'SECRET',
        targetId: 'field-1',
        targetKey: 'API_KEY',
        canonicalKeySet: ['API_KEY'],
        canonicalKeyDigest: 'digest-1',
        targetVersion: 'field-v1',
        policyVersion: 'policy-v1',
        reason: 'deploy',
        constraints: { singleUse: true },
        idempotencyKey: 'idem-race',
        payloadDigest: 'payload-1',
        deliveryState: 'PENDING',
        expiresAt,
      });

      const foundPending = await db.repositories.approvalRequests.findPending(
        resource.id,
        'user-1',
        'secret.value.read',
        'API_KEY'
      );
      assert.equal(foundPending?.id, req.id);
      assert.deepEqual(foundPending?.constraints, { singleUse: true });
      assert.deepEqual(foundPending?.canonicalKeySet, ['API_KEY']);

      // Atomic transitionDecision race
      const decisionResults = await Promise.all([
        db.repositories.approvalRequests.transitionDecision(req.id, 'APPROVED', 'guardian-1'),
        db.repositories.approvalRequests.transitionDecision(req.id, 'DENIED', 'guardian-2'),
        db.repositories.approvalRequests.transitionDecision(req.id, 'APPROVED', 'guardian-3'),
      ]);
      assert.equal(decisionResults.filter(Boolean).length, 1);

      const grant = await db.repositories.approvalGrants.create({
        id: 'grant-race',
        requestId: req.id,
        resourceId: resource.id,
        requesterId: 'user-1',
        requesterType: 'DISCORD_USER',
        authKind: 'DISCORD',
        authFamily: 'DISCORD',
        audience: 'purrmission-bot',
        action: 'secret.value.read',
        targetType: 'SECRET',
        targetId: 'field-1',
        targetKey: 'API_KEY',
        canonicalKeySet: ['API_KEY'],
        canonicalKeyDigest: 'digest-1',
        targetVersion: 'field-v1',
        policyVersion: 'policy-v1',
        constraints: { singleUse: true },
        resolverId: 'guardian-1',
        resolverType: 'DISCORD_USER',
        resolverEvidence: { channelId: 'chan-1' },
        expiresAt,
      });
      assert.equal((await db.repositories.approvalGrants.findById(grant.id))?.id, grant.id);
      assert.equal(
        (
          await db.repositories.approvalGrants.findActiveUnconsumed(
            resource.id,
            'user-1',
            'secret.value.read',
            'API_KEY'
          )
        )?.id,
        grant.id
      );

      // Atomic consume race: exactly one caller must succeed
      const consumeResults = await Promise.all(
        Array.from({ length: 6 }, () => db.repositories.approvalGrants.consume(grant.id))
      );
      assert.equal(consumeResults.filter(Boolean).length, 1);
      assert.equal(await db.repositories.approvalGrants.consume(grant.id), false);
    });
  });

  describe('PrismaOutboxRepository atomic claiming', () => {
    it('claims pending events exclusively across concurrent workers and releases/marks status', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-outbox',
        name: 'outbox-res',
        mode: 'ONE_OF_N',
      });
      const event = await db.repositories.outbox.create({
        id: 'evt-1',
        schemaVersion: 1,
        eventType: 'APPROVAL_REQUEST_CREATED',
        resourceId: resource.id,
        correlationId: 'corr-1',
        integrityKeyId: 'outbox-v1',
        integrityHash: 'hash-1',
        payload: { requestId: 'req-1' },
        status: 'PENDING',
        attempts: 0,
      });

      const [workerA, workerB] = await Promise.all([
        db.repositories.outbox.claimEvents('worker-a', 10, 30_000),
        db.repositories.outbox.claimEvents('worker-b', 10, 30_000),
      ]);
      const totalClaimed = [...workerA, ...workerB];
      assert.equal(totalClaimed.length, 1);
      assert.equal(totalClaimed[0].id, event.id);

      await db.repositories.outbox.releaseClaim(event.id, new Date(Date.now() - 1_000), 'RETRY', 1);
      const released = await db.repositories.outbox.findById(event.id);
      assert.equal(released?.status, 'PENDING');
      assert.equal(released?.attempts, 1);

      await db.repositories.outbox.markProcessed(event.id, 2);
      assert.equal((await db.repositories.outbox.findById(event.id))?.status, 'PROCESSED');
    });
  });

  describe('PrismaAuthRepository, PrismaCredentialRepository, PrismaCallbackDestinationRepository', () => {
    it('covers device auth sessions, atomic transitions, attempt caps, and cleanup', async () => {
      const session = await db.repositories.auth.createSession({
        deviceCode: 'dev-code-1',
        userCode: 'USER-CODE-1',
        expiresAt: new Date(Date.now() + 60_000),
      });
      assert.equal(
        (await db.repositories.auth.findSessionByDeviceCode('dev-code-1'))?.id,
        session.id
      );
      assert.equal(
        (await db.repositories.auth.findSessionByUserCode('USER-CODE-1'))?.id,
        session.id
      );

      assert.equal(
        await db.repositories.auth.incrementSessionAttempts(session.id, 'APPROVAL', 2),
        true
      );
      assert.equal(
        await db.repositories.auth.incrementSessionAttempts(session.id, 'APPROVAL', 2),
        true
      );
      assert.equal(
        await db.repositories.auth.incrementSessionAttempts(session.id, 'APPROVAL', 2),
        false
      );

      const transitions = await Promise.all([
        db.repositories.auth.transitionSessionStatus(session.id, 'PENDING', 'APPROVED', 'u-1'),
        db.repositories.auth.transitionSessionStatus(session.id, 'PENDING', 'DENIED', 'u-2'),
      ]);
      assert.equal(transitions.filter(Boolean).length, 1);

      await db.repositories.auth.createSession({
        deviceCode: 'expired-dev',
        userCode: 'EXP-CODE',
        expiresAt: new Date(Date.now() - 60_000),
      });
      assert.equal(await db.repositories.auth.deleteExpiredSessions(), 1);
    });

    it('covers credential CRUD, digest rotation, revocation, and unique digest P2002', async () => {
      const cred = await db.repositories.credentials.create({
        type: 'PAWTHY_TOKEN',
        subjectId: 'user-1',
        name: 'laptop',
        digest: 'digest-unique-1',
        digestKeyId: 'k1',
        prefix: 'pwt_abc',
        scopes: ['secret.value.read'],
        audience: 'cli',
        targetType: 'ACCOUNT',
        targetId: 'user-1',
      });
      assert.equal(
        (await db.repositories.credentials.findByDigest('digest-unique-1'))?.id,
        cred.id
      );
      assert.equal((await db.repositories.credentials.findBySubject('user-1')).length, 1);
      assert.equal((await db.repositories.credentials.findByTarget('ACCOUNT', 'user-1')).length, 1);

      await assert.rejects(
        () =>
          db.repositories.credentials.create({
            type: 'PAWTHY_TOKEN',
            subjectId: 'user-2',
            name: 'dup',
            digest: 'digest-unique-1',
            digestKeyId: 'k1',
            prefix: 'pwt_dup',
            scopes: [],
            audience: 'cli',
            targetType: 'ACCOUNT',
            targetId: 'user-2',
          }),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002'
      );

      await db.repositories.credentials.updateDigest(cred.id, 'digest-rotated', 'k2');
      await db.repositories.credentials.updateLastUsed(cred.id);
      await db.repositories.credentials.revoke(cred.id, 'rotated out');
      const revoked = await db.repositories.credentials.findById(cred.id);
      assert.equal(revoked?.digest, 'digest-rotated');
      assert.ok(revoked?.lastUsedAt);
      assert.ok(revoked?.revokedAt);
      assert.equal(revoked?.revokedReason, 'rotated out');
    });

    it('covers callback destination CRUD, metadata projection, verification clear, and secret rotation', async () => {
      const resource = await db.repositories.resources.create({
        id: 'res-cb',
        name: 'cb-res',
        mode: 'ONE_OF_N',
      });
      const project = await db.repositories.projects.createProject({
        name: 'cb-proj',
        ownerId: 'owner-cb',
      });

      const dest = await db.repositories.callbackDestinations.create({
        resourceId: resource.id,
        projectId: project.id,
        name: 'Prod Webhook',
        url: 'https://example.com/hook',
        keyId: 'cb-k1',
        encryptedSecret: 'v1:enc-secret',
        verificationToken: 'tok-123',
        verificationChallengeExpiresAt: new Date(Date.now() + 60_000),
      });
      assert.equal(dest.status, 'PENDING_VERIFICATION');
      assert.equal(
        (await db.repositories.callbackDestinations.findByResourceId(resource.id)).length,
        1
      );
      assert.equal(
        (await db.repositories.callbackDestinations.findByProjectId(project.id)).length,
        1
      );

      const meta = await db.repositories.callbackDestinations.findMetadataById(dest.id);
      assert.ok(meta);
      assert.equal('encryptedSecret' in meta, false);

      await db.repositories.callbackDestinations.updateStatus(dest.id, 'ACTIVE', new Date());
      const verified = await db.repositories.callbackDestinations.findById(dest.id);
      assert.equal(verified?.status, 'ACTIVE');
      assert.equal(verified?.verificationToken, null);

      await db.repositories.callbackDestinations.rotateSecret(dest.id, 'cb-k2', 'v1:enc-secret-2');
      const rotated = await db.repositories.callbackDestinations.findById(dest.id);
      assert.equal(rotated?.keyId, 'cb-k2');
      assert.equal(rotated?.encryptedSecret, 'v1:enc-secret-2');

      await db.repositories.callbackDestinations.delete(dest.id);
      assert.equal(await db.repositories.callbackDestinations.findById(dest.id), null);
    });
  });

  describe('PrismaAuditRepository.findByScope(SUBJECT) & transaction rollback', () => {
    it('matches and pseudonymizes payload-only subject identifiers while skipping unrelated rows', async () => {
      const securityConfig = {
        auditIntegrityKey: Buffer.alloc(32, 0x41),
        auditIntegrityKeyId: 'audit-test-v1',
        outboxIntegrityKey: Buffer.alloc(32, 0x42),
        outboxIntegrityKeyId: 'outbox-test-v1',
        retentionDays: 365,
        checkpointInterval: 1000,
      };
      const auditService = new AuditService({ repositories: db.repositories }, securityConfig);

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

      const matchedBefore = await db.repositories.audit.findByScope({
        type: 'SUBJECT',
        id: 'payload-only-user-42',
      });
      assert.equal(matchedBefore.length, 1);
      assert.equal(matchedBefore[0].projectId, 'proj-1');

      const keyNameMatches = await db.repositories.audit.findByScope({
        type: 'SUBJECT',
        id: 'memberUserId',
      });
      assert.equal(keyNameMatches.length, 0);

      const pseudonymizedCount = await auditService.pseudonymizeSubject('payload-only-user-42');
      assert.equal(pseudonymizedCount, 1);

      const matchedAfter = await db.repositories.audit.findByScope({
        type: 'SUBJECT',
        id: 'payload-only-user-42',
      });
      assert.equal(matchedAfter.length, 0);

      const persistedRows = await db.repositories.audit.findThrough?.(
        new Date(Date.now() + 60_000)
      );
      assert.ok(persistedRows);
      assert.equal(JSON.stringify(persistedRows).includes('payload-only-user-42'), false);
      assert.ok(persistedRows.every((row) => auditService.verifyIntegrity(row)));
    });

    it('rolls back all writes when a transaction callback throws', async () => {
      await assert.rejects(
        () =>
          db.repositories.transaction(async (tx) => {
            await db.repositories.resources.create(
              { id: 'res-rollback', name: 'should-not-persist', mode: 'ONE_OF_N' },
              tx
            );
            await db.repositories.projects.createProject(
              { name: 'rollback-proj', ownerId: 'owner-rb' },
              tx
            );
            throw new Error('Force rollback');
          }),
        /Force rollback/
      );

      assert.equal(await db.repositories.resources.findById('res-rollback'), null);
      assert.deepEqual(await db.repositories.projects.listProjectsByOwner('owner-rb'), []);
    });
  });
});
