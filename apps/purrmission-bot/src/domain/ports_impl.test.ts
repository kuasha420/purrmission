import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryRepositories } from './repositories.mock.js';
import type { Repositories } from './repositories.js';
import { createServices, Services } from './services.js';
import { createDiscordPrincipal, createServicePrincipal } from './principal.js';
import { ForbiddenError, NotFoundError } from './ports.js';
import { ValidationError } from './errors.js';

describe('DomainPortsImpl Shared Adapter Contracts', () => {
  let repos: Repositories;
  let services: Services;

  const ownerPrincipal = createDiscordPrincipal('user-owner');
  const writerPrincipal = createDiscordPrincipal('user-writer');
  const readerPrincipal = createDiscordPrincipal('user-reader');
  const guardianPrincipal = createDiscordPrincipal('user-guardian');
  const outsiderPrincipal = createDiscordPrincipal('user-outsider');
  const servicePrincipal = createServicePrincipal('service-agent', 'api-key-1');

  beforeEach(() => {
    repos = createInMemoryRepositories();
    services = createServices({ repositories: repos });
  });

  describe('Project Lifecycle & Capability Boundaries', () => {
    it('rejects invalid or empty principals across port boundaries', async () => {
      const invalidPrincipal = {
        type: 'DISCORD_USER' as const,
        id: '',
        subjectId: '',
        authKind: 'DISCORD' as const,
      };

      await assert.rejects(
        async () => {
          await services.ports.listProjects(invalidPrincipal);
        },
        (err) => err instanceof ForbiddenError
      );

      await assert.rejects(
        async () => {
          await services.ports.createProject(invalidPrincipal, { name: 'Invalid' });
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('allows authenticated Discord user to create project, and forbids service principal', async () => {
      const project = await services.ports.createProject(ownerPrincipal, {
        name: 'Alpha Project',
      });
      assert.ok(project.id);
      assert.equal(project.name, 'Alpha Project');
      assert.equal(project.ownerId, 'user-owner');

      await assert.rejects(
        async () => {
          await services.ports.createProject(servicePrincipal, { name: 'Service Project' });
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('lists projects for owner and members, returning empty for service principals', async () => {
      const p1 = await services.ports.createProject(ownerPrincipal, { name: 'P1' });
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: p1.id,
        memberUserId: 'user-writer',
        role: 'WRITER',
      });

      const ownerList = await services.ports.listProjects(ownerPrincipal);
      assert.equal(ownerList.length, 1);
      assert.equal(ownerList[0].id, p1.id);

      const writerList = await services.ports.listProjects(writerPrincipal);
      assert.equal(writerList.length, 1);
      assert.equal(writerList[0].id, p1.id);

      const outsiderList = await services.ports.listProjects(outsiderPrincipal);
      assert.equal(outsiderList.length, 0);

      const serviceList = await services.ports.listProjects(servicePrincipal);
      assert.equal(serviceList.length, 0);
    });

    it('enforces membership capabilities on getProject', async () => {
      const p1 = await services.ports.createProject(ownerPrincipal, { name: 'Project 1' });

      const fetchedOwner = await services.ports.getProject(ownerPrincipal, p1.id);
      assert.ok(fetchedOwner);
      assert.equal(fetchedOwner.id, p1.id);

      await assert.rejects(
        async () => {
          await services.ports.getProject(outsiderPrincipal, p1.id);
        },
        (err) => err instanceof NotFoundError
      );

      const nonexistent = await services.ports.getProject(ownerPrincipal, 'nonexistent-id');
      assert.equal(nonexistent, null);
    });

    it('enforces project.members.manage authorization on add/remove member', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'Team Project' });

      // Owner can add writer
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-writer',
        role: 'WRITER',
      });

      // Writer cannot add reader (only project owner has project.members.manage)
      await assert.rejects(
        async () => {
          await services.ports.addProjectMember(writerPrincipal, {
            projectId: project.id,
            memberUserId: 'user-reader',
            role: 'READER',
          });
        },
        (err) => err instanceof ForbiddenError
      );

      // Members can list project members
      const members = await services.ports.listProjectMembers(writerPrincipal, project.id);
      assert.equal(members.length, 1);
      assert.equal(members[0].userId, 'user-writer');

      // Outsider cannot list members (non-enumerating NotFoundError)
      await assert.rejects(
        async () => {
          await services.ports.listProjectMembers(outsiderPrincipal, project.id);
        },
        (err) => err instanceof NotFoundError
      );

      // Owner can remove member
      await services.ports.removeProjectMember(ownerPrincipal, project.id, 'user-writer');
      const updatedMembers = await services.ports.listProjectMembers(ownerPrincipal, project.id);
      assert.equal(updatedMembers.length, 0);
    });
  });

  describe('Environment Lifecycle & Atomic Mutation', () => {
    it('creates environment and resource atomically in a single transaction', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });

      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Production',
        slug: 'prod',
      });

      assert.ok(env.id);
      assert.equal(env.name, 'Production');
      assert.equal(env.slug, 'prod');
      assert.ok(env.resourceId);

      const resource = await repos.resources.findById(env.resourceId);
      assert.ok(resource);
      assert.equal(resource.name, 'App:Production');
    });

    it('forbids non-owner from creating environments', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-writer',
        role: 'WRITER',
      });

      await assert.rejects(
        async () => {
          await services.ports.createEnvironment(writerPrincipal, {
            projectId: project.id,
            name: 'Staging',
            slug: 'staging',
          });
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('rolls back resource creation if environment persistence fails', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      let createdResourceId: string | null = null;
      const originalCreateResource = repos.resources.create.bind(repos.resources);
      repos.resources.create = async (input, tx) => {
        const res = await originalCreateResource(input, tx);
        createdResourceId = res.id;
        return res;
      };

      // Inject a one-time failure on createEnvironment in project repo
      const originalCreateEnvironment = repos.projects.createEnvironment.bind(repos.projects);
      repos.projects.createEnvironment = async () => {
        throw new Error('Database disk error');
      };

      await assert.rejects(
        async () => {
          await services.ports.createEnvironment(ownerPrincipal, {
            projectId: project.id,
            name: 'Staging',
            slug: 'staging',
          });
        },
        (err) => err instanceof Error && err.message === 'Database disk error'
      );

      // Restore
      repos.resources.create = originalCreateResource;
      repos.projects.createEnvironment = originalCreateEnvironment;

      // Verify created resource was rolled back and is absent
      assert.ok(createdResourceId);
      const orphanedResource = await repos.resources.findById(createdResourceId);
      assert.equal(orphanedResource, null);
    });

    it('allows project members to list and view environments but forbids outsiders', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Dev',
        slug: 'dev',
      });
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-reader',
        role: 'READER',
      });

      const envs = await services.ports.listEnvironments(readerPrincipal, project.id);
      assert.equal(envs.length, 1);
      assert.equal(envs[0].slug, 'dev');

      const singleEnv = await services.ports.getEnvironment(readerPrincipal, project.id, 'dev');
      assert.ok(singleEnv);
      assert.equal(singleEnv.slug, 'dev');

      await assert.rejects(
        async () => {
          await services.ports.listEnvironments(outsiderPrincipal, project.id);
        },
        (err) => err instanceof NotFoundError
      );

      await assert.rejects(
        async () => {
          await services.ports.getEnvironment(outsiderPrincipal, project.id, 'dev');
        },
        (err) => err instanceof NotFoundError
      );
    });
  });

  describe('Secret Batch Mutation & Validation Constraints', () => {
    it('allows Owner and Writer to set secrets with batch validation', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Production',
        slug: 'prod',
      });
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-writer',
        role: 'WRITER',
      });

      // Writer can set secrets
      await services.ports.setSecrets(writerPrincipal, {
        projectId: project.id,
        envId: env.id,
        secrets: {
          DATABASE_URL: 'postgres://localhost/db',
          API_KEY: 'secret123',
        },
      });

      assert.ok(env.resourceId);
      const fields = await repos.resourceFields.findByResourceId(env.resourceId);
      assert.equal(fields.length, 2);
    });

    it('forbids Reader and Outsider from mutating secrets', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Production',
        slug: 'prod',
      });
      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-reader',
        role: 'READER',
      });

      await assert.rejects(
        async () => {
          await services.ports.setSecrets(readerPrincipal, {
            projectId: project.id,
            envId: env.id,
            secrets: { KEY: 'val' },
          });
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('rejects invalid key formats and oversized batches during secret mutation', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Production',
        slug: 'prod',
      });

      // Invalid key format
      await assert.rejects(
        async () => {
          await services.ports.setSecrets(ownerPrincipal, {
            projectId: project.id,
            envId: env.id,
            secrets: { 'INVALID KEY WITH SPACES': 'value' },
          });
        },
        (err) => err instanceof ValidationError
      );

      // Key too long (> 250 chars)
      await assert.rejects(
        async () => {
          await services.ports.setSecrets(ownerPrincipal, {
            projectId: project.id,
            envId: env.id,
            secrets: { ['A'.repeat(251)]: 'value' },
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    it('fails closed on getSecrets read port without grant redemption', async () => {
      await assert.rejects(
        async () => {
          await services.ports.getSecrets(ownerPrincipal, 'proj-1', 'env-1');
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('records SELECTED_KEYS vs FULL_BUNDLE projection in SECRET_REVEAL audit on revealSecrets', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'Reveal App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      await services.ports.setSecrets(ownerPrincipal, {
        projectId: project.id,
        envId: env.id,
        secrets: { KEY_ONE: 'v1', KEY_TWO: 'v2' },
      });

      const selected = await services.ports.revealSecrets(ownerPrincipal, project.id, env.id, {
        keys: ['KEY_ONE'],
      });
      assert.deepEqual(selected, { KEY_ONE: 'v1' });

      const full = await services.ports.revealSecrets(ownerPrincipal, project.id, env.id, {
        keys: [],
      });
      assert.deepEqual(full, { KEY_ONE: 'v1', KEY_TWO: 'v2' });

      const events = (
        await repos.audit.findByScope({ type: 'RESOURCE', id: env.resourceId })
      ).filter((e) => e.eventType === 'SECRET_REVEAL');
      assert.equal(events.length, 4);
      assert.deepEqual(
        events.map((e) => e.outcomeCode),
        ['QUEUED', 'SUCCESS', 'QUEUED', 'SUCCESS']
      );
      const projections = events
        .filter((e) => e.outcomeCode === 'SUCCESS')
        .map((e) => (e.payload as { projection?: string })?.projection);
      assert.ok(projections.includes('SELECTED_KEYS'));
      assert.ok(projections.includes('FULL_BUNDLE'));
      assert.equal(events[0].reasonCode, 'OWNER');
      assert.deepEqual(events[0].authoritySources, ['PROJECT_OWNER']);
    });

    it('records QUEUED then FAILURE (never SUCCESS) when revealSecrets decryption throws', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'Fail Reveal' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      await services.ports.setSecrets(ownerPrincipal, {
        projectId: project.id,
        envId: env.id,
        secrets: { KEY_ONE: 'v1' },
      });

      const originalFind = repos.resourceFields.findByResourceAndName.bind(repos.resourceFields);
      repos.resourceFields.findByResourceAndName = async () => {
        throw new Error('Ciphertext tampered');
      };
      try {
        await assert.rejects(
          services.ports.revealSecrets(ownerPrincipal, project.id, env.id, {
            keys: ['KEY_ONE'],
          }),
          /Ciphertext tampered/
        );
      } finally {
        repos.resourceFields.findByResourceAndName = originalFind;
      }

      const events = (
        await repos.audit.findByScope({ type: 'RESOURCE', id: env.resourceId })
      ).filter((e) => e.eventType === 'SECRET_REVEAL');
      assert.deepEqual(
        events.map((e) => e.outcomeCode),
        ['QUEUED', 'FAILURE']
      );
    });
  });

  describe('Callback Destination Lifecycle', () => {
    it('allows Owner to register, list, and delete callbacks with sanitized audit logs', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resourceId = env.resourceId;

      const callback = await services.ports.registerCallback(
        ownerPrincipal,
        resourceId,
        'https://user:pass@webhook.example.com/events?token=123#anchor',
        'secret-value-1234567890'
      );

      assert.ok(callback.id);
      assert.equal(callback.resourceId, resourceId);
      assert.equal(callback.enabled, false); // PENDING_VERIFICATION initially

      // List callbacks
      const callbacks = await services.ports.listCallbacks(ownerPrincipal, resourceId);
      assert.equal(callbacks.length, 1);
      assert.equal(callbacks[0].id, callback.id);

      // Delete callback
      await services.ports.deleteCallback(ownerPrincipal, resourceId, callback.id);
      const afterDelete = await services.ports.listCallbacks(ownerPrincipal, resourceId);
      assert.equal(afterDelete.length, 0);
    });

    it('forbids non-owner from registering or deleting callbacks', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resourceId = env.resourceId;

      await services.ports.addProjectMember(ownerPrincipal, {
        projectId: project.id,
        memberUserId: 'user-writer',
        role: 'WRITER',
      });

      await assert.rejects(
        async () => {
          await services.ports.registerCallback(
            writerPrincipal,
            resourceId,
            'https://webhook.example.com/events',
            'secret-value-123456'
          );
        },
        (err) => err instanceof ForbiddenError
      );
    });
  });

  describe('Approvals & Grants Lifecycle', () => {
    it('allows creation, guardian decision, and grant lookup through DomainPorts', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resourceId = env.resourceId;

      // Register explicit guardian
      await repos.guardians.add({
        resourceId,
        discordUserId: 'user-guardian',
        role: 'GUARDIAN',
      });

      await services.resource.createField(
        resourceId,
        'DATABASE_URL',
        'postgres://test',
        ownerPrincipal
      );

      // 1. Create approval request
      const createRes = await services.ports.createApprovalRequest(
        writerPrincipal,
        resourceId,
        'secret.value.read',
        'DATABASE_URL',
        { reason: 'Production debugging' }
      );

      assert.ok(createRes.success);
      assert.ok(createRes.request);
      const requestId = createRes.request.id;

      // 2. Requester can view own request
      const fetchedByRequester = await services.ports.getApprovalRequest(
        writerPrincipal,
        requestId
      );
      assert.ok(fetchedByRequester);
      assert.equal(fetchedByRequester.id, requestId);

      // 3. Guardian can view and decide request
      const fetchedByGuardian = await services.ports.getApprovalRequest(
        guardianPrincipal,
        requestId
      );
      assert.ok(fetchedByGuardian);

      const decisionRes = await services.ports.recordApprovalDecision(
        guardianPrincipal,
        requestId,
        'APPROVE'
      );
      assert.ok(decisionRes.success);

      // 4. Authorized user can get grant by request ID
      const grant = await services.ports.getApprovalGrantByRequestId(writerPrincipal, requestId);
      assert.ok(grant);
      assert.equal(grant.requestId, requestId);
      assert.equal(grant.consumedAt, null);
      assert.equal(grant.revokedAt, null);

      // 5. Outsider is denied from viewing request
      await assert.rejects(
        async () => {
          await services.ports.getApprovalRequest(outsiderPrincipal, requestId);
        },
        (err) => err instanceof ForbiddenError
      );
    });

    it('allows requester to cancel own approval request', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resourceId = env.resourceId;

      await services.resource.createField(
        resourceId,
        'DATABASE_URL',
        'postgres://test',
        ownerPrincipal
      );

      const createRes = await services.ports.createApprovalRequest(
        writerPrincipal,
        resourceId,
        'secret.value.read',
        'DATABASE_URL'
      );
      assert.ok(createRes.request);

      const cancelRes = await services.ports.cancelApprovalRequest(
        writerPrincipal,
        createRes.request.id
      );
      assert.ok(cancelRes.success);

      const req = await services.ports.getApprovalRequest(writerPrincipal, createRes.request.id);
      assert.ok(req);
      assert.equal(req.status, 'CANCELLED');
    });

    it('enforces project.view scope and rejects RESOURCE_API_KEY on listProjects', async () => {
      await assert.rejects(
        services.ports.listProjects({
          type: 'RESOURCE_API_KEY',
          id: 'res-key-1',
          subjectId: 'res-1',
          authKind: 'API_KEY',
          scopes: ['project.view', 'request.create'],
        }),
        ForbiddenError
      );

      await assert.rejects(
        services.ports.listProjects({
          type: 'PAWTHY_TOKEN',
          id: 'tok-1',
          subjectId: 'user-owner',
          actorDiscordId: 'user-owner',
          authKind: 'PAWTHY',
          audience: 'cli',
          scopes: ['request.create'],
        }),
        ForbiddenError
      );
    });

    it('enforces request.create capability on createApprovalRequest', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'App' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);

      await assert.rejects(
        services.ports.createApprovalRequest(
          {
            type: 'PAWTHY_TOKEN',
            id: 'tok-no-req',
            subjectId: 'user-writer',
            actorDiscordId: 'user-writer',
            authKind: 'PAWTHY',
            audience: 'cli',
            scopes: ['project.view'],
          },
          env.resourceId,
          'secret.value.read',
          'DATABASE_URL'
        ),
        ForbiddenError
      );
    });

    it('rejects unscoped bulk-secret grants and requests (P1-5)', async () => {
      const project = await services.ports.createProject(ownerPrincipal, { name: 'ScopedApp' });
      const env = await services.ports.createEnvironment(ownerPrincipal, {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);

      // Grant-based revealSecrets without keys must fail closed
      await assert.rejects(
        services.ports.revealSecrets(ownerPrincipal, project.id, env.id, {
          grantId: '00000000-0000-4000-8000-000000000001',
        }),
        ForbiddenError
      );

      // Request creation for secret.value.read without explicit keys fails closed
      const res = await services.ports.createApprovalRequest(
        writerPrincipal,
        env.resourceId,
        'secret.value.read',
        null
      );
      assert.equal(res.success, false);
    });
  });
});
