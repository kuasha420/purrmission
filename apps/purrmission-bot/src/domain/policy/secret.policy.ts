import type { EvaluationResult } from '../models.js';
import { isServicePrincipal, type PolicyEvaluationContext } from './shared.js';

export function evaluateSecretCapability(ctx: PolicyEvaluationContext): EvaluationResult | null {
  const {
    principal,
    capability,
    context,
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
    // --- SECRET CAPABILITIES ---
    case 'secret.metadata.read':
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential can read secret metadata.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can read secret metadata');
      if (pMemberRole === 'WRITER')
        return allow('WRITER', 'Project Writer can read secret metadata');
      if (pMemberRole === 'READER')
        return allow('READER', 'Project Reader can read secret metadata');
      if (
        resolvedRequest?.action === 'secret.value.read' &&
        resolvedRequest.resourceId === resourceId &&
        resolvedRequest.targetKey === context.fieldName &&
        userId
      ) {
        if (resolvedRequest.requesterId === userId) {
          return allow(
            'AUTHENTICATED_SUBJECT',
            'Requester can read metadata for the exact secret named by their request.',
            ['AUTHENTICATED_SUBJECT']
          );
        }
        if (resolvedRequest.status === 'PENDING' && explicitGuardianRole === 'GUARDIAN') {
          return allow(
            'GUARDIAN',
            'Guardian can read metadata for the exact secret in their pending queue.',
            ['EXPLICIT_GUARDIAN']
          );
        }
      }
      return deny('NO_ROLE', 'No secret metadata access');

    case 'secret.value.read':
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential can read secrets.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can read secrets');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can read secrets');
      if (pMemberRole === 'READER') return allow('READER', 'Project Reader can read secrets');
      return deny('NO_ROLE', 'No direct secret read access');

    case 'secret.write':
    case 'secret.delete':
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential can modify secrets.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can write secrets');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can write secrets');
      return deny('NO_ROLE', 'Only Owner or Writer can modify secrets');

    default:
      return null;
  }
}
