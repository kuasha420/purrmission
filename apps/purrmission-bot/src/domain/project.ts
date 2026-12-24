import {
  ProjectRepository,
  type CredentialRepository,
  type GuardianRepository,
  type ResourceRepository,
} from './repositories.js';
import {
  Project,
  Environment,
  CreateProjectInput,
  CreateEnvironmentInput,
  ResourceNotFoundError,
  ProjectMember,
  ProjectMemberRole,
  Principal,
} from './models.js';
import { type Prisma } from '@prisma/client';
import { AuditService } from './audit.js';
import { correlationStorage } from '../logging/correlationContext.js';

export class ProjectService {
  constructor(
    private readonly projectRepo: ProjectRepository,
    private readonly resourceService: {
      createResource: (
        name: string,
        principal: Principal,
        tx?: Prisma.TransactionClient
      ) => Promise<{ resource: { id: string }; plaintextApiKey: string }>;
    },
    private readonly audit: AuditService,
    private readonly transaction: <T>(
      callback: (tx: Prisma.TransactionClient) => Promise<T>
    ) => Promise<T>,
    private readonly extraRepos?: {
      resources?: ResourceRepository;
      guardians?: GuardianRepository;
      credentials?: CredentialRepository;
    }
  ) {
    if (!audit) throw new TypeError('ProjectService requires an audit dependency.');
  }

  private async runTransaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.transaction(callback);
  }

  async createProject(input: CreateProjectInput, principal: Principal): Promise<Project> {
    if (input.ownerId !== principal.subjectId) {
      throw new Error('Project owner must match the authenticated principal.');
    }
    return this.runTransaction(async (tx) => {
      const project = await this.projectRepo.createProject(input, tx);
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_CREATE',
          surface: 'DOMAIN',
          operation: 'project.create',
          outcomeCode: 'SUCCESS',
          capability: 'project.create',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'PROJECT',
          targetId: project.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId: project.id,
          payload: {},
        },
        tx
      );
      return project;
    });
  }

  async listProjects(userId: string): Promise<Project[]> {
    const owned = await this.projectRepo.listProjectsByOwner(userId);
    const memberships = await this.projectRepo.listMembershipsByUser(userId);

    const projectsMap = new Map<string, Project>();
    for (const p of owned) {
      projectsMap.set(p.id, p);
    }

    for (const m of memberships) {
      if (!projectsMap.has(m.projectId)) {
        const p = await this.projectRepo.findById(m.projectId);
        if (p) {
          projectsMap.set(p.id, p);
        }
      }
    }

    return Array.from(projectsMap.values());
  }

  async getProject(id: string): Promise<Project | null> {
    return this.projectRepo.findById(id);
  }

  async updateProject(
    id: string,
    data: { name?: string; description?: string | null },
    principal: Principal
  ): Promise<Project> {
    return this.runTransaction(async (tx) => {
      const updated = await this.projectRepo.updateProject(id, data, tx);
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'project.update',
          outcomeCode: 'SUCCESS',
          capability: 'project.update',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId: id,
          payload: {},
        },
        tx
      );
      return updated;
    });
  }

  async deleteProject(id: string, principal: Principal): Promise<void> {
    await this.runTransaction(async (tx) => {
      const environments = await this.projectRepo.listEnvironments(id, tx);
      const linkedResourceIds = environments.flatMap((env) =>
        env.resourceId ? [env.resourceId] : []
      );
      await this.projectRepo.deleteProject(id, tx);
      for (const resourceId of linkedResourceIds) {
        if (this.extraRepos?.credentials) {
          await this.extraRepos.credentials.revokeByTarget(
            'RESOURCE',
            resourceId,
            'Parent project deleted',
            tx
          );
        }
        if (this.extraRepos?.resources) {
          await this.extraRepos.resources.delete(resourceId, tx);
        }
      }
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_DELETE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'project.delete',
          outcomeCode: 'SUCCESS',
          capability: 'project.delete',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId: id,
          payload: {},
        },
        tx
      );
    });
  }

  async transferProject(id: string, newOwnerId: string, principal: Principal): Promise<Project> {
    return this.runTransaction(async (tx) => {
      const environments = await this.projectRepo.listEnvironments(id, tx);
      const linkedResourceIds = environments.flatMap((env) =>
        env.resourceId ? [env.resourceId] : []
      );
      const transferred = await this.projectRepo.transferProject(id, newOwnerId, tx);
      for (const resourceId of linkedResourceIds) {
        if (this.extraRepos?.guardians) {
          await this.extraRepos.guardians.reconcileLinkedOwnerMirrors(resourceId, newOwnerId, tx);
        }
      }
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_TRANSFER',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'project.transfer',
          outcomeCode: 'SUCCESS',
          capability: 'project.transfer',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId: id,
          payload: { newOwnerId },
        },
        tx
      );
      return transferred;
    });
  }

  async createEnvironment(
    input: CreateEnvironmentInput,
    principal: Principal
  ): Promise<Environment & { resourceApiKey: string }> {
    // 1. Get Project to find owner
    const project = await this.getProject(input.projectId);
    if (!project) throw new ResourceNotFoundError('Project not found');
    if (project.ownerId !== principal.subjectId) {
      throw new Error('Only the project owner can create environments.');
    }

    return this.runTransaction(async (tx) => {
      // 2. Create Resource for this environment inside the transaction
      const resourceName = `${project.name}:${input.name}`; // e.g., web-app:dev
      const { resource, plaintextApiKey } = await this.resourceService.createResource(
        resourceName,
        principal,
        tx
      );

      // 3. Create Environment linked to Resource inside the transaction
      const environment = await this.projectRepo.createEnvironment(
        {
          ...input,
          resourceId: resource.id,
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'ENVIRONMENT_CREATE',
          surface: 'DOMAIN',
          operation: 'environment.create',
          outcomeCode: 'SUCCESS',
          capability: 'environment.create',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'ENVIRONMENT',
          targetId: environment.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId: project.id,
          environmentId: environment.id,
          resourceId: resource.id,
          payload: { slug: environment.slug },
        },
        tx
      );
      return { ...environment, resourceApiKey: plaintextApiKey };
    });
  }

  async listEnvironments(projectId: string): Promise<Environment[]> {
    return this.projectRepo.listEnvironments(projectId);
  }

  async getEnvironment(projectId: string, slug: string): Promise<Environment | null> {
    return this.projectRepo.findEnvironment(projectId, slug);
  }

  async getEnvironmentById(projectId: string, envId: string): Promise<Environment | null> {
    return this.projectRepo.getEnvironmentById(projectId, envId);
  }

  async findEnvironmentByResourceId(resourceId: string): Promise<Environment | null> {
    return this.projectRepo.findEnvironmentByResourceId(resourceId);
  }

  async updateEnvironment(
    projectId: string,
    envId: string,
    data: { name?: string; slug?: string },
    principal: Principal,
    reasonCode: 'OWNER' | 'WRITER' = 'OWNER'
  ): Promise<Environment> {
    return this.runTransaction(async (tx) => {
      const updated = await this.projectRepo.updateEnvironment(projectId, envId, data, tx);
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'ENVIRONMENT_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'environment.update',
          outcomeCode: 'SUCCESS',
          capability: 'environment.update',
          decisionCode: 'ALLOW',
          reasonCode,
          authoritySources: [reasonCode === 'OWNER' ? 'PROJECT_OWNER' : 'PROJECT_WRITER'],
          targetType: 'ENVIRONMENT',
          targetId: envId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          environmentId: envId,
          resourceId: updated.resourceId ?? null,
          payload: { slug: updated.slug },
        },
        tx
      );
      return updated;
    });
  }

  async deleteEnvironment(projectId: string, envId: string, principal: Principal): Promise<void> {
    const existing = await this.projectRepo.getEnvironmentById(projectId, envId);
    if (!existing) {
      throw new ResourceNotFoundError('Environment not found');
    }

    await this.runTransaction(async (tx) => {
      await this.projectRepo.deleteEnvironment(projectId, envId, tx);
      if (existing.resourceId) {
        if (this.extraRepos?.credentials) {
          await this.extraRepos.credentials.revokeByTarget(
            'RESOURCE',
            existing.resourceId,
            'Parent environment deleted',
            tx
          );
        }
        if (this.extraRepos?.resources) {
          await this.extraRepos.resources.delete(existing.resourceId, tx);
        }
      }
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'ENVIRONMENT_DELETE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'environment.delete',
          outcomeCode: 'SUCCESS',
          capability: 'environment.delete',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'ENVIRONMENT',
          targetId: envId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          environmentId: envId,
          resourceId: existing.resourceId ?? null,
          payload: {},
        },
        tx
      );
    });
  }

  async updateMemberRole(
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
    principal: Principal
  ): Promise<ProjectMember | null> {
    return this.runTransaction(async (tx) => {
      const updated = await this.projectRepo.updateMemberRole(projectId, userId, role, tx);
      if (!updated) return null;
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_MEMBER_ADD',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'project.member.update',
          outcomeCode: 'SUCCESS',
          capability: 'project.members.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: projectId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          payload: { memberUserId: userId, role },
        },
        tx
      );
      return updated;
    });
  }

  async addMember(
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
    principal: Principal
  ): Promise<ProjectMember> {
    return this.runTransaction(async (tx) => {
      const member = await this.projectRepo.addMember(
        { projectId, userId, role, addedBy: principal.subjectId },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_MEMBER_ADD',
          surface: 'DOMAIN',
          operation: 'project.member.add',
          outcomeCode: 'SUCCESS',
          capability: 'project.members.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: projectId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          payload: { memberUserId: userId, role },
        },
        tx
      );
      return member;
    });
  }

  async removeMember(projectId: string, userId: string, principal: Principal): Promise<void> {
    await this.runTransaction(async (tx) => {
      await this.projectRepo.removeMember(projectId, userId, tx);
      await this.audit.log(
        {
          eventFamily: 'PROJECT_MEMBERSHIP',
          eventType: 'PROJECT_MEMBER_REMOVE',
          surface: 'DOMAIN',
          operation: 'project.member.remove',
          outcomeCode: 'SUCCESS',
          capability: 'project.members.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          targetType: 'PROJECT',
          targetId: projectId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          payload: { memberUserId: userId },
        },
        tx
      );
    });
  }

  async getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    return this.projectRepo.getMemberRole(projectId, userId);
  }

  async listMembers(projectId: string): Promise<ProjectMember[]> {
    return this.projectRepo.listMembers(projectId);
  }
}
