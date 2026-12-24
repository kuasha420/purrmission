import type { EvaluationResult } from '../models.js';
import { isHumanPrincipalType } from '../principal.js';
import { isServicePrincipal, type PolicyEvaluationContext } from './shared.js';

export function evaluateResourceCapability(ctx: PolicyEvaluationContext): EvaluationResult | null {
  const {
    principal,
    capability,
    userId,
    resourceId,
    resolvedRequest,
    isResourceOwner,
    pMemberRole,
    explicitGuardianRole,
    allow,
    deny,
  } = ctx;

  switch (capability) {
    // --- RESOURCE CAPABILITIES ---
    case 'resource.create':
      if (isHumanPrincipalType(principal.type)) {
        return allow('OWNER', 'Authenticated user may register a resource.', [
          'AUTHENTICATED_SUBJECT',
        ]);
      }
      return deny('INVALID_AUTH', 'Only an authenticated user may register a resource.');

    case 'resource.view':
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential can view resource.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can view resource');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can view resource');
      if (pMemberRole === 'READER') return allow('READER', 'Project Reader can view resource');
      if (explicitGuardianRole === 'GUARDIAN')
        return allow('GUARDIAN', 'Guardian can view resource');
      if (
        resolvedRequest &&
        resolvedRequest.resourceId === resourceId &&
        resolvedRequest.requesterId === userId
      ) {
        return allow(
          'AUTHENTICATED_SUBJECT',
          'Requester can view the exact Resource named by their request.',
          ['AUTHENTICATED_SUBJECT']
        );
      }
      return deny('NO_ROLE', 'No role on resource');

    case 'resource.policy.manage':
    case 'resource.delete':
    case 'resource.api-key.list':
    case 'resource.api-key.mint':
    case 'resource.api-key.rotate':
    case 'resource.api-key.revoke':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can manage resource');
      return deny('NO_ROLE', 'Only Resource Owner can manage resource');

    // --- GUARDIAN CAPABILITIES ---
    case 'guardian.view':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can view guardians');
      return deny('NO_ROLE', 'Only the Resource Owner may list full Guardian assignments.');

    case 'guardian.context.read':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can view guardian context');
      if (explicitGuardianRole === 'GUARDIAN')
        return allow('GUARDIAN', 'Guardian can view guardian context');
      return deny('NO_ROLE', 'No role to view guardian context');

    case 'guardian.manage':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can manage guardians');
      return deny('NO_ROLE', 'Only Resource Owner can manage guardians');

    // --- CALLBACK DESTINATION CAPABILITIES ---
    case 'callback.destination.manage':
    case 'callback.destination.verify':
      if (isResourceOwner) {
        return allow('OWNER', 'Resource Owner may manage and verify callback destinations.');
      }
      return deny(
        'NO_ROLE',
        'Only the Resource Owner or Project Owner may manage callback destinations.'
      );

    case 'callback.destination.view':
      if (isResourceOwner) {
        return allow('OWNER', 'Resource Owner may view callback destinations.');
      }
      if (pMemberRole === 'WRITER') {
        return allow('WRITER', 'Project Writer may view callback destinations.');
      }
      return deny('NO_ROLE', 'Only Owners or Writers may view callback destinations.');

    default:
      return null;
  }
}
