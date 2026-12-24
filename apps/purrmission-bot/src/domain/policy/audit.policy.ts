import type { Capability, CapabilityContext, EvaluationResult, Principal } from '../models.js';
import { authorizationSubjectId } from '../principal.js';
import {
  auditReadCapabilitiesForTarget,
  type CapabilityRepositories,
  type PolicyEvaluationContext,
} from './shared.js';

export type CapabilityEvaluator = (
  repositories: CapabilityRepositories,
  principal: Principal,
  capability: Capability,
  context?: CapabilityContext
) => Promise<EvaluationResult>;

export async function evaluateAuditCapability(
  ctx: PolicyEvaluationContext,
  evaluateCapability: CapabilityEvaluator
): Promise<EvaluationResult | null> {
  const {
    repositories,
    principal,
    capability,
    context,
    target,
    projectId,
    resourceId,
    isProjectOwner,
    isResourceOwner,
    pMemberRole,
    explicitGuardianRole,
    allow,
    deny,
  } = ctx;

  switch (capability) {
    // --- AUDIT CAPABILITIES ---
    case 'audit.full.read':
      if (principal.type === 'SERVICE') {
        if (!projectId) {
          return deny('MISSING_CONTEXT', 'Full audit read requires an exact Project target.');
        }
        return allow('SERVICE', 'Scoped service credential permits full Project audit reads.');
      }
      if (isProjectOwner) return allow('OWNER', 'Project Owner has full audit read access');
      return deny('NO_ROLE', 'Only Project Owner has full audit read access');

    case 'audit.operational.read':
      if (principal.type === 'SERVICE') {
        if (!projectId) {
          return deny(
            'MISSING_CONTEXT',
            'Operational audit read requires an exact Project target.'
          );
        }
        return allow(
          'SERVICE',
          'Scoped service credential permits operational Project audit reads.'
        );
      }
      if (isProjectOwner) return allow('OWNER', 'Project Owner has operational audit read access');
      if (pMemberRole === 'WRITER')
        return allow('WRITER', 'Project Writer has operational audit read access');
      return deny('NO_ROLE', 'Only Owner or Writer has operational audit read access');

    case 'audit.queue.read':
      if (principal.type === 'SERVICE') {
        if (!resourceId && !context.requestId) {
          return deny(
            'MISSING_CONTEXT',
            'Queue audit read requires an exact Resource or approval-request target.'
          );
        }
        return allow('SERVICE', 'Scoped service credential permits approval-queue audit reads.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner has audit queue read access');
      if (explicitGuardianRole === 'GUARDIAN')
        return allow('GUARDIAN', 'Guardian has audit queue read access');
      return deny('NO_ROLE', 'No role to read audit queue');

    case 'audit.own.read':
      if (!context.subjectId) {
        return deny('MISSING_CONTEXT', 'Own-audit read requires an exact Subject target.');
      }
      if (context.subjectId !== authorizationSubjectId(principal)) {
        return deny(
          'AUTH_SUBJECT_MISMATCH',
          'Audit subject does not match the authenticated user.'
        );
      }
      if (principal.type === 'SERVICE') {
        return allow('SERVICE', 'Scoped service credential may read its own audit events.');
      }
      return allow('READER', 'Authenticated user may read their own audit events.', [
        'AUTHENTICATED_SUBJECT',
      ]);

    case 'audit.export': {
      if (principal.type !== 'SERVICE' && !isProjectOwner) {
        return deny('NO_ROLE', 'Only Project Owner can export audits');
      }

      const readCapabilities = auditReadCapabilitiesForTarget(target);
      if (readCapabilities.length === 0) {
        return deny('MISSING_CONTEXT', 'Audit export requires an exact auditable target.');
      }

      for (const readCapability of readCapabilities) {
        const readResult = await evaluateCapability(
          repositories,
          principal,
          readCapability,
          context
        );
        if (readResult.allowed) {
          return allow(
            principal.type === 'SERVICE' ? 'SERVICE' : 'OWNER',
            'Audit export is permitted by export and read authority on the same target.',
            readResult.authoritySources
          );
        }
      }

      return deny(
        principal.scopes ? 'INSUFFICIENT_SCOPES' : 'NO_ROLE',
        'Audit export requires audit read authority on the same target.'
      );
    }

    default:
      return null;
  }
}
