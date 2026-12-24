/**
 * Policy definition for accessing sensitive resources (Fields, TOTP Codes).
 * Canonical barrel & dispatcher over per-entity policy evaluators under `./policy/`.
 */

import { ForbiddenError, NotFoundError } from './errors.js';
import type {
  ApprovalRequestMetadataProjection,
  AuthoritySource,
  Capability,
  CapabilityContext,
  Environment,
  EvaluationResult,
  Principal,
  ReasonCode,
} from './models.js';
import { authorizationSubjectId, isHumanPrincipalType, validatePrincipal } from './principal.js';
import { evaluateAuditCapability } from './policy/audit.policy.js';
import { evaluateProjectCapability } from './policy/project.policy.js';
import { evaluateRequestCapability } from './policy/request.policy.js';
import { evaluateResourceCapability } from './policy/resource.policy.js';
import { evaluateSecretCapability } from './policy/secret.policy.js';
import {
  getEffectiveGuardians,
  getValidGuardianAssignmentsForUser,
  isServicePrincipal,
  isValidGuardianAssignment,
  resolvePolicyTarget,
  type CapabilityRepositories,
  type EffectiveGuardianRepositories,
  type PolicyEvaluationContext,
  type UserGuardianAssignmentRepositories,
} from './policy/shared.js';
import { evaluateTotpCapability } from './policy/totp.policy.js';

export {
  getEffectiveGuardians,
  getValidGuardianAssignmentsForUser,
  isValidGuardianAssignment,
  type CapabilityRepositories,
  type EffectiveGuardianRepositories,
  type UserGuardianAssignmentRepositories,
};

export interface VisibilityCheck {
  capability: Capability;
  context?: CapabilityContext;
  notFoundMessage?: string;
}

/**
 * Evaluate a required capability and throw a visibility-aware domain error on denial:
 * - Throws `NotFoundError` when the principal lacks the visibility capability (avoiding existence leaks).
 * - Throws `ForbiddenError` when the principal can see the target but lacks the required capability.
 */
export async function assertCapabilityOrNotFound(
  repositories: CapabilityRepositories,
  principal: Principal,
  capability: Capability,
  context: CapabilityContext,
  visibility: VisibilityCheck
): Promise<EvaluationResult> {
  const decision = await hasCapability(repositories, principal, capability, context);
  if (decision.allowed) {
    return decision;
  }
  const viewDecision = await hasCapability(
    repositories,
    principal,
    visibility.capability,
    visibility.context ?? context
  );
  if (!viewDecision.allowed) {
    throw new NotFoundError(visibility.notFoundMessage ?? 'Resource not found');
  }
  throw new ForbiddenError(decision.safeExplanation);
}

/**
 * Capability evaluator (Prerequisite 1/9)
 */
export async function hasCapability(
  repositories: CapabilityRepositories,
  principal: Principal,
  capability: Capability,
  context: CapabilityContext = {}
): Promise<EvaluationResult> {
  const target = resolvePolicyTarget(context);
  const authorityRequestId = context.requestId ?? context.authorizationRequestId;
  let isProjectOwner = false;

  const defaultAuthoritySources = (reasonCode: ReasonCode): AuthoritySource[] => {
    switch (reasonCode) {
      case 'OWNER':
        return [isProjectOwner ? 'PROJECT_OWNER' : 'RESOURCE_OWNER'];
      case 'WRITER':
        return ['PROJECT_WRITER'];
      case 'READER':
        return ['PROJECT_READER'];
      case 'GUARDIAN':
        return ['EXPLICIT_GUARDIAN'];
      case 'GRANT':
        return ['APPROVAL_GRANT'];
      case 'SERVICE':
        return ['SCOPED_CREDENTIAL'];
      default:
        return [];
    }
  };

  const allow = (
    reasonCode: ReasonCode,
    safeExplanation: string,
    authoritySources = defaultAuthoritySources(reasonCode),
    grantId?: string
  ): EvaluationResult => ({
    allowed: true,
    decisionCode: 'ALLOW',
    reasonCode,
    capability,
    target,
    authoritySources,
    ...(authorityRequestId ? { approvalRequestId: authorityRequestId } : {}),
    ...(grantId ? { grantId } : {}),
    safeExplanation,
  });

  const deny = (
    reasonCode: ReasonCode,
    safeExplanation: string,
    decisionCode: EvaluationResult['decisionCode'] = 'DENY'
  ): EvaluationResult => ({
    allowed: false,
    decisionCode,
    reasonCode,
    capability,
    target,
    authoritySources: [],
    ...(authorityRequestId ? { approvalRequestId: authorityRequestId } : {}),
    ...(context.grantId ? { grantId: context.grantId } : {}),
    safeExplanation,
  });

  if (
    context.requestId &&
    context.authorizationRequestId &&
    context.requestId !== context.authorizationRequestId
  ) {
    return deny('TARGET_SCOPE_MISMATCH', 'Conflicting approval request authority context.');
  }

  const principalValidation = validatePrincipal(principal, context.requiredAudience);
  if (!principalValidation.valid) {
    return deny(
      principalValidation.reasonCode ?? 'INVALID_AUTH',
      principalValidation.safeExplanation ?? 'Authentication identity is invalid.'
    );
  }

  // 1. Scoped Capability / Least Privilege Check
  if (principal.scopes) {
    if (!principal.scopes.includes(capability)) {
      return deny('INSUFFICIENT_SCOPES', 'Credential lacks the required capability scope.');
    }
  } else if (principal.type === 'SERVICE' || principal.type === 'RESOURCE_API_KEY') {
    return deny('INSUFFICIENT_SCOPES', 'Credential has no capability scopes.');
  }

  const isUnboundOwnSubjectAudit =
    isServicePrincipal(principal) &&
    !principal.credentialTarget &&
    (capability === 'audit.export' || capability === 'audit.own.read') &&
    target.type === 'SUBJECT' &&
    target.id === authorizationSubjectId(principal);
  if (isServicePrincipal(principal) && !principal.credentialTarget && !isUnboundOwnSubjectAudit) {
    return deny(
      'TARGET_SCOPE_MISMATCH',
      'Service credential has no immutable authorization target.'
    );
  }

  // Resolve roles
  let pOwnerId: string | null = null;
  let pMemberRole: 'WRITER' | 'READER' | null = null;
  let explicitGuardianRole: 'OWNER' | 'GUARDIAN' | null = null;

  let projectId = context.projectId;
  let resourceId = context.resourceId;
  let resolvedRequest: ApprovalRequestMetadataProjection | null = null;
  let resolvedEnvironment: Environment | null = null;

  if (context.environmentId && !projectId) {
    return deny(
      'MISSING_CONTEXT',
      'Environment authorization requires its containing Project context.'
    );
  }

  if (context.environmentId && projectId && repositories.projects) {
    const env = await repositories.projects.getEnvironmentById(projectId, context.environmentId);
    if (!env) {
      return deny('TARGET_SCOPE_MISMATCH', 'Environment does not belong to the requested Project.');
    }
    resolvedEnvironment = env;
    if (resourceId && env.resourceId !== resourceId) {
      return deny('TARGET_SCOPE_MISMATCH', 'Environment does not contain the requested Resource.');
    }
    projectId = env.projectId;
    if (env.resourceId) {
      resourceId = env.resourceId;
    }
  }

  if (authorityRequestId) {
    resolvedRequest = await repositories.approvalRequests.findMetadataById(authorityRequestId);
    if (!resolvedRequest) {
      return deny('TARGET_SCOPE_MISMATCH', 'Approval request target does not exist.');
    }
    if (resourceId && resolvedRequest.resourceId !== resourceId) {
      return deny(
        'TARGET_SCOPE_MISMATCH',
        'Approval request does not belong to the requested Resource.'
      );
    }
    resourceId = resolvedRequest.resourceId;
  }

  if (resolvedEnvironment && resourceId && resolvedEnvironment.resourceId !== resourceId) {
    return deny(
      'TARGET_SCOPE_MISMATCH',
      'Resolved Resource does not belong to the requested Environment.'
    );
  }

  if (resourceId && projectId && repositories.projects) {
    const resourceEnvironment = await repositories.projects.findEnvironmentByResourceId(resourceId);
    if (!resourceEnvironment || resourceEnvironment.projectId !== projectId) {
      return deny('TARGET_SCOPE_MISMATCH', 'Resource does not belong to the requested Project.');
    }
  }

  if (resourceId && !projectId && repositories.projects) {
    const env = await repositories.projects.findEnvironmentByResourceId(resourceId);
    if (env) {
      projectId = env.projectId;
      resolvedEnvironment = env;
    }
  }

  if (isServicePrincipal(principal)) {
    const binding = principal.credentialTarget;
    if (!binding) {
      if (!isUnboundOwnSubjectAudit) {
        return deny('TARGET_SCOPE_MISMATCH', 'Service credential target is missing.');
      }
    } else {
      const bound =
        (binding.type === 'ACCOUNT' &&
          target.type === 'SUBJECT' &&
          binding.id === target.id &&
          binding.id === authorizationSubjectId(principal)) ||
        (binding.type === 'PROJECT' && !!projectId && binding.id === projectId) ||
        (binding.type === 'ENVIRONMENT' &&
          !!resolvedEnvironment &&
          binding.id === resolvedEnvironment.id) ||
        (binding.type === 'RESOURCE' && !!resourceId && binding.id === resourceId);
      if (!bound) {
        return deny(
          'TARGET_SCOPE_MISMATCH',
          'Service credential is not bound to this exact authorization target.'
        );
      }
    }
    // Always fall through to capability-specific ownership and deny-override checks.
  }

  const userId = isHumanPrincipalType(principal.type) ? authorizationSubjectId(principal) : null;

  if (projectId && userId && repositories.projects) {
    const project = await repositories.projects.findById(projectId);
    if (project) {
      if (project.ownerId === userId) {
        pOwnerId = project.ownerId;
      } else {
        const role = await repositories.projects.getMemberRole(projectId, userId);
        if (role === 'WRITER' || role === 'READER') {
          pMemberRole = role;
        }
      }
    }
  }

  if (resourceId && userId && repositories.guardians) {
    const g = await repositories.guardians.findByResourceAndUser(resourceId, userId);
    if (g) {
      explicitGuardianRole = g.role;
    }
  }

  isProjectOwner = pOwnerId !== null;
  const isProjectLinked = !!projectId;
  const isResourceOwner = isProjectOwner || (!isProjectLinked && explicitGuardianRole === 'OWNER');

  const ctx: PolicyEvaluationContext = {
    repositories,
    principal,
    capability,
    context,
    target,
    userId,
    projectId,
    resourceId,
    resolvedRequest,
    resolvedEnvironment,
    isProjectOwner,
    isResourceOwner,
    pMemberRole,
    explicitGuardianRole,
    allow,
    deny,
  };

  return (
    evaluateProjectCapability(ctx) ??
    evaluateResourceCapability(ctx) ??
    evaluateSecretCapability(ctx) ??
    (await evaluateTotpCapability(ctx)) ??
    (await evaluateRequestCapability(ctx)) ??
    (await evaluateAuditCapability(ctx, hasCapability)) ??
    deny('NO_ROLE', 'Unknown capability')
  );
}
