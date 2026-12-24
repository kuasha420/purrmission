import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import { ForbiddenError } from './auth.js';
import { AuditService } from './audit.js';
import type { Principal } from './models.js';
import { createDiscordPrincipal } from './principal.js';
import { ProjectService } from './project.js';
import { createInMemoryRepositories } from './repositories.mock.js';
import { ApprovalService, ResourceService, type ServiceDependencies } from './services.js';
import { parseTOTPDelegationPolicy } from './totp_custody.js';

describe('TOTP custody boundaries', () => {
  let repos: ReturnType<typeof createInMemoryRepositories>;
  let audit: AuditService;
  let resourceService: ResourceService;
  let projectService: ProjectService;

  beforeEach(() => {
    repos = createInMemoryRepositories();
    audit = new AuditService({ repositories: repos });
    const deps: ServiceDependencies = { repositories: repos, audit };
    deps.approval = new ApprovalService(deps);
    resourceService = new ResourceService(deps);
    projectService = new ProjectService(repos.projects, resourceService, audit, repos.transaction);
  });

  it('defaults malformed, incomplete, and unrecognized delegation policy to deny', () => {
    for (const policy of [
      null,
      {},
      { allowDelegation: true },
      {
        allowDelegation: true,
        allowedOperations: ['totp.code.read'],
        allowedAuthFamilies: ['DISCORD'],
        allowedAudiences: ['discord'],
        maxGrantTtlSeconds: 60,
        futureAuthority: true,
      },
    ]) {
      assert.equal(parseTOTPDelegationPolicy(policy).allowDelegation, false);
    }
  });

  async function createOwnedResource(ownerId: string): Promise<string> {
    const principal = createDiscordPrincipal(ownerId);
    const project = await projectService.createProject({ name: 'Project', ownerId }, principal);
    const environment = await projectService.createEnvironment(
      {
        projectId: project.id,
        name: 'Production',
        slug: 'prod',
      },
      principal
    );
    assert.ok(environment.resourceId);
    return environment.resourceId;
  }

  it('keeps personal account lookup and recovery custody owner-scoped', async () => {
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Personal Bank',
      secret: 'JBSWY3DPEHPK3PXP',
      backupKey: 'RECOVERY',
    });
    assert.equal(
      (await repos.totp.findMetadataByOwnerAndName('seed-owner', account.accountName))?.id,
      account.id
    );
    assert.equal(
      await repos.totp.findMetadataByOwnerAndName('stranger', account.accountName),
      null
    );
    assert.equal(
      await resourceService.revealTOTPRecoveryKey(account.id, createDiscordPrincipal('seed-owner')),
      'RECOVERY'
    );
    await assert.rejects(
      resourceService.revealTOTPRecoveryKey(account.id, createDiscordPrincipal('stranger')),
      /Only the personal owner/
    );
  });

  it('links cross-owner custody only with an exact one-time seed-version consent', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal('resource-owner'),
      consent.id
    );
    assert.ok((await repos.totp.findLinkConsentById(consent.id))?.usedAt);
    assert.equal((await repos.resources.findById(resourceId))?.totpAccountId, account.id);
    await assert.rejects(
      resourceService.linkTOTPAccount(
        resourceId,
        account.id,
        createDiscordPrincipal('resource-owner'),
        consent.id
      )
    );
  });

  it('refuses link consent for a caller-supplied non-owner initiator', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Bound initiator',
      secret: 'JBSWY3DPEHPK3PXP',
    });

    await assert.rejects(
      resourceService.createTOTPLinkConsent(
        account.id,
        resourceId,
        createDiscordPrincipal('seed-owner'),
        'not-the-resource-owner',
        {}
      ),
      /must name a current Resource or Project owner/
    );
  });

  it('denies forged delegation-consent creation', async () => {
    await assert.rejects(
      resourceService.createTOTPDelegationConsent(
        {
          resourceId: 'resource-id',
          requesterId: 'forged-requester',
          operation: 'totp.code.read',
          authFamily: 'DISCORD',
          audience: 'discord',
        },
        createDiscordPrincipal('stranger')
      ),
      /Resource not found/i
    );
  });

  it('invalidates an unused link consent when the seed rotates', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Rotating',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      {}
    );
    await repos.totp.update({ ...account, secret: 'KRSXG5DSNFXGOIDB' });
    await assert.rejects(
      resourceService.linkTOTPAccount(
        resourceId,
        account.id,
        createDiscordPrincipal('resource-owner'),
        consent.id
      ),
      /already linked|stale\/used/i
    );
    assert.equal((await repos.totp.findLinkConsentById(consent.id))?.usedAt, null);
  });

  it('allows exactly one concurrent link-consent claimant', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'One winner',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      {}
    );
    const attempts = await Promise.allSettled([
      resourceService.linkTOTPAccount(
        resourceId,
        account.id,
        createDiscordPrincipal('resource-owner'),
        consent.id
      ),
      resourceService.linkTOTPAccount(
        resourceId,
        account.id,
        createDiscordPrincipal('resource-owner'),
        consent.id
      ),
    ]);
    assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(attempts.filter(({ status }) => status === 'rejected').length, 1);
  });

  it('creates exact short-lived delegation consent only under an allowlisted link policy', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Delegable',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      {
        allowDelegation: true,
        allowedOperations: ['totp.code.read'],
        allowedAuthFamilies: ['DISCORD'],
        allowedAudiences: ['discord-dashboard'],
        maxGrantTtlSeconds: 120,
      }
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal('resource-owner'),
      consent.id
    );
    const delegated = await resourceService.createTOTPDelegationConsent(
      {
        resourceId,
        requesterId: 'requester',
        operation: 'totp.code.read',
        authFamily: 'DISCORD',
        audience: 'discord-dashboard',
      },
      createDiscordPrincipal('seed-owner')
    );
    assert.equal(delegated.ownerDiscordUserId, 'seed-owner');
    assert.equal(delegated.audience, 'discord-dashboard');
    assert.ok(delegated.maxGrantExpiresAt <= delegated.expiresAt);
    assert.ok(delegated.maxGrantExpiresAt.getTime() - delegated.createdAt.getTime() <= 120_000);
    await assert.rejects(
      resourceService.createTOTPDelegationConsent(
        {
          resourceId,
          requesterId: 'requester',
          operation: 'totp.code.read',
          authFamily: 'DISCORD',
          audience: 'wrong-audience',
        },
        createDiscordPrincipal('seed-owner')
      ),
      /does not permit/
    );
    const claims = await Promise.all([
      repos.totp.consumeDelegationConsent({
        ...delegated,
        grantExpiresAt: delegated.maxGrantExpiresAt,
      }),
      repos.totp.consumeDelegationConsent({
        ...delegated,
        grantExpiresAt: delegated.maxGrantExpiresAt,
      }),
    ]);
    assert.deepEqual(claims.sort(), [false, true]);
  });

  it('gives Writer, Reader, Guardian, and Requester no direct code or link authority', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const environment = await repos.projects.findEnvironmentByResourceId(resourceId);
    assert.ok(environment);
    await repos.projects.addMember({
      projectId: environment.projectId,
      userId: 'writer',
      role: 'WRITER',
      addedBy: 'resource-owner',
    });
    await repos.projects.addMember({
      projectId: environment.projectId,
      userId: 'reader',
      role: 'READER',
      addedBy: 'resource-owner',
    });
    await repos.guardians.add({ resourceId, discordUserId: 'guardian', role: 'GUARDIAN' });
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Restricted',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const linkConsent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal('resource-owner'),
      linkConsent.id
    );
    for (const subject of ['writer', 'reader', 'guardian', 'requester']) {
      await assert.rejects(
        resourceService.revealTOTPCode(resourceId, createDiscordPrincipal(subject)),
        subject === 'requester'
          ? /Resource not found/i
          : /requires a valid, unconsumed approval grant/i
      );
      await assert.rejects(
        resourceService.linkTOTPAccount(
          resourceId,
          account.id,
          createDiscordPrincipal(subject),
          crypto.randomUUID()
        )
      );
    }
  });

  it('enforces two-phase QUEUED -> SUCCESS/FAILURE pre-decryption auditing for all TOTP reveals (P1-6)', async () => {
    const ownerId = 'totp-audit-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Audited Seed',
      secret: 'JBSWY3DPEHPK3PXP',
      backupKey: 'RECOVERY-XYZ-999',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal(ownerId),
      ownerId,
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal(ownerId),
      consent.id
    );

    const ownerPrincipal = createDiscordPrincipal(ownerId);

    // 1. Success order: QUEUED before findById, then SUCCESS
    const order: string[] = [];
    const origFindById = repos.totp.findById.bind(repos.totp);
    const origAuditLog = audit.log.bind(audit);
    repos.totp.findById = async (id) => {
      order.push(`findById:${id}`);
      return origFindById(id);
    };
    audit.log = (async (event, tx) => {
      if (
        event.eventType === 'TOTP_CODE_REVEAL' ||
        event.eventType === 'TOTP_PERSONAL_CODE_REVEAL' ||
        event.eventType === 'TOTP_RECOVERY_REVEAL'
      ) {
        order.push(`${event.eventType}:${event.outcomeCode}`);
      }
      return origAuditLog(event, tx);
    }) as typeof audit.log;

    const linkedCode = await resourceService.revealTOTPCode(resourceId, ownerPrincipal);
    assert.match(linkedCode, /^\d{6}$/);
    const personalCode = await resourceService.revealPersonalTOTPCode(account.id, ownerPrincipal);
    assert.match(personalCode, /^\d{6}$/);
    const recovery = await resourceService.revealTOTPRecoveryKey(account.id, ownerPrincipal);
    assert.equal(recovery, 'RECOVERY-XYZ-999');

    assert.deepEqual(order, [
      'TOTP_CODE_REVEAL:QUEUED',
      `findById:${account.id}`,
      'TOTP_CODE_REVEAL:SUCCESS',
      'TOTP_PERSONAL_CODE_REVEAL:QUEUED',
      `findById:${account.id}`,
      'TOTP_PERSONAL_CODE_REVEAL:SUCCESS',
      'TOTP_RECOVERY_REVEAL:QUEUED',
      `findById:${account.id}`,
      'TOTP_RECOVERY_REVEAL:SUCCESS',
    ]);

    // 2. Decryption failure records QUEUED -> FAILURE (never SUCCESS)
    order.length = 0;
    repos.totp.findById = async () => {
      order.push('findById:throw');
      throw new Error('decrypt boom');
    };
    await assert.rejects(
      resourceService.revealTOTPCode(resourceId, ownerPrincipal),
      /decrypt boom/
    );
    await assert.rejects(
      resourceService.revealPersonalTOTPCode(account.id, ownerPrincipal),
      /decrypt boom/
    );
    await assert.rejects(
      resourceService.revealTOTPRecoveryKey(account.id, ownerPrincipal),
      /decrypt boom/
    );
    assert.deepEqual(order, [
      'TOTP_CODE_REVEAL:QUEUED',
      'findById:throw',
      'TOTP_CODE_REVEAL:FAILURE',
      'TOTP_PERSONAL_CODE_REVEAL:QUEUED',
      'findById:throw',
      'TOTP_PERSONAL_CODE_REVEAL:FAILURE',
      'TOTP_RECOVERY_REVEAL:QUEUED',
      'findById:throw',
      'TOTP_RECOVERY_REVEAL:FAILURE',
    ]);

    // 3. Fail-closed when QUEUED audit fails: findById is NEVER called
    let decryptedAfterAuditFail = false;
    repos.totp.findById = async (id) => {
      decryptedAfterAuditFail = true;
      return origFindById(id);
    };
    audit.log = (async () => {
      throw new Error('audit offline');
    }) as typeof audit.log;
    await assert.rejects(
      resourceService.revealTOTPCode(resourceId, ownerPrincipal),
      /audit offline/
    );
    await assert.rejects(
      resourceService.revealPersonalTOTPCode(account.id, ownerPrincipal),
      /audit offline/
    );
    await assert.rejects(
      resourceService.revealTOTPRecoveryKey(account.id, ownerPrincipal),
      /audit offline/
    );
    assert.equal(decryptedAfterAuditFail, false);

    repos.totp.findById = origFindById;
    audit.log = origAuditLog;
  });

  it('allows a direct Resource owner to reveal an already-linked TOTP code', async () => {
    const ownerId = 'resource-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Existing linked seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const linkConsent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal(ownerId),
      ownerId,
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal(ownerId),
      linkConsent.id
    );

    const code = await resourceService.revealTOTPCode(resourceId, createDiscordPrincipal(ownerId));
    assert.match(code, /^\d{6}$/);
  });

  it('rejects a direct owner reveal after the consent-bound account version rotates', async () => {
    const ownerId = 'resource-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Rotated linked seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal(ownerId),
      ownerId,
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal(ownerId),
      consent.id
    );
    await repos.totp.update({ ...account, secret: 'KRSXG5DSNFXGOIDB' });

    await assert.rejects(
      resourceService.revealTOTPCode(resourceId, createDiscordPrincipal(ownerId)),
      /link consent is stale or malformed/
    );
  });

  it('rejects delegated reveal unconditionally even when generic grant and consent records exist', async () => {
    const resourceId = await createOwnedResource('resource-owner');
    const account = await repos.totp.create({
      ownerDiscordUserId: 'seed-owner',
      accountName: 'Pre-existing seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const linkConsent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal('seed-owner'),
      'resource-owner',
      { allowDelegation: true }
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal('resource-owner'),
      linkConsent.id
    );
    const resource = await repos.resources.findById(resourceId);
    assert.ok(resource);
    const grant = await repos.approvalGrants.create({
      requestId: 'unrelated-request-a',
      resourceId,
      requesterId: 'requester',
      requesterType: 'DISCORD_USER',
      authKind: 'DISCORD',
      authFamily: 'DISCORD',
      audience: 'discord',
      action: 'totp.code.read',
      targetType: 'TOTP_ACCOUNT',
      targetId: account.id,
      targetKey: null,
      targetVersion: resource.version,
      policyVersion: resource.version,
      resolverId: 'guardian-1',
      resolverType: 'DISCORD_USER',
      constraints: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const consent = await repos.totp.createDelegationConsent({
      resourceId,
      totpAccountId: account.id,
      operation: 'totp.code.read',
      requesterId: 'requester',
      ownerDiscordUserId: 'seed-owner',
      authFamily: 'DISCORD',
      audience: 'discord',
      accountVersion: account.version,
      linkVersion: resource.totpLinkVersion,
      maxGrantExpiresAt: new Date(Date.now() + 60_000),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await assert.rejects(
      resourceService.revealTOTPCode(
        resourceId,
        createDiscordPrincipal('requester'),
        grant.id,
        consent.id
      ),
      (error: unknown) => error instanceof ForbiddenError
    );
    assert.equal((await repos.approvalGrants.findById(grant.id))?.consumedAt, null);
    assert.equal((await repos.totp.findDelegationConsentById(consent.id))?.usedAt, null);
  });

  it('allows an owner to unlink an already-linked account', async () => {
    const ownerId = 'resource-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Existing linked seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    await repos.resources.update(resourceId, { totpAccountId: account.id, version: 'link-v1' });
    await resourceService.unlinkTOTPAccount(resourceId, createDiscordPrincipal(ownerId));
    assert.equal((await repos.resources.findById(resourceId))?.totpAccountId, undefined);
  });

  it('allows an external TOTP custody owner (no resource.view) to self-unlink while denying outsiders (404) and Guardians (403)', async () => {
    const resourceOwnerId = 'res-owner-unlink';
    const custodyOwnerId = 'ext-custody-owner';
    const guardianId = 'explicit-guardian-unlink';
    const outsiderId = 'outsider-unlink';

    const resourceId = await createOwnedResource(resourceOwnerId);
    await repos.guardians.add({
      id: 'g-unlink-test',
      resourceId,
      discordUserId: guardianId,
      role: 'GUARDIAN',
    });
    const account = await repos.totp.create({
      ownerDiscordUserId: custodyOwnerId,
      accountName: 'External custody seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    const linkConsent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal(custodyOwnerId),
      resourceOwnerId,
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal(resourceOwnerId),
      linkConsent.id
    );

    // Outsider gets NotFoundError (404)
    await assert.rejects(
      resourceService.unlinkTOTPAccount(resourceId, createDiscordPrincipal(outsiderId)),
      (err: unknown) => err instanceof Error && err.name === 'NotFoundError'
    );

    // Visible Guardian gets ForbiddenError (403)
    await assert.rejects(
      resourceService.unlinkTOTPAccount(resourceId, createDiscordPrincipal(guardianId)),
      (err: unknown) => err instanceof ForbiddenError
    );

    // External custody owner (NO resource.view) CAN self-unlink per KB §6.7
    await resourceService.unlinkTOTPAccount(resourceId, createDiscordPrincipal(custodyOwnerId));
    assert.equal((await repos.resources.findById(resourceId))?.totpAccountId, undefined);
  });

  it('attributes unlink to the authenticated principal kind', async () => {
    const ownerId = 'resource-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Existing linked seed',
      secret: 'JBSWY3DPEHPK3PXP',
    });
    await repos.resources.update(resourceId, { totpAccountId: account.id, version: 'link-v1' });

    const deps: ServiceDependencies = {
      repositories: repos,
      audit: new AuditService({ repositories: repos }),
    };
    const auditedResourceService = new ResourceService(deps);
    const pawthyPrincipal: Principal = {
      type: 'PAWTHY_TOKEN',
      id: 'pawthy-token-1',
      subjectId: ownerId,
      actorDiscordId: ownerId,
      authKind: 'PAWTHY',
      scopes: ['totp.link.manage'],
    };

    await auditedResourceService.unlinkTOTPAccount(resourceId, pawthyPrincipal);
    const event = (await repos.audit.findByScope({ type: 'RESOURCE', id: resourceId })).find(
      ({ eventType }) => eventType === 'TOTP_UNLINK'
    );
    assert.ok(event);
    assert.equal(event.actorType, 'PAWTHY_TOKEN');
    assert.equal(event.authKind, 'PAWTHY');
    assert.equal(event.actorId, ownerId);
  });

  it('hasLinkedTOTP verifies account existence and link envelope coherence', async () => {
    const ownerId = 'resource-owner';
    const resourceId = await createOwnedResource(ownerId);
    const account = await repos.totp.create({
      ownerDiscordUserId: ownerId,
      accountName: 'Coherence check',
      secret: 'JBSWY3DPEHPK3PXP',
    });

    // Raw link without envelope fails closed
    await repos.resources.update(resourceId, { totpAccountId: account.id, version: 'link-v1' });
    assert.equal(await resourceService.hasLinkedTOTP(resourceId), false);

    // Clear raw link, then perform a valid consented link
    await repos.resources.update(resourceId, { totpAccountId: null });
    const consent = await resourceService.createTOTPLinkConsent(
      account.id,
      resourceId,
      createDiscordPrincipal(ownerId),
      ownerId,
      {}
    );
    await resourceService.linkTOTPAccount(
      resourceId,
      account.id,
      createDiscordPrincipal(ownerId),
      consent.id
    );
    assert.equal(await resourceService.hasLinkedTOTP(resourceId), true);

    // Rotating seed version makes envelope stale -> fails closed
    await repos.totp.update({ ...account, secret: 'KRSXG5DSNFXGOIDB' });
    assert.equal(await resourceService.hasLinkedTOTP(resourceId), false);
  });

  it('P0-1: recordDecision fails closed on stale seed, allowDelegation=false, cross-owner relink, unlink, policy mismatch, and clamps TTL', async () => {
    const audit = new AuditService({ repositories: repos });
    const deps: ServiceDependencies = { repositories: repos, audit };
    const approvalService = new ApprovalService(deps);
    deps.approval = approvalService;
    const svc = new ResourceService(deps);

    const ownerId = 'resource-owner';
    const seedOwnerA = 'seed-owner-a';
    const seedOwnerB = 'seed-owner-b';
    const requesterId = 'requester-1';
    const guardianId = 'guardian-1';
    const resourceId = await createOwnedResource(ownerId);
    await repos.guardians.add({
      resourceId,
      discordUserId: guardianId,
      role: 'GUARDIAN',
    });

    const linkWithPolicy = async (
      seedOwner: string,
      accountSecret: string,
      policy: Record<string, unknown>
    ) => {
      const account = await repos.totp.create({
        ownerDiscordUserId: seedOwner,
        accountName: `Seed-${crypto.randomUUID().slice(0, 6)}`,
        secret: accountSecret,
      });
      if ((await repos.resources.findById(resourceId))?.totpAccountId) {
        await svc.unlinkTOTPAccount(resourceId, createDiscordPrincipal(ownerId));
      }
      const linkConsent = await svc.createTOTPLinkConsent(
        account.id,
        resourceId,
        createDiscordPrincipal(seedOwner),
        ownerId,
        policy
      );
      await svc.linkTOTPAccount(
        resourceId,
        account.id,
        createDiscordPrincipal(ownerId),
        linkConsent.id
      );
      return account;
    };

    const makeRequestAndConsent = async (seedOwner: string, audience = 'purrmission-bot') => {
      const reqRes = await approvalService.createApprovalRequest({
        resourceId,
        principal: createDiscordPrincipal(requesterId),
        action: 'totp.code.read',
        authFamily: 'DISCORD',
        audience,
      });
      assert.ok(reqRes.success && reqRes.request);
      const consent = await svc.createTOTPDelegationConsent(
        {
          resourceId,
          requesterId,
          operation: 'totp.code.read',
          authFamily: 'DISCORD',
          audience,
        },
        createDiscordPrincipal(seedOwner)
      );
      return { request: reqRes.request, consent };
    };

    const delegationPolicy = {
      allowDelegation: true,
      allowedOperations: ['totp.code.read'],
      allowedAuthFamilies: ['DISCORD'],
      allowedAudiences: ['purrmission-bot'],
      maxGrantTtlSeconds: 60,
    };

    // 1. Stale seed version after request & consent creation fails closed
    const acc1 = await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', delegationPolicy);
    const pair1 = await makeRequestAndConsent(seedOwnerA);
    await repos.totp.update({ ...acc1, secret: 'KRSXG5DSNFXGOIDB' });
    const res1 = await approvalService.recordDecision(
      pair1.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId),
      pair1.consent.id
    );
    assert.equal(res1.success, false);
    assert.equal(await repos.approvalGrants.findByRequestId(pair1.request.id), null);

    // 2. Relink with allowDelegation: false fails closed even with prior consent
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', delegationPolicy);
    const pair2 = await makeRequestAndConsent(seedOwnerA);
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', { allowDelegation: false });
    const res2 = await approvalService.recordDecision(
      pair2.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId),
      pair2.consent.id
    );
    assert.equal(res2.success, false);
    assert.equal(await repos.approvalGrants.findByRequestId(pair2.request.id), null);

    // 3. Cross-owner relink takeover fails closed (never consumes owner A's consent for owner B's seed)
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', delegationPolicy);
    const pair3 = await makeRequestAndConsent(seedOwnerA);
    await linkWithPolicy(seedOwnerB, 'KRSXG5DSNFXGOIDB', delegationPolicy);
    const res3 = await approvalService.recordDecision(
      pair3.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId),
      pair3.consent.id
    );
    assert.equal(res3.success, false);
    assert.equal((await repos.totp.findDelegationConsentById(pair3.consent.id))?.usedAt, null);
    assert.equal(await repos.approvalGrants.findByRequestId(pair3.request.id), null);

    // 4. Mid-pending unlink fails closed (never skips consent check and mints a grant)
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', delegationPolicy);
    const pair4 = await makeRequestAndConsent(seedOwnerA);
    await svc.unlinkTOTPAccount(resourceId, createDiscordPrincipal(ownerId));
    const res4 = await approvalService.recordDecision(
      pair4.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId),
      pair4.consent.id
    );
    assert.equal(res4.success, false);
    assert.equal(await repos.approvalGrants.findByRequestId(pair4.request.id), null);

    // 5. Valid delegated approval succeeds and clamps grant TTL to policy maxGrantTtlSeconds (60s)
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', delegationPolicy);
    const pair5 = await makeRequestAndConsent(seedOwnerA);
    const beforeMs = Date.now();
    const okRes = await approvalService.recordDecision(
      pair5.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId),
      pair5.consent.id
    );
    assert.equal(okRes.success, true);
    assert.ok(okRes.grant);
    const ttlMs = okRes.grant.expiresAt.getTime() - beforeMs;
    assert.ok(ttlMs > 0 && ttlMs <= 65_000, `Expected TTL <= 65s, got ${ttlMs}ms`);

    // 6. Non-human SERVICE principal named after custody owner's Discord ID MUST NOT skip delegation consent
    await linkWithPolicy(seedOwnerA, 'JBSWY3DPEHPK3PXP', { allowDelegation: false });
    const impersonatingService: Principal = {
      type: 'SERVICE',
      id: 'svc-impersonator',
      subjectId: seedOwnerA,
      authKind: 'SERVICE',
      audience: 'service',
      credentialTarget: { type: 'RESOURCE', id: resourceId },
      scopes: ['request.create'],
    };
    const svcReq = await approvalService.createApprovalRequest({
      resourceId,
      principal: impersonatingService,
      action: 'totp.code.read',
      authFamily: 'SERVICE',
      audience: 'service',
    });
    assert.ok(svcReq.success && svcReq.request);
    const svcDecision = await approvalService.recordDecision(
      svcReq.request.id,
      'APPROVE',
      createDiscordPrincipal(guardianId)
    );
    assert.equal(svcDecision.success, false);
    assert.equal(await repos.approvalGrants.findByRequestId(svcReq.request.id), null);

    // 7. Resource-bound SERVICE credential with scopes: ['totp.code.read'] MUST fail closed in revealTOTPCode
    const directServiceWithTotpScope: Principal = {
      type: 'SERVICE',
      id: 'svc-totp-scope-bypass',
      subjectId: seedOwnerA,
      authKind: 'SERVICE',
      audience: 'service',
      credentialTarget: { type: 'RESOURCE', id: resourceId },
      scopes: ['resource.view', 'totp.code.read'],
    };
    await assert.rejects(
      () => resourceService.revealTOTPCode(resourceId, directServiceWithTotpScope),
      (err: Error) => err instanceof ForbiddenError
    );
  });
});
