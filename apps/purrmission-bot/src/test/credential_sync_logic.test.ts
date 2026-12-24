import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { Prisma } from '@prisma/client';
import { createServices, Services } from '../domain/services.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import {
  ProjectRepository,
  ResourceRepository,
  GuardianRepository,
  ResourceFieldRepository,
  AuthRepository,
  TOTPRepository,
  AuditRepository,
} from '../domain/repositories.js';
import {
  Project,
  Environment,
  Resource,
  Guardian,
  ResourceField,
  CreateProjectInput,
  CreateEnvironmentInput,
  CreateResourceInput,
  AddGuardianInput,
  CreateResourceFieldInput,
  ProjectMember,
  CreateProjectMemberInput,
  ProjectMemberRole,
  CreateAuditLogInput,
  ResourceMetadata,
} from '../domain/models.js';
import { randomUUID } from 'crypto';
import {
  InMemoryApprovalGrantRepository,
  InMemoryApprovalRequestRepository,
  InMemoryCallbackDestinationRepository,
  InMemoryCredentialRepository,
  InMemoryOutboxRepository,
} from '../domain/repositories.mock.js';

// --- In-Memory Repository Implementations ---

class MemProjectRepo implements ProjectRepository {
  projects: Project[] = [];
  environments: Environment[] = [];
  members: ProjectMember[] = [];

  async createProject(input: CreateProjectInput): Promise<Project> {
    const p: Project = {
      id: randomUUID(),
      ...input,
      description: input.description || null,
      policyVersion: randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.projects.push(p);
    return p;
  }
  async listProjectsByOwner(ownerId: string): Promise<Project[]> {
    return this.projects.filter((p) => p.ownerId === ownerId);
  }
  async findById(id: string): Promise<Project | null> {
    return this.projects.find((p) => p.id === id) || null;
  }
  async getEnvironmentById(projectId: string, envId: string): Promise<Environment | null> {
    return this.environments.find((e) => e.projectId === projectId && e.id === envId) || null;
  }
  async createEnvironment(
    input: CreateEnvironmentInput & { resourceId: string }
  ): Promise<Environment> {
    const e: Environment = {
      id: randomUUID(),
      ...input,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.environments.push(e);
    return e;
  }
  async addMember(input: CreateProjectMemberInput): Promise<ProjectMember> {
    const member: ProjectMember = {
      id: randomUUID(),
      projectId: input.projectId,
      userId: input.userId,
      role: input.role || 'READER',
      addedBy: input.addedBy,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.members.push(member);
    return member;
  }
  async removeMember(projectId: string, userId: string): Promise<void> {
    this.members = this.members.filter((m) => !(m.projectId === projectId && m.userId === userId));
  }
  async getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    const member = this.members.find((m) => m.projectId === projectId && m.userId === userId);
    return member?.role ?? null;
  }
  async listMembers(projectId: string): Promise<ProjectMember[]> {
    return this.members.filter((m) => m.projectId === projectId);
  }
  async listEnvironments(projectId: string): Promise<Environment[]> {
    return this.environments.filter((e) => e.projectId === projectId);
  }
  async findEnvironment(projectId: string, slug: string): Promise<Environment | null> {
    return this.environments.find((e) => e.projectId === projectId && e.slug === slug) || null;
  }
  async findEnvironmentByResourceId(resourceId: string): Promise<Environment | null> {
    return this.environments.find((e) => e.resourceId === resourceId) || null;
  }
  async listMembershipsByUser(userId: string): Promise<ProjectMember[]> {
    return this.members.filter((m) => m.userId === userId);
  }
}

class MemResourceRepo implements ResourceRepository {
  resources: Resource[] = [];

  async create(input: CreateResourceInput, _tx?: Prisma.TransactionClient): Promise<Resource> {
    const r: Resource = {
      id: input.id ?? randomUUID(),
      name: input.name,
      mode: input.mode,
      version: input.version ?? randomUUID(),
      totpLinkVersion: input.totpLinkVersion ?? randomUUID(),
      createdAt: new Date(),
    };
    this.resources.push(r);
    return r;
  }
  async findById(id: string): Promise<Resource | null> {
    return this.resources.find((r) => r.id === id) || null;
  }
  async update(
    _id: string,
    _data: Partial<Resource>,
    _tx?: Prisma.TransactionClient
  ): Promise<Resource> {
    throw new Error('Not implemented');
  }
  async findManyByIds(ids: string[], query?: string): Promise<Resource[]> {
    const normalizedQuery = query?.toLowerCase();
    return this.resources.filter(
      (r) =>
        ids.includes(r.id) && (!normalizedQuery || r.name.toLowerCase().includes(normalizedQuery))
    );
  }
  async findMetadataById(id: string): Promise<ResourceMetadata | null> {
    const resource = await this.findById(id);
    if (!resource) return null;
    const { name, mode, totpAccountId, version, totpLinkVersion, createdAt } = resource;
    return { id, name, mode, totpAccountId, version, totpLinkVersion, createdAt };
  }
  async findMetadataManyByIds(ids: string[]): Promise<ResourceMetadata[]> {
    return (await Promise.all(ids.map((id) => this.findMetadataById(id)))).filter(
      (resource) => resource !== null
    );
  }
}

class MemGuardianRepo implements GuardianRepository {
  guardians: Guardian[] = [];

  async add(input: AddGuardianInput, _tx?: Prisma.TransactionClient): Promise<Guardian> {
    const g: Guardian = { ...input, id: input.id ?? randomUUID(), createdAt: new Date() };
    this.guardians.push(g);
    return g;
  }
  async findByResourceId(resourceId: string): Promise<Guardian[]> {
    return this.guardians.filter((g) => g.resourceId === resourceId);
  }
  async list(resourceId: string): Promise<Guardian[]> {
    return this.findByResourceId(resourceId);
  }
  async findByResourceAndUser(resourceId: string, userId: string): Promise<Guardian | null> {
    return (
      this.guardians.find((g) => g.resourceId === resourceId && g.discordUserId === userId) || null
    );
  }
  async remove(resourceId: string, userId: string, _tx?: Prisma.TransactionClient): Promise<void> {
    this.guardians = this.guardians.filter(
      (g) => !(g.resourceId === resourceId && g.discordUserId === userId)
    );
  }
  async findByUserId(discordUserId: string): Promise<Guardian[]> {
    return this.guardians.filter((g) => g.discordUserId === discordUserId);
  }
}

class MemFieldRepo implements ResourceFieldRepository {
  fields: ResourceField[] = [];

  async create(
    input: CreateResourceFieldInput,
    _tx?: Prisma.TransactionClient
  ): Promise<ResourceField> {
    const f: ResourceField = {
      id: randomUUID(),
      ...input,
      version: randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.fields.push(f);
    return f;
  }
  async findByResourceId(resourceId: string): Promise<ResourceField[]> {
    return this.fields.filter((f) => f.resourceId === resourceId);
  }
  async findByResourceAndName(resourceId: string, name: string): Promise<ResourceField | null> {
    return this.fields.find((f) => f.resourceId === resourceId && f.name === name) || null;
  }
  async update(id: string, value: string, _tx?: Prisma.TransactionClient): Promise<ResourceField> {
    const f = this.fields.find((f) => f.id === id);
    if (!f) throw new Error('Not found');
    f.value = value;
    f.version = randomUUID();
    return f;
  }
  async delete(id: string, _tx?: Prisma.TransactionClient): Promise<void> {
    this.fields = this.fields.filter((f) => f.id !== id);
  }
  async findById(id: string): Promise<ResourceField | null> {
    return this.fields.find((f) => f.id === id) || null;
  }
  async findMetadataByResourceId(resourceId: string) {
    return this.fields
      .filter((field) => field.resourceId === resourceId)
      .map(({ id, resourceId: fieldResourceId, name, version, createdAt, updatedAt }) => ({
        id,
        resourceId: fieldResourceId,
        name,
        version,
        createdAt,
        updatedAt,
      }));
  }
  async findMetadataByResourceAndName(resourceId: string, name: string) {
    const field = this.fields.find((item) => item.resourceId === resourceId && item.name === name);
    if (!field) return null;
    return {
      id: field.id,
      resourceId: field.resourceId,
      name: field.name,
      version: field.version,
      createdAt: field.createdAt,
      updatedAt: field.updatedAt,
    };
  }
}

// --- Smoke Test ---

describe('Credential Sync Logic Smoke Test', () => {
  let services: Services;

  // Repos
  const projectRepo = new MemProjectRepo();
  const resourceRepo = new MemResourceRepo();
  const guardianRepo = new MemGuardianRepo();
  const fieldRepo = new MemFieldRepo();
  let approvalRepo = new InMemoryApprovalRequestRepository();
  let grantRepo = new InMemoryApprovalGrantRepository();
  const outboxRepo = new InMemoryOutboxRepository();

  // Mock unnecessary repos
  const authRepo = {} as AuthRepository;
  const totpRepo = {} as TOTPRepository;
  const auditRepo: AuditRepository = {
    create: async (input: CreateAuditLogInput) => {
      return input;
    },
    replace: async (input: CreateAuditLogInput) => input,
    findByScope: async () => [],
  };

  const repositories = {
    transaction: async <T>(
      callback: (tx: import('@prisma/client').Prisma.TransactionClient) => Promise<T>
    ) => callback({} as import('@prisma/client').Prisma.TransactionClient),
    projects: projectRepo,
    resources: resourceRepo,
    guardians: guardianRepo,
    resourceFields: fieldRepo,
    approvalRequests: approvalRepo,
    auth: authRepo,
    totp: totpRepo,
    audit: auditRepo,
    outbox: outboxRepo,
    credentials: new InMemoryCredentialRepository(),
    approvalGrants: grantRepo,
    callbackDestinations: new InMemoryCallbackDestinationRepository(),
  };

  beforeEach(() => {
    // Reset state
    projectRepo.projects = [];
    projectRepo.environments = [];
    projectRepo.members = [];
    resourceRepo.resources = [];
    guardianRepo.guardians = [];
    fieldRepo.fields = [];
    approvalRepo = new InMemoryApprovalRequestRepository();
    grantRepo = new InMemoryApprovalGrantRepository();
    repositories.approvalRequests = approvalRepo;
    repositories.approvalGrants = grantRepo;
    repositories.outbox = new InMemoryOutboxRepository();
    repositories.callbackDestinations = new InMemoryCallbackDestinationRepository();

    services = createServices({ repositories });
  });

  it('should handle full credential sync flow: Project -> Env -> Secret -> Approval -> Access', async () => {
    const ownerId = 'owner-123';
    const guardianId = 'guardian-456';

    // 1. Create Project
    const owner = createDiscordPrincipal(ownerId);
    const project = await services.project.createProject(
      { name: 'smoke-test-proj', ownerId, description: 'A test project' },
      owner
    );
    assert.ok(project);
    assert.strictEqual(project.name, 'smoke-test-proj');

    // 2. Create Environment
    const env = await services.project.createEnvironment(
      { name: 'Development', slug: 'dev', projectId: project.id },
      owner
    );
    assert.ok(env);
    assert.ok(env.resourceId);

    // Verify Resource was created and Owner assigned
    const resource = await services.resource.getResource(env.resourceId);
    assert.ok(resource);
    assert.strictEqual(resource.name, 'smoke-test-proj:Development'); // Check naming convention

    const ownerGuardian = await services.resource.isGuardian(resource.id, ownerId);
    assert.strictEqual(ownerGuardian, true, 'Project owner should be Resource owner');

    // 3. Upsert Secret (as Owner)
    await services.resource.upsertField(resource.id, 'API_KEY', 'secret-val-123');
    const fields = await services.resource.listFields(resource.id);
    assert.strictEqual(fields.length, 1);
    assert.strictEqual(fields[0].name, 'API_KEY');
    assert.strictEqual(fields[0].value, 'secret-val-123'); // value is technically encrypted in real repo, here plain

    // 4. Guardian Access Flow
    // 4a. Add Guardian
    await services.resource.addGuardian(resource.id, guardianId, ownerId);
    const isGuardian = await services.resource.isGuardian(resource.id, guardianId);
    assert.strictEqual(isGuardian, true);

    // 4b. Guardian attempts to access (Simulate API Logic: call approval.findActiveApproval)
    let activeApproval = await services.approval.findActiveApproval(
      resource.id,
      guardianId,
      'secret.value.read',
      'API_KEY'
    );
    assert.strictEqual(activeApproval, null, 'Should be no active approval initially');

    // 4c. Create Request (Simulate API Logic)
    const requestResult = await services.approval.createApprovalRequest({
      resourceId: resource.id,
      principal: createDiscordPrincipal(guardianId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
      reason: 'Test Access',
    });
    assert.strictEqual(requestResult.success, true);
    assert.ok(requestResult.request);
    const reqId = requestResult.request.id;

    // Verify Pending State
    activeApproval = await services.approval.findActiveApproval(
      resource.id,
      guardianId,
      'secret.value.read',
      'API_KEY'
    );
    assert.ok(activeApproval);
    assert.strictEqual(activeApproval.status, 'PENDING');

    // 4d. Owner Approves
    await services.approval.recordDecision(reqId, 'APPROVE', createDiscordPrincipal(ownerId));

    // Verify Approved State
    activeApproval = await services.approval.findActiveApproval(
      resource.id,
      guardianId,
      'secret.value.read',
      'API_KEY'
    );
    assert.ok(activeApproval);
    assert.strictEqual(activeApproval.status, 'APPROVED');

    // 5. Cleanup / Remove Guardian
    await services.resource.removeGuardian(resource.id, ownerId, guardianId);
    const isGuardianAfter = await services.resource.isGuardian(resource.id, guardianId);
    assert.strictEqual(isGuardianAfter, false);
  });

  it('should support auto-expiration of pending approval requests', async () => {
    const ownerId = 'owner-123';
    const requesterId = 'user-555';

    // Create a project and environment first
    const owner = createDiscordPrincipal(ownerId);
    const project = await services.project.createProject(
      { name: 'expiry-test-proj', ownerId },
      owner
    );
    const env = await services.project.createEnvironment(
      { name: 'Development', slug: 'dev', projectId: project.id },
      owner
    );
    assert.ok(env.resourceId, 'env.resourceId must be defined');
    const resourceId = env.resourceId;

    await services.resource.upsertField(resourceId, 'API_KEY', 'secret-val-123');

    // 4c. Create approval request with default expiration (24h)
    const result = await services.approval.createApprovalRequest({
      resourceId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.strictEqual(result.success, true);
    assert.ok(result.request);
    assert.ok(result.request.expiresAt);

    // Verify default expiration is roughly 24 hours in the future
    const diffMs = result.request.expiresAt.getTime() - Date.now();
    const expectedDiffMs = 24 * 60 * 60 * 1000;
    assert.ok(
      Math.abs(diffMs - expectedDiffMs) < 5000,
      'Expiration should be roughly 24 hours in the future'
    );

    // Verify active approval request is returned
    let active = await services.approval.findActiveApproval(
      resourceId,
      requesterId,
      'secret.value.read',
      'API_KEY'
    );
    assert.ok(active);
    assert.strictEqual(active.id, result.request.id);

    // Now, let's manually modify the request in the repo to be expired (expiresAt in the past)
    const requestId = result.request.id;
    const rawReq = await approvalRepo.findById(requestId);
    assert.ok(rawReq);
    rawReq.expiresAt = new Date(Date.now() - 60000); // 1 minute ago

    // Verify that findActiveApproval now ignores this request because it is expired
    active = await services.approval.findActiveApproval(
      resourceId,
      requesterId,
      'secret.value.read',
      'API_KEY'
    );
    assert.strictEqual(active, null, 'Expired request should be ignored');

    // Run cleanupExpiredRequests and verify status changes to EXPIRED
    const expiredCount = await services.approval.cleanupExpiredRequests();
    assert.strictEqual(expiredCount, 1);
    assert.strictEqual(rawReq.status, 'EXPIRED');

    // Verify that creation fails with non-positive expiresInMs
    const invalidResult = await services.approval.createApprovalRequest({
      resourceId,
      principal: createDiscordPrincipal(requesterId),
      expiresInMs: 0,
    });
    assert.strictEqual(invalidResult.success, false);
    assert.strictEqual(invalidResult.error, 'expiresInMs must be a positive number');
  });
});
