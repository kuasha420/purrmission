import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, type Services } from './services.js';
import { createInMemoryRepositories } from './repositories.mock.js';
import type { Repositories } from './repositories.js';
import { createDiscordPrincipal } from './principal.js';

describe('ResourceService & ApprovalService', () => {
  let repos: Repositories;
  let services: Services;
  let resourceId: string;

  const ownerId = 'owner-1';
  const guardianId = 'guardian-1';
  const otherId = 'other-1';

  beforeEach(async () => {
    repos = createInMemoryRepositories();
    services = createServices({ repositories: repos });
    const created = await services.resource.createResource(
      'Primary Resource',
      createDiscordPrincipal(ownerId)
    );
    resourceId = created.resource.id;
    await services.resource.addGuardian(resourceId, guardianId, ownerId);
  });

  describe('removeGuardian', () => {
    it('removes an explicit guardian when actor is owner', async () => {
      const result = await services.resource.removeGuardian(resourceId, ownerId, guardianId);

      assert.equal(result.success, true);
      assert.equal(await repos.guardians.findByResourceAndUser(resourceId, guardianId), null);
    });

    it('fails if actor is not owner', async () => {
      const result = await services.resource.removeGuardian(resourceId, guardianId, otherId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /Only the resource owner/);
    });

    it('fails if target is not a guardian', async () => {
      const result = await services.resource.removeGuardian(resourceId, ownerId, otherId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /not a guardian/);
    });

    it('does not treat a project Writer as a Guardian', async () => {
      const owner = createDiscordPrincipal(ownerId);
      const project = await services.project.createProject(
        { name: 'Linked Project', ownerId },
        owner
      );
      const env = await services.project.createEnvironment(
        { projectId: project.id, name: 'Prod', slug: 'prod' },
        owner
      );
      assert.ok(env.resourceId);
      await services.project.addMember(project.id, otherId, 'WRITER', owner);

      const result = await services.resource.removeGuardian(env.resourceId, ownerId, otherId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /not a guardian/);
    });

    it('fails if target is owner', async () => {
      const result = await services.resource.removeGuardian(resourceId, ownerId, ownerId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /Cannot remove the resource owner/);
    });
  });

  describe('listGuardians', () => {
    it('lists guardians if actor is the Resource Owner', async () => {
      const result = await services.resource.listGuardians(resourceId, ownerId);

      assert.equal(result.success, true);
      assert.equal(result.guardians?.length, 2);
    });

    it('fails if actor is an explicit Guardian rather than the Owner', async () => {
      const result = await services.resource.listGuardians(resourceId, guardianId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /Access denied/);
    });
  });

  describe('linkTOTPAccount', () => {
    it('fails closed when resource does not exist', async () => {
      await assert.rejects(
        services.resource.linkTOTPAccount(
          'missing-res',
          'totp-1',
          createDiscordPrincipal(ownerId),
          'consent-1'
        ),
        /Resource not found/i
      );
    });
  });

  describe('recordDecision audit failure handling', () => {
    it('throws when audit logging fails inside transaction', async () => {
      const requester = createDiscordPrincipal('requester-1');
      await services.resource.createField(
        resourceId,
        'API_KEY',
        'val',
        createDiscordPrincipal(ownerId)
      );
      const created = await services.approval.createApprovalRequest({
        resourceId,
        principal: requester,
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(created.success && created.request);

      repos.audit.create = async () => {
        throw new Error('Audit service unavailable');
      };

      await assert.rejects(
        services.approval.recordDecision(
          created.request.id,
          'APPROVE',
          createDiscordPrincipal(guardianId)
        ),
        /Audit service unavailable/
      );
    });
  });

  describe('createTOTPDelegationConsent custody authority', () => {
    it('allows personal custody owner to issue delegation consent and rejects non-owners', async () => {
      const resOwner = createDiscordPrincipal('res-owner');
      const totpOwner = createDiscordPrincipal('totp-owner');

      const { resource } = await services.resource.createResource('Custody Res', resOwner);
      const account = await services.resource.createTOTPAccount(
        {
          ownerDiscordUserId: 'totp-owner',
          accountName: 'Custody OTP',
          secret: 'JBSWY3DPEHPK3PXP',
        },
        totpOwner
      );
      const linkConsent = await services.resource.createTOTPLinkConsent(
        account.id,
        resource.id,
        totpOwner,
        'res-owner',
        {
          allowDelegation: true,
          allowedOperations: ['totp.code.read'],
          allowedAuthFamilies: ['DISCORD'],
          allowedAudiences: ['purrmission-bot'],
          maxGrantTtlSeconds: 300,
        }
      );
      await services.resource.linkTOTPAccount(resource.id, account.id, resOwner, linkConsent.id);

      await assert.rejects(
        services.resource.createTOTPDelegationConsent(
          {
            resourceId: resource.id,
            requesterId: 'requester-1',
            operation: 'totp.code.read',
            authFamily: 'DISCORD',
            audience: 'purrmission-bot',
          },
          resOwner
        ),
        /Only the personal owner/i
      );

      const delegation = await services.resource.createTOTPDelegationConsent(
        {
          resourceId: resource.id,
          requesterId: 'requester-1',
          operation: 'totp.code.read',
          authFamily: 'DISCORD',
          audience: 'purrmission-bot',
        },
        totpOwner
      );
      assert.equal(delegation.ownerDiscordUserId, 'totp-owner');
    });
  });

  describe('consumeGrant scope enforcement & reveal failure audit', () => {
    it('allows scoped credentials with grant.consume and denies those without it', async () => {
      const owner = createDiscordPrincipal('owner-grant');
      const { resource } = await services.resource.createResource('Grant Res', owner);
      await services.resource.createField(resource.id, 'API_KEY', 'secret-val', owner);

      const scopedRequesterWithout = {
        type: 'PAWTHY_TOKEN' as const,
        id: 'cred-1',
        subjectId: 'req-grant',
        authKind: 'PAWTHY' as const,
        audience: 'cli',
        scopes: ['request.create', 'secret.value.read'],
      };
      const scopedRequesterWith = {
        ...scopedRequesterWithout,
        scopes: ['request.create', 'secret.value.read', 'grant.consume'],
      };

      const reqRes = await services.approval.createApprovalRequest({
        resourceId: resource.id,
        principal: scopedRequesterWith,
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(reqRes.success && reqRes.request);

      const decRes = await services.approval.recordDecision(reqRes.request.id, 'APPROVE', owner);
      assert.ok(decRes.success && decRes.grant);
      const grant = decRes.grant;

      const unscopedTokenRequester = {
        type: 'PAWTHY_TOKEN' as const,
        id: 'cred-1',
        subjectId: 'req-grant',
        authKind: 'PAWTHY' as const,
        audience: 'cli',
      };

      await assert.rejects(
        services.approval.consumeGrant(
          grant.id,
          unscopedTokenRequester,
          'secret.value.read',
          grant.targetVersion,
          grant.policyVersion
        ),
        /grant\.consume/i
      );

      await assert.rejects(
        services.approval.consumeGrant(
          grant.id,
          scopedRequesterWithout,
          'secret.value.read',
          grant.targetVersion,
          grant.policyVersion
        ),
        /grant\.consume/i
      );

      const consumed = await services.approval.consumeGrant(
        grant.id,
        scopedRequesterWith,
        'secret.value.read',
        grant.targetVersion,
        grant.policyVersion
      );
      assert.equal(consumed.id, grant.id);
    });

    it('records QUEUED and FAILURE (never SUCCESS) when revealField decryption fails', async () => {
      const owner = createDiscordPrincipal('owner-fail-reveal');
      const { resource } = await services.resource.createResource('Fail Reveal Res', owner);
      await services.resource.createField(resource.id, 'BROKEN', 'val', owner);

      repos.resourceFields.findByResourceAndName = async () => {
        throw new Error('Decryption auth tag mismatch');
      };

      await assert.rejects(
        services.resource.revealField(resource.id, 'BROKEN', owner),
        /Decryption auth tag mismatch/
      );

      const revealEvents = (
        await repos.audit.findByScope({ type: 'RESOURCE', id: resource.id })
      ).filter((e) => e.eventType === 'SECRET_REVEAL');
      assert.deepEqual(
        revealEvents.map((e) => e.outcomeCode),
        ['QUEUED', 'FAILURE']
      );
    });
  });
});
