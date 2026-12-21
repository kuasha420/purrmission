import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import {
  ResourceService,
  ApprovalService,
  createServices,
  type ServiceDependencies,
} from './services.js';
import { createInMemoryRepositories } from './repositories.mock.js';
import {
  type GuardianRepository,
  type ResourceRepository,
  type ApprovalRequestRepository,
  type ProjectRepository,
  type Repositories,
} from './repositories.js';
import type { Guardian } from './models.js';
import { createDiscordPrincipal } from './principal.js';
import type { AuditService } from './audit.js';

type MockedFn = {
  mock: {
    calls: Array<{ arguments: unknown[] }>;
    mockImplementation: (fn: (...args: unknown[]) => unknown) => void;
  };
};

describe('ResourceService', () => {
  let resourceService: ResourceService;
  let mockRepositories: Repositories;
  let mockGuardianRepo: Partial<GuardianRepository>;
  let mockResourceRepo: Partial<ResourceRepository>;
  let audit: AuditService;

  const resourceId = 'res-1';
  const ownerId = 'owner-1';
  const guardianId = 'guardian-1';
  const otherId = 'other-1';

  beforeEach(() => {
    mockGuardianRepo = {
      findByResourceAndUser: mock.fn() as unknown as GuardianRepository['findByResourceAndUser'],
      findByResourceId: mock.fn() as unknown as GuardianRepository['findByResourceId'],
      remove: mock.fn() as unknown as GuardianRepository['remove'],
      add: mock.fn() as unknown as GuardianRepository['add'],
    };

    mockResourceRepo = {
      findById: mock.fn() as unknown as ResourceRepository['findById'],
    };

    mockRepositories = {
      transaction: async (callback) =>
        callback({} as import('@prisma/client').Prisma.TransactionClient),
      guardians: mockGuardianRepo as GuardianRepository,
      resources: mockResourceRepo as ResourceRepository,
      projects: {
        findEnvironmentByResourceId: mock.fn(async () => null),
      } as unknown as ProjectRepository,
    } as Repositories;

    audit = { log: mock.fn(async () => undefined) } as unknown as AuditService;
    const deps: ServiceDependencies = {
      repositories: mockRepositories,
      audit,
    };
    resourceService = new ResourceService(deps);
  });

  describe('removeGuardian', () => {
    it('should remove guardian if actor is owner', async () => {
      // Mock Actor is Owner
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === ownerId)
            return { id: 'g1', role: 'OWNER', discordUserId: ownerId } as Guardian;
          if (uid === guardianId)
            return { id: 'g2', role: 'GUARDIAN', discordUserId: guardianId } as Guardian;
          return null;
        }
      );

      const result = await resourceService.removeGuardian(resourceId, ownerId, guardianId);

      assert.strictEqual(result.success, true);
      assert.strictEqual((mockGuardianRepo.remove as unknown as MockedFn).mock.calls.length, 1);
      assert.deepStrictEqual(
        (mockGuardianRepo.remove as unknown as MockedFn).mock.calls[0].arguments,
        [resourceId, guardianId, {}]
      );
    });

    it('should fail if actor is not owner', async () => {
      // Mock Actor is Guardian (not Owner)
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === guardianId)
            return { id: 'g2', role: 'GUARDIAN', discordUserId: guardianId } as Guardian;
          return null;
        }
      );

      const result = await resourceService.removeGuardian(resourceId, guardianId, otherId);

      assert.strictEqual(result.success, false);
      assert.match(result.error ?? '', /Only the resource owner/);
      assert.strictEqual((mockGuardianRepo.remove as unknown as MockedFn).mock.calls.length, 0);
    });

    it('should fail if target is not a guardian', async () => {
      // Mock Actor is Owner, Target not found
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === ownerId)
            return { id: 'g1', role: 'OWNER', discordUserId: ownerId } as Guardian;
          return null;
        }
      );

      const result = await resourceService.removeGuardian(resourceId, ownerId, otherId);

      assert.strictEqual(result.success, false);
      assert.match(result.error ?? '', /not a guardian/);
      assert.strictEqual((mockGuardianRepo.remove as unknown as MockedFn).mock.calls.length, 0);
    });

    it('should not treat a project Writer as a Guardian', async () => {
      // Actor is Owner; target has no explicit Guardian assignment.
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === ownerId)
            return { id: 'g1', role: 'OWNER', discordUserId: ownerId } as Guardian;
          return null;
        }
      );

      const customProjectsRepo = {
        findEnvironmentByResourceId: mock.fn(async () => ({ projectId: 'p-1' })),
        findById: mock.fn(async () => ({ id: 'p-1', ownerId })),
        getMemberRole: mock.fn(async () => 'WRITER'),
      };

      const customRepos = {
        ...mockRepositories,
        projects: customProjectsRepo as unknown as ProjectRepository,
      } as Repositories;

      const customDeps: ServiceDependencies = { repositories: customRepos, audit };
      const customService = new ResourceService(customDeps);

      const result = await customService.removeGuardian(resourceId, ownerId, otherId);

      assert.strictEqual(result.success, false);
      assert.match(result.error ?? '', /not a guardian/);
      assert.strictEqual((mockGuardianRepo.remove as unknown as MockedFn).mock.calls.length, 0);
    });

    it('should fail if target is owner', async () => {
      // Mock Actor is Owner, Target is Owner
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === ownerId)
            return { id: 'g1', role: 'OWNER', discordUserId: ownerId } as Guardian;
          if (uid === guardianId)
            return { id: 'g2', role: 'OWNER', discordUserId: guardianId } as Guardian; // Simulate target as another owner or same owner
          return null;
        }
      );

      const result = await resourceService.removeGuardian(resourceId, ownerId, guardianId);

      assert.strictEqual(result.success, false);
      assert.match(result.error ?? '', /Cannot remove the resource owner/);
      assert.strictEqual((mockGuardianRepo.remove as unknown as MockedFn).mock.calls.length, 0);
    });
  });

  describe('listGuardians', () => {
    it('should list guardians if actor is the Resource Owner', async () => {
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) => {
          if (uid === ownerId)
            return { id: 'g1', role: 'OWNER', discordUserId: ownerId } as Guardian;
          return null;
        }
      );

      // Mock List return
      (mockGuardianRepo.findByResourceId as unknown as MockedFn).mock.mockImplementation(
        async () => [
          { id: 'g1', role: 'OWNER', discordUserId: 'owner-id' } as Guardian,
          { id: 'g2', role: 'GUARDIAN', discordUserId: guardianId } as Guardian,
        ]
      );

      const result = await resourceService.listGuardians(resourceId, ownerId);

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.guardians?.length, 2);
    });

    it('should fail if actor is an explicit Guardian rather than the Owner', async () => {
      (mockGuardianRepo.findByResourceAndUser as unknown as MockedFn).mock.mockImplementation(
        async (_rid: unknown, uid: unknown) =>
          uid === guardianId
            ? ({ id: 'g2', role: 'GUARDIAN', discordUserId: guardianId } as Guardian)
            : null
      );

      const result = await resourceService.listGuardians(resourceId, guardianId);

      assert.strictEqual(result.success, false);
      assert.match(result.error ?? '', /Access denied/);
    });
  });

  describe('linkTOTPAccount', () => {
    it('fails closed before reading or mutating repositories', async () => {
      await assert.rejects(
        resourceService.linkTOTPAccount(
          resourceId,
          'totp-1',
          createDiscordPrincipal(ownerId),
          'consent-1'
        ),
        /Only Resource Owner can manage TOTP link/i
      );
    });
  });
});

describe('ApprovalService', () => {
  let approvalService: ApprovalService;
  let mockRepositories: Repositories;
  let mockApprovalRepo: Partial<ApprovalRequestRepository>;
  let mockResourceRepo: Partial<ResourceRepository>;
  let mockGuardianRepo: Partial<GuardianRepository>;

  beforeEach(() => {
    mockApprovalRepo = {
      create: mock.fn() as unknown as ApprovalRequestRepository['create'],
      findById: mock.fn() as unknown as ApprovalRequestRepository['findById'],
      updateStatus: mock.fn() as unknown as ApprovalRequestRepository['updateStatus'],
      findActiveByRequester:
        mock.fn() as unknown as ApprovalRequestRepository['findActiveByRequester'],
    };
    mockResourceRepo = {
      findById: mock.fn() as unknown as ResourceRepository['findById'],
    };
    mockGuardianRepo = {
      findByResourceId: mock.fn() as unknown as GuardianRepository['findByResourceId'],
    };

    mockRepositories = {
      transaction: async (callback) =>
        callback({} as import('@prisma/client').Prisma.TransactionClient),
      approvalRequests: mockApprovalRepo as ApprovalRequestRepository,
      resources: mockResourceRepo as ResourceRepository,
      guardians: mockGuardianRepo as GuardianRepository,
      projects: {
        findEnvironmentByResourceId: mock.fn(async () => null),
      } as unknown as ProjectRepository,
    } as Repositories;

    const deps: ServiceDependencies = {
      repositories: mockRepositories,
      audit: { log: mock.fn(async () => undefined) } as unknown as AuditService,
    };
    approvalService = new ApprovalService(deps);
  });

  describe('findActiveApproval', () => {
    it('should call repository.findActiveByRequester', async () => {
      const resourceId = 'res-1';
      const requesterId = 'user-1';
      const mockRequest = { id: 'req-1', status: 'PENDING' };

      (mockApprovalRepo.findActiveByRequester as unknown as MockedFn).mock.mockImplementation(
        async () => mockRequest
      );

      const result = await approvalService.findActiveApproval(resourceId, requesterId);

      assert.strictEqual(result, mockRequest);
      assert.strictEqual(
        (mockApprovalRepo.findActiveByRequester as unknown as MockedFn).mock.calls.length,
        1
      );
      assert.deepStrictEqual(
        (mockApprovalRepo.findActiveByRequester as unknown as MockedFn).mock.calls[0].arguments,
        [resourceId, requesterId, 'resource.view', null]
      );
    });
  });

  describe('recordDecision', () => {
    it('should fail and roll back if audit logging throws an error', async () => {
      const mockRequest = {
        id: 'req-1',
        status: 'PENDING',
        resourceId: 'res-1',
        context: { requesterId: 'requester-1' },
      };
      mockApprovalRepo.findById = mock.fn(
        async () => mockRequest
      ) as unknown as ApprovalRequestRepository['findById'];
      mockApprovalRepo.findMetadataById = mock.fn(
        async () => mockRequest
      ) as unknown as ApprovalRequestRepository['findMetadataById'];
      mockApprovalRepo.updateStatus = mock.fn(
        async () => {}
      ) as unknown as ApprovalRequestRepository['updateStatus'];
      mockGuardianRepo.findByResourceAndUser = mock.fn(async () => ({
        id: 'g-1',
        role: 'OWNER',
      })) as unknown as GuardianRepository['findByResourceAndUser'];

      const failingAuditService = {
        log: mock.fn(async () => {
          throw new Error('Audit service unavailable');
        }),
      };

      const deps: ServiceDependencies = {
        repositories: mockRepositories,
        audit: failingAuditService as unknown as ServiceDependencies['audit'],
      };
      const svc = new ApprovalService(deps);

      // Should throw due to audit service failure
      await assert.rejects(async () => {
        await svc.recordDecision('req-1', 'APPROVE', createDiscordPrincipal('guardian-1'));
      }, /Audit service unavailable/);
    });
  });

  describe('createTOTPDelegationConsent custody authority', () => {
    it('allows personal custody owner to issue delegation consent and rejects non-owners', async () => {
      const repos = createInMemoryRepositories();
      const svcs = createServices({ repositories: repos });
      const resOwner = createDiscordPrincipal('res-owner');
      const totpOwner = createDiscordPrincipal('totp-owner');

      const { resource } = await svcs.resource.createResource('Custody Res', resOwner);
      const account = await svcs.resource.createTOTPAccount(
        {
          ownerDiscordUserId: 'totp-owner',
          accountName: 'Custody OTP',
          secret: 'JBSWY3DPEHPK3PXP',
        },
        totpOwner
      );
      const linkConsent = await svcs.resource.createTOTPLinkConsent(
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
      await svcs.resource.linkTOTPAccount(resource.id, account.id, resOwner, linkConsent.id);

      await assert.rejects(
        svcs.resource.createTOTPDelegationConsent(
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

      const delegation = await svcs.resource.createTOTPDelegationConsent(
        {
          resourceId: resource.id,
          requesterId: 'requester-1',
          operation: 'totp.code.read',
          authFamily: 'DISCORD',
          audience: 'purrmission-bot',
        },
        totpOwner
      );
      assert.strictEqual(delegation.ownerDiscordUserId, 'totp-owner');
    });
  });

  describe('consumeGrant scope enforcement', () => {
    it('allows scoped credentials with grant.consume and denies those without it', async () => {
      const repos = createInMemoryRepositories();
      const svcs = createServices({ repositories: repos });
      const owner = createDiscordPrincipal('owner-grant');
      const { resource } = await svcs.resource.createResource('Grant Res', owner);
      await svcs.resource.createField(resource.id, 'API_KEY', 'secret-val', owner);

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

      const reqRes = await svcs.approval.createApprovalRequest({
        resourceId: resource.id,
        principal: scopedRequesterWith,
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(reqRes.success && reqRes.request);

      const decRes = await svcs.approval.recordDecision(reqRes.request.id, 'APPROVE', owner);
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
        svcs.approval.consumeGrant(
          grant.id,
          unscopedTokenRequester,
          'secret.value.read',
          grant.targetVersion,
          grant.policyVersion
        ),
        /grant\.consume/i
      );

      await assert.rejects(
        svcs.approval.consumeGrant(
          grant.id,
          scopedRequesterWithout,
          'secret.value.read',
          grant.targetVersion,
          grant.policyVersion
        ),
        /grant\.consume/i
      );

      const consumed = await svcs.approval.consumeGrant(
        grant.id,
        scopedRequesterWith,
        'secret.value.read',
        grant.targetVersion,
        grant.policyVersion
      );
      assert.strictEqual(consumed.id, grant.id);
    });

    it('records QUEUED and FAILURE (never SUCCESS) when revealField decryption fails', async () => {
      const repos = createInMemoryRepositories();
      const svcs = createServices({ repositories: repos });
      const owner = createDiscordPrincipal('owner-fail-reveal');
      const { resource } = await svcs.resource.createResource('Fail Reveal Res', owner);
      await svcs.resource.createField(resource.id, 'BROKEN', 'val', owner);

      repos.resourceFields.findByResourceAndName = async () => {
        throw new Error('Decryption auth tag mismatch');
      };

      await assert.rejects(
        svcs.resource.revealField(resource.id, 'BROKEN', owner),
        /Decryption auth tag mismatch/
      );

      const revealEvents = (
        await repos.audit.findByScope({ type: 'RESOURCE', id: resource.id })
      ).filter((e) => e.eventType === 'SECRET_REVEAL');
      assert.deepStrictEqual(
        revealEvents.map((e) => e.outcomeCode),
        ['QUEUED', 'FAILURE']
      );
    });
  });
});
