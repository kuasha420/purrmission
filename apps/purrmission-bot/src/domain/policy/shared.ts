import type {
  ApprovalRequestMetadataProjection,
  AuthoritySource,
  Capability,
  CapabilityContext,
  Environment,
  EvaluationResult,
  Guardian,
  PolicyTarget,
  Principal,
  ReasonCode,
} from '../models.js';
import type {
  ApprovalGrantRepository,
  ApprovalRequestRepository,
  GuardianRepository,
  ProjectRepository,
  ResourceRepository,
  TOTPRepository,
} from '../repositories.js';

export interface CapabilityRepositories {
  resources: Pick<ResourceRepository, 'findMetadataById'>;
  guardians: Pick<GuardianRepository, 'findByResourceAndUser'>;
  projects: Pick<
    ProjectRepository,
    'findById' | 'getEnvironmentById' | 'findEnvironmentByResourceId' | 'getMemberRole'
  >;
  approvalRequests: Pick<ApprovalRequestRepository, 'findMetadataById'>;
  approvalGrants: Pick<ApprovalGrantRepository, 'findById'>;
  totp: Pick<TOTPRepository, 'findMetadataById'>;
}

export interface EffectiveGuardianRepositories {
  guardians: Pick<GuardianRepository, 'findByResourceId'>;
  projects: Pick<ProjectRepository, 'findById' | 'findEnvironmentByResourceId'>;
}

export interface UserGuardianAssignmentRepositories {
  guardians: Pick<GuardianRepository, 'findByUserId'>;
  projects: Pick<ProjectRepository, 'findById' | 'findEnvironmentByResourceId'>;
}

export interface PolicyEvaluationContext {
  repositories: CapabilityRepositories;
  principal: Principal;
  capability: Capability;
  context: CapabilityContext;
  target: PolicyTarget;
  userId: string | null;
  projectId: string | undefined;
  resourceId: string | undefined;
  resolvedRequest: ApprovalRequestMetadataProjection | null;
  resolvedEnvironment: Environment | null;
  isProjectOwner: boolean;
  isResourceOwner: boolean;
  pMemberRole: 'WRITER' | 'READER' | null;
  explicitGuardianRole: 'OWNER' | 'GUARDIAN' | null;
  allow: (
    reasonCode: ReasonCode,
    safeExplanation: string,
    authoritySources?: AuthoritySource[],
    grantId?: string
  ) => EvaluationResult;
  deny: (
    reasonCode: ReasonCode,
    safeExplanation: string,
    decisionCode?: EvaluationResult['decisionCode']
  ) => EvaluationResult;
}

export function isServicePrincipal(principal: Principal): boolean {
  return principal.type === 'SERVICE';
}

export function resolvePolicyTarget(context: CapabilityContext = {}): PolicyTarget {
  if (!context) return { type: 'GLOBAL' };
  if (context.grantId) return { type: 'APPROVAL_GRANT', id: context.grantId };
  if (context.resourceId && context.fieldName) {
    return { type: 'SECRET', resourceId: context.resourceId, key: context.fieldName };
  }
  if (context.requestId) return { type: 'APPROVAL_REQUEST', id: context.requestId };
  if (context.totpAccountId) return { type: 'TOTP_ACCOUNT', id: context.totpAccountId };
  if (context.resourceId) return { type: 'RESOURCE', id: context.resourceId };
  if (context.environmentId) return { type: 'ENVIRONMENT', id: context.environmentId };
  if (context.projectId) return { type: 'PROJECT', id: context.projectId };
  if (context.subjectId) return { type: 'SUBJECT', id: context.subjectId };
  return { type: 'GLOBAL' };
}

export function auditReadCapabilitiesForTarget(target: PolicyTarget): Capability[] {
  switch (target.type) {
    case 'PROJECT':
    case 'ENVIRONMENT':
      return ['audit.full.read', 'audit.operational.read'];
    case 'RESOURCE':
    case 'SECRET':
    case 'APPROVAL_REQUEST':
    case 'APPROVAL_GRANT':
      return ['audit.queue.read'];
    case 'SUBJECT':
      return ['audit.own.read'];
    default:
      return [];
  }
}

/**
 * Determine whether a stored Guardian assignment remains valid under canonical
 * Project/Resource ownership rules. Stale legacy OWNER mirrors on project-linked
 * Resources fail closed unless the assignee is the canonical Project Owner.
 */
export async function isValidGuardianAssignment(
  repositories: Partial<Pick<UserGuardianAssignmentRepositories, 'projects'>>,
  assignment: Guardian
): Promise<boolean> {
  if (assignment.role !== 'OWNER') {
    return true;
  }
  if (!repositories.projects) {
    return false;
  }
  const linkedEnv = await repositories.projects.findEnvironmentByResourceId(assignment.resourceId);
  if (!linkedEnv) {
    return true;
  }
  const project = await repositories.projects.findById(linkedEnv.projectId);
  return project?.ownerId === assignment.discordUserId;
}

/**
 * Retrieve a user's valid Guardian/Owner assignments after applying canonical
 * linked-resource ownership validation.
 *
 * This helper is for resource discovery/listing and is NOT an authorization check
 * (use `hasCapability` for all policy decisions).
 */
export async function getValidGuardianAssignmentsForUser(
  repositories: UserGuardianAssignmentRepositories,
  discordUserId: string
): Promise<Guardian[]> {
  const assignments = (await repositories.guardians.findByUserId(discordUserId)) || [];
  const ownerResourceIds = [
    ...new Set(
      assignments
        .filter((assignment) => assignment.role === 'OWNER')
        .map((assignment) => assignment.resourceId)
    ),
  ];

  if (ownerResourceIds.length === 0) {
    return assignments;
  }

  const environmentByResource = new Map<string, Environment | null>();
  await Promise.all(
    ownerResourceIds.map(async (resourceId) => {
      environmentByResource.set(
        resourceId,
        await repositories.projects.findEnvironmentByResourceId(resourceId)
      );
    })
  );

  const projectIds = [
    ...new Set(
      [...environmentByResource.values()]
        .filter((environment): environment is Environment => environment !== null)
        .map((environment) => environment.projectId)
    ),
  ];
  const projectOwnerById = new Map<string, string | null>();
  await Promise.all(
    projectIds.map(async (projectId) => {
      const project = await repositories.projects.findById(projectId);
      projectOwnerById.set(projectId, project?.ownerId ?? null);
    })
  );

  return assignments.filter((assignment) => {
    if (assignment.role !== 'OWNER') {
      return true;
    }
    const linkedEnv = environmentByResource.get(assignment.resourceId) ?? null;
    if (!linkedEnv) {
      return true;
    }
    return projectOwnerById.get(linkedEnv.projectId) === assignment.discordUserId;
  });
}

/**
 * Retrieve explicit Guardians plus canonical Project/Resource ownership recipients for
 * notification fan-out and Owner-authorized Guardian listings.
 *
 * This helper is NOT an authorization check (use `hasCapability` for all policy decisions).
 * Project Writers and stale legacy linked OWNER rows are excluded.
 */
export async function getEffectiveGuardians(
  repositories: EffectiveGuardianRepositories,
  resourceId: string
): Promise<Guardian[]> {
  // 1. Get explicit guardians from database
  const explicitGuardians = (await repositories.guardians.findByResourceId(resourceId)) || [];

  // Use a map keyed by discordUserId to deduplicate/override
  const guardianMap = new Map<string, Guardian>();
  explicitGuardians.forEach((g) => guardianMap.set(g.discordUserId, g));

  // 2. Check if resource is linked to an environment
  const environment = repositories.projects
    ? await repositories.projects.findEnvironmentByResourceId(resourceId)
    : null;
  if (environment && repositories.projects) {
    const project = await repositories.projects.findById(environment.projectId);
    if (project) {
      // OWNER rows on project-linked Resources are legacy mirrors or stale ownership. Project
      // ownership is canonical, and provenance is insufficient to reinterpret a stale OWNER row as
      // an explicit GUARDIAN assignment, so fail closed until an operator reconciles it.
      for (const [discordUserId, guardian] of guardianMap) {
        if (guardian.role === 'OWNER' && discordUserId !== project.ownerId) {
          guardianMap.delete(discordUserId);
        }
      }

      // Project owner -> OWNER role (upgrade if they only have GUARDIAN role explicitly)
      const existingOwner = guardianMap.get(project.ownerId);
      if (!existingOwner || existingOwner.role !== 'OWNER') {
        guardianMap.set(project.ownerId, {
          id: `project-owner-${project.id}-${project.ownerId}`,
          resourceId,
          discordUserId: project.ownerId,
          role: 'OWNER',
          createdAt: project.createdAt,
        });
      }
    }
  }

  return Array.from(guardianMap.values());
}
