import type {
  DomainPorts,
  CreateProjectDTO,
  UpdateProjectDTO,
  UpdateEnvironmentDTO,
  AddMemberDTO,
  CreateEnvironmentDTO,
  BatchSetSecretsDTO,
  CallbackDestinationDTO,
} from './ports.js';
import { ForbiddenError, NotFoundError, ConflictError, ValidationError } from './ports.js';
import type {
  Principal,
  Project,
  Environment,
  ApprovalRequest,
  ApprovalGrant,
  ProjectMember,
  EvaluationResult,
} from './models.js';
import type { Repositories } from './repositories.js';
import { audienceForPrincipal, authFamilyForPrincipal, validatePrincipal } from './principal.js';
import { hasCapability } from './policy.js';
import { ProjectService } from './project.js';
import { ApprovalService } from './services/approval.service.js';
import { CallbackDestinationService } from './services/callback.service.js';
import { ResourceService } from './services/resource.service.js';
import { AuditService } from './audit.js';
import { AccessDeniedError } from './auth.js';
import { resolveTargetVersions } from './target_versions.js';
import { correlationStorage } from '../logging/correlationContext.js';
import { logger } from '../logging/logger.js';

export class DomainPortsImpl implements DomainPorts {
  private readonly callbackDestinationService: CallbackDestinationService;

  constructor(
    private readonly projectService: ProjectService,
    private readonly resourceService: ResourceService,
    private readonly approvalService: ApprovalService,
    private readonly audit: AuditService,
    private readonly repositories: Repositories,
    callbackDestinationService?: CallbackDestinationService
  ) {
    if (!audit) throw new TypeError('DomainPortsImpl requires an audit dependency.');
    this.callbackDestinationService =
      callbackDestinationService ??
      new CallbackDestinationService(repositories, audit, repositories.transaction);
  }

  private async throwProjectVisibilityAwareDenied(
    principal: Principal,
    projectId: string,
    explanation: string
  ): Promise<never> {
    const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
      projectId,
    });
    if (!viewAuth.allowed) {
      throw new NotFoundError('Project not found');
    }
    throw new ForbiddenError(explanation);
  }

  private ensureValidPrincipal(principal: Principal): void {
    const res = validatePrincipal(principal);
    if (!res.valid) {
      throw new ForbiddenError(res.safeExplanation ?? 'Invalid principal authentication');
    }
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------
  async createProject(
    principal: Principal,
    dto: CreateProjectDTO,
    correlationId?: string
  ): Promise<Project> {
    this.ensureValidPrincipal(principal);
    const auth = await hasCapability(this.repositories, principal, 'project.create');
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.create',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: 'new',
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      throw new ForbiddenError(auth.safeExplanation);
    }
    return this.projectService.createProject(
      {
        name: dto.name,
        description: dto.description ?? undefined,
        ownerId: principal.subjectId,
      },
      principal
    );
  }

  async listProjects(principal: Principal, correlationId?: string): Promise<Project[]> {
    this.ensureValidPrincipal(principal);
    if (principal.type === 'RESOURCE_API_KEY') {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.view',
        outcomeCode: 'DENIED',
        decisionCode: 'DENY',
        reasonCode: 'INVALID_AUTH',
        authoritySources: [],
        targetType: 'PROJECT',
        targetId: 'list',
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        correlationId,
        payload: { reason: 'Resource API keys cannot list projects.' },
      });
      throw new ForbiddenError('Resource API keys cannot list projects.');
    }
    if (principal.type === 'SERVICE') {
      return [];
    }
    if (principal.scopes && !principal.scopes.includes('project.view')) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.view',
        outcomeCode: 'DENIED',
        decisionCode: 'DENY',
        reasonCode: 'INSUFFICIENT_SCOPES',
        authoritySources: [],
        targetType: 'PROJECT',
        targetId: 'list',
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        correlationId,
        payload: { reason: 'Credential lacks the required project.view capability scope.' },
      });
      throw new ForbiddenError('Credential lacks the required project.view capability scope.');
    }
    return this.projectService.listProjects(principal.subjectId);
  }

  async getProject(
    principal: Principal,
    projectId: string,
    correlationId?: string
  ): Promise<Project | null> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) return null;

    const auth = await hasCapability(this.repositories, principal, 'project.view', { projectId });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.view',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      throw new NotFoundError('Project not found');
    }
    return project;
  }

  async updateProject(
    principal: Principal,
    projectId: string,
    dto: UpdateProjectDTO,
    correlationId?: string
  ): Promise<Project> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.update', { projectId });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'project.update',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    return this.projectService.updateProject(projectId, dto, principal);
  }

  async deleteProject(
    principal: Principal,
    projectId: string,
    correlationId?: string
  ): Promise<void> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.delete', { projectId });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'project.delete',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    await this.projectService.deleteProject(projectId, principal);
  }

  async transferProject(
    principal: Principal,
    projectId: string,
    newOwnerId: string,
    correlationId?: string
  ): Promise<Project> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.transfer', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'project.transfer',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    if (newOwnerId === project.ownerId) {
      throw new ValidationError('New owner must be a different user than the current owner.');
    }

    return this.projectService.transferProject(projectId, newOwnerId, principal);
  }

  async addProjectMember(
    principal: Principal,
    dto: AddMemberDTO,
    correlationId?: string
  ): Promise<ProjectMember> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(dto.projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.members.manage', {
      projectId: dto.projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.member.add',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: dto.projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId: dto.projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, dto.projectId, auth.safeExplanation);
    }

    if (dto.memberUserId === project.ownerId) {
      throw new ConflictError('Project owner cannot be added as a project member.');
    }

    return this.projectService.addMember(dto.projectId, dto.memberUserId, dto.role, principal);
  }

  async updateProjectMemberRole(
    principal: Principal,
    projectId: string,
    memberUserId: string,
    role: 'WRITER' | 'READER',
    correlationId?: string
  ): Promise<ProjectMember> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.members.manage', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'project.member.update',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    if (memberUserId === project.ownerId) {
      throw new ConflictError('Cannot change the role of the project owner.');
    }

    const updated = await this.projectService.updateMemberRole(
      projectId,
      memberUserId,
      role,
      principal
    );
    if (!updated) {
      throw new NotFoundError('Project member not found');
    }
    return updated;
  }

  async removeProjectMember(
    principal: Principal,
    projectId: string,
    memberUserId: string,
    correlationId?: string
  ): Promise<void> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.members.manage', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.member.remove',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    await this.projectService.removeMember(projectId, memberUserId, principal);
  }

  async listProjectMembers(
    principal: Principal,
    projectId: string,
    correlationId?: string
  ): Promise<ProjectMember[]> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'project.members.view', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'project.members.view',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    return this.projectService.listMembers(projectId);
  }

  // ---------------------------------------------------------------------------
  // Environments
  // ---------------------------------------------------------------------------
  async createEnvironment(
    principal: Principal,
    dto: CreateEnvironmentDTO,
    correlationId?: string
  ): Promise<Environment> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(dto.projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'environment.create', {
      projectId: dto.projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'environment.create',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: dto.projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId: dto.projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, dto.projectId, auth.safeExplanation);
    }

    return this.projectService.createEnvironment(
      {
        projectId: dto.projectId,
        name: dto.name,
        slug: dto.slug,
      },
      principal
    );
  }

  async listEnvironments(
    principal: Principal,
    projectId: string,
    correlationId?: string
  ): Promise<Environment[]> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const auth = await hasCapability(this.repositories, principal, 'environment.view', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'environment.view',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    return this.projectService.listEnvironments(projectId);
  }

  async getEnvironment(
    principal: Principal,
    projectId: string,
    envSlug: string,
    correlationId?: string
  ): Promise<Environment | null> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) return null;

    const auth = await hasCapability(this.repositories, principal, 'environment.view', {
      projectId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'environment.view',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'PROJECT',
        targetId: projectId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    return this.projectService.getEnvironment(projectId, envSlug);
  }

  async getEnvironmentById(
    principal: Principal,
    projectId: string,
    envId: string,
    correlationId?: string
  ): Promise<Environment | null> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) return null;

    const auth = await hasCapability(this.repositories, principal, 'environment.view', {
      projectId,
      environmentId: envId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'environment.view',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'ENVIRONMENT',
        targetId: envId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        environmentId: envId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    return this.projectService.getEnvironmentById(projectId, envId);
  }

  async updateEnvironment(
    principal: Principal,
    projectId: string,
    envId: string,
    dto: UpdateEnvironmentDTO,
    correlationId?: string
  ): Promise<Environment> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const env = await this.projectService.getEnvironmentById(projectId, envId);
    if (!env) {
      const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
        projectId,
      });
      if (!viewAuth.allowed) throw new NotFoundError('Project not found');
      throw new NotFoundError('Environment not found');
    }

    const auth = await hasCapability(this.repositories, principal, 'environment.update', {
      projectId,
      environmentId: envId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'environment.update',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'ENVIRONMENT',
        targetId: envId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        environmentId: envId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    const reasonCode = auth.reasonCode === 'WRITER' ? 'WRITER' : 'OWNER';
    return this.projectService.updateEnvironment(projectId, envId, dto, principal, reasonCode);
  }

  async deleteEnvironment(
    principal: Principal,
    projectId: string,
    envId: string,
    correlationId?: string
  ): Promise<void> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const env = await this.projectService.getEnvironmentById(projectId, envId);
    if (!env) {
      const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
        projectId,
      });
      if (!viewAuth.allowed) throw new NotFoundError('Project not found');
      throw new NotFoundError('Environment not found');
    }

    const auth = await hasCapability(this.repositories, principal, 'environment.delete', {
      projectId,
      environmentId: envId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'environment.delete',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'ENVIRONMENT',
        targetId: envId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId,
        environmentId: envId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
    }

    await this.projectService.deleteEnvironment(projectId, envId, principal);
  }

  // ---------------------------------------------------------------------------
  // Secrets & Reveal Operations
  // ---------------------------------------------------------------------------
  async getSecrets(
    principal: Principal,
    _projectId: string,
    _envId: string,
    _grantId?: string
  ): Promise<Record<string, string>> {
    this.ensureValidPrincipal(principal);
    // A GET must be safe and idempotent. Secret-value redemption consumes an exact grant, so it
    // cannot be implemented by this read port. Keep the legacy boundary fail-closed until the
    // dedicated authenticated, grant-consuming POST use case is introduced (#122/#128).
    throw new ForbiddenError('Secret values require the grant-consuming redemption endpoint');
  }

  async revealSecrets(
    principal: Principal,
    projectId: string,
    envId: string,
    options?: { keys?: readonly string[]; grantId?: string },
    correlationId?: string
  ): Promise<Record<string, string>> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');

    const env = await this.projectService.getEnvironmentById(projectId, envId);
    if (!env || !env.resourceId) {
      const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
        projectId,
      });
      if (!viewAuth.allowed) {
        throw new NotFoundError('Project not found');
      }
      throw new NotFoundError('Environment not found');
    }

    const resourceId = env.resourceId;

    let directDecision: EvaluationResult | null = null;
    if (options?.grantId) {
      const suppliedGrant = await this.repositories.approvalGrants.findById(options.grantId);
      const isOwnGrantForResource = Boolean(
        suppliedGrant &&
        suppliedGrant.resourceId === resourceId &&
        suppliedGrant.requesterId === principal.subjectId
      );
      const ensureGrantErrorVisibility = async (): Promise<void> => {
        if (isOwnGrantForResource) return;
        const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
          projectId,
        });
        if (!viewAuth.allowed) {
          throw new NotFoundError('Project not found');
        }
      };

      if (!options.keys || options.keys.length === 0) {
        await ensureGrantErrorVisibility();
        throw new ForbiddenError('Grant-based secret reveal requires explicit key(s).');
      }
      // Delegated access via grant
      const versions = await resolveTargetVersions(
        this.repositories,
        resourceId,
        'secret.value.read',
        null,
        options.keys
      );
      if (!versions) {
        await ensureGrantErrorVisibility();
        throw new ForbiddenError('Failed to resolve target versions for grant consumption');
      }

      const authFamily = authFamilyForPrincipal(principal);
      const audience = audienceForPrincipal(principal);

      try {
        await this.approvalService.consumeGrant(
          options.grantId,
          principal,
          'secret.value.read',
          versions.targetVersion,
          versions.policyVersion,
          {
            requiredAuthFamily: authFamily,
            requiredAudience: audience,
            canonicalKeyDigest: versions.canonicalKeyDigest,
          }
        );
      } catch (err) {
        if (err instanceof AccessDeniedError || err instanceof ConflictError) {
          await ensureGrantErrorVisibility();
          throw new ForbiddenError(err.message);
        }
        throw err;
      }
    } else {
      // Direct capability evaluation
      const auth = await hasCapability(this.repositories, principal, 'secret.value.read', {
        projectId,
        resourceId,
      });
      if (!auth.allowed) {
        await this.audit.log({
          eventFamily: 'AUTHORIZATION',
          eventType: 'AUTHORIZATION_DECISION',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'secret.value.read',
          outcomeCode: 'DENIED',
          decisionCode: auth.decisionCode,
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          projectId,
          resourceId,
          correlationId,
          payload: { reason: auth.safeExplanation },
        });
        await this.throwProjectVisibilityAwareDenied(principal, projectId, auth.safeExplanation);
      }
      directDecision = auth;
    }

    const revealAuditBase = {
      eventFamily: 'SECRET_LIFECYCLE' as const,
      eventType: 'SECRET_REVEAL' as const,
      surface: correlationStorage.getStore()?.surface ?? ('DOMAIN' as const),
      operation: 'secret.value.read',
      capability: 'secret.value.read' as const,
      decisionCode: 'ALLOW' as const,
      reasonCode: options?.grantId
        ? ('GRANT' as const)
        : (directDecision?.reasonCode ?? ('OWNER' as const)),
      authoritySources: options?.grantId
        ? (['APPROVAL_GRANT'] as const)
        : (directDecision?.authoritySources ?? []),
      targetType: 'RESOURCE' as const,
      targetId: resourceId,
      actorType: principal.type,
      principalId: principal.id,
      actorId: principal.subjectId,
      authKind: principal.authKind,
      projectId,
      resourceId,
      grantId: options?.grantId ?? null,
      correlationId,
      payload: {
        projection: options?.keys && options.keys.length > 0 ? 'SELECTED_KEYS' : 'FULL_BUNDLE',
      },
    };

    // Persist fail-closed authorized-reveal intent before decrypting any secret values
    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: 'QUEUED',
    });

    // Exact key selection before decryption
    const result: Record<string, string> = {};
    try {
      if (options?.keys && options.keys.length > 0) {
        for (const key of options.keys) {
          const field = await this.repositories.resourceFields.findByResourceAndName(
            resourceId,
            key
          );
          if (field) {
            result[key] = field.value;
          }
        }
      } else {
        const fieldMetas =
          await this.repositories.resourceFields.findMetadataByResourceId(resourceId);
        for (const meta of fieldMetas) {
          const field = await this.repositories.resourceFields.findByResourceAndName(
            resourceId,
            meta.name
          );
          if (field) {
            result[meta.name] = field.value;
          }
        }
      }
    } catch (err) {
      try {
        await this.audit.log({
          ...revealAuditBase,
          authoritySources: [...revealAuditBase.authoritySources],
          outcomeCode: 'FAILURE',
        });
      } catch (auditErr) {
        logger.error('Failed to record SECRET_REVEAL failure outcome', {
          projectId,
          resourceId,
          correlationId,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      throw err;
    }

    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: 'SUCCESS',
    });

    return result;
  }

  async setSecrets(
    principal: Principal,
    dto: BatchSetSecretsDTO,
    correlationId?: string
  ): Promise<void> {
    this.ensureValidPrincipal(principal);
    const project = await this.projectService.getProject(dto.projectId);
    if (!project) throw new NotFoundError('Project not found');

    const env = await this.projectService.getEnvironmentById(dto.projectId, dto.envId);
    if (!env || !env.resourceId) {
      const viewAuth = await hasCapability(this.repositories, principal, 'project.view', {
        projectId: dto.projectId,
      });
      if (!viewAuth.allowed) {
        throw new NotFoundError('Project not found');
      }
      throw new NotFoundError('Environment not found');
    }

    const auth = await hasCapability(this.repositories, principal, 'secret.write', {
      projectId: dto.projectId,
      resourceId: env.resourceId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'secret.write',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: env.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        projectId: dto.projectId,
        resourceId: env.resourceId,
        correlationId,
        payload: { reason: auth.safeExplanation },
      });
      await this.throwProjectVisibilityAwareDenied(principal, dto.projectId, auth.safeExplanation);
    }

    await this.resourceService.setSecrets(env.resourceId, dto.secrets, principal);
  }

  async revealTOTP(
    principal: Principal,
    resourceId: string,
    grantId?: string,
    consentId?: string
  ): Promise<string> {
    this.ensureValidPrincipal(principal);
    return this.resourceService.revealTOTPCode(resourceId, principal, grantId, consentId);
  }

  private normalizeCallbackError(err: unknown): never {
    if (err instanceof Error && err.name === 'ForbiddenError' && !(err instanceof ForbiddenError)) {
      throw new ForbiddenError(err.message);
    }
    if (err instanceof Error && err.name === 'NotFoundError' && !(err instanceof NotFoundError)) {
      throw new NotFoundError(err.message);
    }
    throw err;
  }

  // ---------------------------------------------------------------------------
  // Webhooks & Callbacks (delegated to CallbackDestinationService; supports standalone resources)
  // ---------------------------------------------------------------------------
  async registerCallback(
    principal: Principal,
    resourceId: string,
    url: string,
    secret?: string,
    _correlationId?: string
  ): Promise<CallbackDestinationDTO> {
    this.ensureValidPrincipal(principal);
    let created;
    try {
      created = await this.callbackDestinationService.createDestination(
        { resourceId, url, secret },
        principal
      );
    } catch (err) {
      this.normalizeCallbackError(err);
    }
    return {
      id: created.destination.id,
      resourceId: created.destination.resourceId,
      url: created.destination.url,
      status: created.destination.status,
      enabled: created.destination.status === 'ACTIVE',
      createdAt: created.destination.createdAt,
      verificationToken: created.verificationToken,
      ...(created.secretGenerated ? { secret: created.secret } : {}),
    };
  }

  async verifyCallback(
    principal: Principal,
    resourceId: string,
    callbackId: string,
    verificationToken: string,
    _correlationId?: string
  ): Promise<CallbackDestinationDTO> {
    this.ensureValidPrincipal(principal);
    const viewAuth = await hasCapability(this.repositories, principal, 'resource.view', {
      resourceId,
    });
    const destination = await this.repositories.callbackDestinations.findMetadataById(callbackId);
    if (!destination || destination.resourceId !== resourceId) {
      if (!viewAuth.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new NotFoundError('Callback destination not found');
    }
    let updated;
    try {
      updated = await this.callbackDestinationService.verifyDestination(
        callbackId,
        verificationToken,
        principal
      );
    } catch (err) {
      this.normalizeCallbackError(err);
    }
    return {
      id: updated.id,
      resourceId: updated.resourceId,
      url: updated.url,
      status: updated.status,
      enabled: updated.status === 'ACTIVE',
      createdAt: updated.createdAt,
    };
  }

  async listCallbacks(
    principal: Principal,
    resourceId: string,
    _correlationId?: string
  ): Promise<CallbackDestinationDTO[]> {
    this.ensureValidPrincipal(principal);
    let dests;
    try {
      dests = await this.callbackDestinationService.listDestinations(resourceId, principal);
    } catch (err) {
      this.normalizeCallbackError(err);
    }
    return dests.map((d) => ({
      id: d.id,
      resourceId: d.resourceId,
      url: d.url,
      status: d.status,
      enabled: d.status === 'ACTIVE',
      createdAt: d.createdAt,
    }));
  }

  async deleteCallback(
    principal: Principal,
    resourceId: string,
    callbackId: string,
    _correlationId?: string
  ): Promise<void> {
    this.ensureValidPrincipal(principal);
    const auth = await hasCapability(this.repositories, principal, 'callback.destination.manage', {
      resourceId,
    });
    if (!auth.allowed) {
      const viewAuth = await hasCapability(this.repositories, principal, 'resource.view', {
        resourceId,
      });
      if (!viewAuth.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(auth.safeExplanation);
    }
    const callback = await this.repositories.callbackDestinations.findMetadataById(callbackId);
    if (!callback || callback.resourceId !== resourceId) {
      throw new NotFoundError('Callback destination not found');
    }
    try {
      await this.callbackDestinationService.deleteDestination(callbackId, principal);
    } catch (err) {
      this.normalizeCallbackError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Approvals & Grants
  // ---------------------------------------------------------------------------
  async createApprovalRequest(
    principal: Principal,
    resourceId: string,
    action: string,
    targetKey?: string | null,
    options?: {
      canonicalKeys?: readonly string[] | null;
      reason?: string;
      idempotencyKey?: string;
      constraints?: Record<string, unknown> | null;
      expiresInMs?: number;
      authFamily?: string;
      audience?: string;
    },
    correlationId?: string
  ): Promise<{ success: boolean; request?: ApprovalRequest; error?: string }> {
    this.ensureValidPrincipal(principal);
    const auth = await hasCapability(this.repositories, principal, 'request.create', {
      resourceId,
    });
    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'request.create',
        outcomeCode: 'DENIED',
        capability: 'request.create',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        correlationId: correlationId ?? principal.correlationId,
        payload: { reason: auth.safeExplanation },
      });
      throw new ForbiddenError(auth.safeExplanation);
    }
    return this.approvalService.createApprovalRequest({
      resourceId,
      principal,
      requesterId: principal.subjectId,
      requesterType: principal.type === 'SERVICE' ? 'SERVICE_PRINCIPAL' : principal.type,
      authKind: principal.authKind,
      authFamily: options?.authFamily,
      audience: options?.audience,
      action,
      targetKey: targetKey ?? null,
      canonicalKeys: options?.canonicalKeys,
      reason: options?.reason,
      idempotencyKey: options?.idempotencyKey,
      constraints: options?.constraints,
      expiresInMs: options?.expiresInMs,
    });
  }

  async recordApprovalDecision(
    principal: Principal,
    requestId: string,
    decision: 'APPROVE' | 'DENY',
    consentId?: string,
    _correlationId?: string
  ): Promise<{
    success: boolean;
    error?: string;
    errorCode?: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT';
  }> {
    this.ensureValidPrincipal(principal);
    if (principal.type === 'SERVICE') {
      throw new ForbiddenError('Service principals cannot resolve approval requests');
    }

    return this.approvalService.recordDecision(requestId, decision, principal, consentId);
  }

  async cancelApprovalRequest(
    principal: Principal,
    requestId: string,
    _correlationId?: string
  ): Promise<{
    success: boolean;
    error?: string;
    errorCode?: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT';
  }> {
    this.ensureValidPrincipal(principal);
    return this.approvalService.cancelApprovalRequest(requestId, principal);
  }

  async getApprovalRequest(
    principal: Principal,
    requestId: string,
    correlationId?: string
  ): Promise<ApprovalRequest | null> {
    this.ensureValidPrincipal(principal);
    const request = await this.approvalService.getApprovalRequest(requestId);
    if (!request) return null;

    const ownAuth = await hasCapability(this.repositories, principal, 'request.view-own', {
      requestId,
      resourceId: request.resourceId,
    });
    if (ownAuth.allowed) {
      return request;
    }

    const queueAuth = await hasCapability(this.repositories, principal, 'request.queue.view', {
      requestId,
      resourceId: request.resourceId,
    });
    if (queueAuth.allowed) {
      return request;
    }

    const explanation = queueAuth.safeExplanation ?? 'Permission denied';
    await this.audit.log({
      eventFamily: 'AUTHORIZATION',
      eventType: 'AUTHORIZATION_DECISION',
      surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
      operation: 'request.view',
      outcomeCode: 'DENIED',
      decisionCode: queueAuth.decisionCode,
      reasonCode: queueAuth.reasonCode,
      authoritySources: queueAuth.authoritySources,
      targetType: 'APPROVAL_REQUEST',
      targetId: requestId,
      actorType: principal.type,
      principalId: principal.id,
      actorId: principal.subjectId,
      authKind: principal.authKind,
      resourceId: request.resourceId,
      correlationId,
      payload: { reason: explanation },
    });
    throw new ForbiddenError(explanation);
  }

  async getApprovalGrantByRequestId(
    principal: Principal,
    requestId: string,
    correlationId?: string
  ): Promise<ApprovalGrant | null> {
    this.ensureValidPrincipal(principal);
    const request = await this.getApprovalRequest(principal, requestId, correlationId);
    if (!request) return null;

    return this.repositories.approvalGrants.findByRequestId(requestId);
  }
}
