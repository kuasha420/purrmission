import type { EvaluationResult } from '../models.js';
import { authorizationSubjectId, isHumanPrincipalType } from '../principal.js';
import { isServicePrincipal, type PolicyEvaluationContext } from './shared.js';

export async function evaluateRequestCapability(
  ctx: PolicyEvaluationContext
): Promise<EvaluationResult | null> {
  const {
    repositories,
    principal,
    capability,
    context,
    userId,
    resourceId,
    resolvedRequest,
    isResourceOwner,
    explicitGuardianRole,
    allow,
    deny,
  } = ctx;

  switch (capability) {
    // --- REQUEST CAPABILITIES ---
    case 'request.create':
      if (principal.type === 'RESOURCE_API_KEY') {
        if (!resourceId || resourceId !== authorizationSubjectId(principal)) {
          return deny(
            'AUTH_SUBJECT_MISMATCH',
            'Resource credential does not match the requested Resource.'
          );
        }
        return allow('READER', 'Scoped Resource credential may create a request.', [
          'SCOPED_CREDENTIAL',
        ]);
      }
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential may create a request.');
      }
      if (isHumanPrincipalType(principal.type)) {
        return allow('READER', 'Authenticated user may create an eligible request.', [
          'AUTHENTICATED_SUBJECT',
        ]);
      }
      return deny('INVALID_AUTH', 'Authentication type cannot create requests.');

    case 'request.view-own':
    case 'request.cancel-own':
      if (resolvedRequest) {
        if (userId && resolvedRequest.requesterId === userId) {
          return allow('READER', 'Requester may view or cancel their own request.', [
            'AUTHENTICATED_SUBJECT',
          ]);
        }
        if (
          isServicePrincipal(principal) &&
          resolvedRequest.requesterId === authorizationSubjectId(principal) &&
          (resolvedRequest.requesterType === 'SERVICE' ||
            resolvedRequest.requesterType === 'SERVICE_PRINCIPAL')
        ) {
          return allow('SERVICE', 'Service principal may view or cancel its own request.');
        }
      }
      return deny('NO_ROLE', 'Requester does not own this request.');

    case 'request.queue.view':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can view approval queue');
      if (explicitGuardianRole === 'GUARDIAN')
        return allow('GUARDIAN', 'Guardian can view approval queue');
      return deny('NO_ROLE', 'No role to view approval queue');

    case 'request.decide':
      if (!resolvedRequest) {
        return deny('MISSING_CONTEXT', 'Request decisions require an exact approval request.');
      }
      if (resolvedRequest.requesterId === authorizationSubjectId(principal)) {
        return deny('SELF_APPROVAL_FORBIDDEN', 'A requester cannot decide their own request.');
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can decide requests');
      if (explicitGuardianRole === 'GUARDIAN')
        return allow('GUARDIAN', 'Guardian can decide requests');
      return deny('NO_ROLE', 'Only Owners and Guardians can decide requests');

    // --- GRANT CAPABILITIES ---
    case 'grant.consume': {
      if (!context.grantId || !resourceId) {
        return deny('MISSING_CONTEXT', 'Exact grant and Resource context are required.');
      }
      const grant = await repositories.approvalGrants.findById(context.grantId);
      if (!grant || grant.revokedAt || grant.consumedAt) {
        return deny('GRANT_INVALID', 'Grant is missing, revoked, or already consumed.');
      }
      const now = context.currentTimestamp ?? new Date();
      if (grant.expiresAt <= now) {
        return deny('GRANT_EXPIRED', 'Grant has expired.');
      }
      const isWebFamilyPair =
        grant.authFamily === 'WEB' &&
        (grant.authKind === 'WEB_SESSION' || grant.authKind === 'WEB_BEARER') &&
        (principal.authKind === 'WEB_SESSION' || principal.authKind === 'WEB_BEARER');
      if (
        grant.requesterId !== authorizationSubjectId(principal) ||
        (grant.authKind !== principal.authKind && !isWebFamilyPair) ||
        grant.resourceId !== resourceId ||
        (context.requiredAuthFamily !== undefined &&
          grant.authFamily !== context.requiredAuthFamily) ||
        (context.requiredAudience !== undefined && grant.audience !== context.requiredAudience) ||
        (context.action !== undefined && grant.action !== context.action) ||
        (context.fieldName !== undefined && grant.targetKey !== context.fieldName) ||
        (context.canonicalKeyDigest !== undefined &&
          grant.canonicalKeyDigest !== context.canonicalKeyDigest) ||
        (context.targetVersion !== undefined && grant.targetVersion !== context.targetVersion) ||
        (context.policyVersion !== undefined && grant.policyVersion !== context.policyVersion)
      ) {
        return deny(
          'GRANT_SCOPE_MISMATCH',
          'Grant does not match this subject or exact operation.'
        );
      }
      return allow(
        'GRANT',
        'Exact immutable grant permits this operation.',
        ['APPROVAL_GRANT'],
        grant.id
      );
    }

    case 'token.manage-own':
      if (!isHumanPrincipalType(principal.type)) {
        return deny('INVALID_AUTH', 'Only an authenticated user may manage their own tokens.');
      }
      if (context.subjectId && context.subjectId !== authorizationSubjectId(principal)) {
        return deny('AUTH_SUBJECT_MISMATCH', 'Token owner does not match the authenticated user.');
      }
      return allow('READER', 'Authenticated user may manage their own token records.', [
        'AUTHENTICATED_SUBJECT',
      ]);

    case 'session.view-own':
    case 'session.revoke-own':
      if (!isHumanPrincipalType(principal.type)) {
        return deny('INVALID_AUTH', 'Only an authenticated user may manage their own sessions.');
      }
      if (context.subjectId && context.subjectId !== authorizationSubjectId(principal)) {
        return deny(
          'AUTH_SUBJECT_MISMATCH',
          'Session owner does not match the authenticated user.'
        );
      }
      return allow(
        'AUTHENTICATED_SUBJECT',
        capability === 'session.view-own'
          ? 'Authenticated user may view their own session records.'
          : 'Authenticated user may revoke their own session records.',
        ['AUTHENTICATED_SUBJECT']
      );

    default:
      return null;
  }
}
