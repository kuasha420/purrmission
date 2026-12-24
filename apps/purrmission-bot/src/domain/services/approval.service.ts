import type {
  CreateApprovalRequestInput,
  CreateApprovalRequestResult,
  ServiceDependencies,
} from './types.js';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type {
  ApprovalRequest,
  TOTPDelegationConsent,
  ApprovalGrant,
  Principal,
  ApprovalDecision,
  DecisionResult,
} from '../models.js';
import { logger } from '../../logging/logger.js';
import { AuditService, buildOutboxEvent } from '../audit.js';
import { AccessDeniedError, ForbiddenError } from '../auth.js';
import { ConflictError } from '../errors.js';
import { ApprovalEventBroker } from '../events/approval-events.js';
import { getEffectiveGuardians, hasCapability } from '../policy.js';
import {
  audienceForPrincipal,
  authFamilyForPrincipal,
  isHumanPrincipalType,
} from '../principal.js';
import { deterministicUUID } from '../crypto.js';
import { digestVersions, resolveTargetVersions } from '../target_versions.js';
import { correlationStorage } from '../../logging/correlationContext.js';
import { CODE_OPERATION, validateTOTPLinkEnvelope } from '../totp_custody.js';
import { rateLimiter } from '../../infra/rateLimit.js';

/**
 * Recursively canonicalize JSON values with sorted object keys.
 */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([k1], [k2]) =>
    k1.localeCompare(k2)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`).join(',')}}`;
}

/**
 * Helper to compute canonical payload digest for idempotency.
 */
function computeRequestPayloadDigest(fields: {
  resourceId: string;
  action: string;
  targetKey: string | null;
  canonicalKeyDigest: string | null;
  reason: string | null;
  constraints: Record<string, unknown> | null;
  authFamily: string;
  audience: string;
}): string {
  const normalized = canonicalJsonStringify({
    resourceId: fields.resourceId,
    action: fields.action,
    targetKey: fields.targetKey,
    canonicalKeyDigest: fields.canonicalKeyDigest,
    reason: fields.reason,
    constraints: fields.constraints,
    authFamily: fields.authFamily,
    audience: fields.audience,
  });
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Application services for the Purrmission system.
 */
export class ApprovalService {
  readonly deps: ServiceDependencies;
  readonly events: ApprovalEventBroker;
  private readonly audit: AuditService;
  private readonly rateLimiter: import('../../infra/rateLimit.js').RateLimiter;

  constructor(deps: ServiceDependencies) {
    if (!deps.audit) throw new TypeError('ApprovalService requires an audit dependency.');
    this.deps = deps;
    this.events = deps.approvalEvents ?? new ApprovalEventBroker();
    this.audit = deps.audit;
    this.rateLimiter = deps.rateLimiter ?? rateLimiter;
  }

  private async runTransaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.deps.repositories.transaction(callback);
  }

  /**
   * Create a new approval request.
   *
   * @param input - The request input
   * @returns The created request and related entities
   */
  async createApprovalRequest(
    input: CreateApprovalRequestInput
  ): Promise<CreateApprovalRequestResult> {
    const { repositories } = this.deps;

    // Require authenticated principal and evaluate request.create capability before resource lookup
    const principal = input.principal;
    if (!principal) {
      throw new ForbiddenError(
        'Authenticated principal is required to create an approval request.'
      );
    }

    const requestCreateAuth = await hasCapability(repositories, principal, 'request.create', {
      resourceId: input.resourceId,
    });
    if (!requestCreateAuth.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'request.create',
        outcomeCode: 'DENIED',
        capability: 'request.create',
        decisionCode: requestCreateAuth.decisionCode,
        reasonCode: requestCreateAuth.reasonCode,
        authoritySources: requestCreateAuth.authoritySources,
        targetType: 'RESOURCE',
        targetId: input.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: input.resourceId,
        correlationId: principal.correlationId,
        payload: { reason: requestCreateAuth.safeExplanation },
      });
      throw new ForbiddenError(requestCreateAuth.safeExplanation);
    }

    // Verify resource exists
    const resource = await repositories.resources.findById(input.resourceId);
    if (!resource) {
      return {
        success: false,
        error: `Resource not found: ${input.resourceId}`,
      };
    }

    if (input.expiresInMs !== undefined && input.expiresInMs <= 0) {
      return {
        success: false,
        error: 'expiresInMs must be a positive number',
      };
    }

    const requesterId = principal.subjectId;
    const requesterType = principal.type;
    const authKind = principal.authKind;
    const authFamily = input.authFamily || authFamilyForPrincipal(principal);
    const audience = input.audience || audienceForPrincipal(principal);
    const action = input.action;
    if (action !== 'secret.value.read' && action !== 'totp.code.read') {
      return {
        success: false,
        error: 'Unsupported approval request action. Must be secret.value.read or totp.code.read.',
      };
    }
    const hasExplicitSecretKeys =
      (Array.isArray(input.canonicalKeys) && input.canonicalKeys.length > 0) ||
      (typeof input.targetKey === 'string' && input.targetKey.trim().length > 0);
    if (action === 'secret.value.read' && !hasExplicitSecretKeys) {
      return {
        success: false,
        error: 'Secret approval requests require explicit target key(s).',
      };
    }
    const reason = input.reason || null;
    const constraints = input.constraints || null;
    const idempotencyKey = input.idempotencyKey || null;

    // Actor/target rate limit check
    const rateLimitKey = `${requesterId}:${input.resourceId}:approval-create`;
    if (!this.rateLimiter.check(rateLimitKey)) {
      return {
        success: false,
        error: 'Rate limit exceeded for approval request creation',
        errorCode: 'RATE_LIMITED',
      };
    }

    // Target and version resolution
    const suppliedTargetKey = input.targetKey || null;
    const versions = await resolveTargetVersions(
      repositories,
      input.resourceId,
      action,
      suppliedTargetKey,
      input.canonicalKeys
    );
    if (!versions) {
      return { success: false, error: 'The exact request target does not exist.' };
    }
    const {
      targetType,
      targetId,
      targetKey,
      canonicalKeySet,
      canonicalKeyDigest,
      targetVersion,
      policyVersion,
      projectId,
      environmentId,
    } = versions;

    // Compute canonical payload digest
    const payloadDigest = computeRequestPayloadDigest({
      resourceId: input.resourceId,
      action,
      targetKey,
      canonicalKeyDigest,
      reason,
      constraints,
      authFamily,
      audience,
    });

    // Idempotency Key Handling
    if (idempotencyKey) {
      const existingByIdempotency = await repositories.approvalRequests.findByIdempotencyKey(
        requesterId,
        idempotencyKey
      );
      if (existingByIdempotency) {
        if (existingByIdempotency.payloadDigest === payloadDigest) {
          return {
            success: true,
            request: existingByIdempotency,
            resource,
            guardians: await getEffectiveGuardians(repositories, input.resourceId),
          };
        }
        throw new ConflictError(
          'Idempotency key reuse with different request parameters is forbidden (409 Conflict).'
        );
      }
    }

    // Active Pending Deduplication
    const existingPending = await repositories.approvalRequests.findPendingSignature(
      input.resourceId,
      requesterId,
      action,
      authFamily,
      audience,
      canonicalKeyDigest,
      targetKey
    );
    if (existingPending) {
      return {
        success: true,
        request: existingPending,
        resource,
        guardians: await getEffectiveGuardians(repositories, input.resourceId),
      };
    }

    // Verify guardians exist
    const guardians = await getEffectiveGuardians(repositories, input.resourceId);
    if (guardians.length === 0) {
      return {
        success: false,
        error: 'Resource has no guardians configured',
      };
    }

    // Calculate expiration time (default to 24 hours if not provided)
    const defaultExpiresInMs = 24 * 60 * 60 * 1000; // 24 hours
    const expiresAt = new Date(Date.now() + (input.expiresInMs ?? defaultExpiresInMs));

    // Create the request atomically in transaction
    try {
      const request = await this.runTransaction(async (tx) => {
        const req = await repositories.approvalRequests.create(
          {
            id: crypto.randomUUID(),
            resourceId: input.resourceId,
            projectId,
            environmentId,
            status: 'PENDING',
            context: input.context || null,
            requesterId,
            requesterType,
            authKind,
            authFamily,
            audience,
            action,
            targetType,
            targetId,
            targetKey,
            canonicalKeySet,
            canonicalKeyDigest,
            targetVersion,
            policyVersion,
            reason,
            constraints,
            callbackUrl: input.callbackUrl,
            idempotencyKey,
            payloadDigest,
            deliveryState: 'PENDING',
            createdAt: new Date(),
            expiresAt,
          },
          tx
        );

        await this.audit.log(
          {
            eventFamily: 'REQUEST_GRANT_LIFECYCLE',
            eventType: 'REQUEST_CREATE',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'request.create',
            outcomeCode: 'SUCCESS',
            capability: 'request.create',
            decisionCode: 'ALLOW',
            reasonCode: 'AUTHENTICATED_SUBJECT',
            authoritySources: ['AUTHENTICATED_SUBJECT'],
            targetType: 'APPROVAL_REQUEST',
            targetId: req.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            projectId: projectId ?? undefined,
            environmentId: environmentId ?? undefined,
            resourceId: input.resourceId,
            requestId: req.id,
            correlationId: principal.correlationId,
            payload: {
              action,
              targetKey,
              targetVersion,
              policyVersion,
              expiresAt: expiresAt.toISOString(),
            },
          },
          tx
        );

        // Enqueue Outbox event to notify each guardian independently and deterministically
        if (guardians.length > 0) {
          for (const guardian of guardians) {
            const deliveryId = deterministicUUID(req.id + '_GUARDIAN_' + guardian.discordUserId);
            const delivery = buildOutboxEvent({
              id: deliveryId,
              deliveryId,
              recipientId: guardian.discordUserId,
              eventType: 'REQUEST_CREATED_GUARDIAN_NOTIFICATION',
              resourceId: input.resourceId,
              requestId: req.id,
              causationId: req.id,
              payload: {
                requestId: req.id,
                resourceId: input.resourceId,
                recipientId: guardian.discordUserId,
              },
            });
            await repositories.outbox.create(delivery, tx);

            await this.audit.log(
              {
                eventFamily: 'DELIVERY',
                eventType: 'DELIVERY_ENQUEUE',
                surface: 'DOMAIN',
                operation: 'delivery.guardian.enqueue',
                outcomeCode: 'QUEUED',
                decisionCode: 'ALLOW',
                reasonCode: 'AUTHENTICATED_SUBJECT',
                authoritySources: ['AUTHENTICATED_SUBJECT'],
                targetType: 'DELIVERY',
                targetId: delivery.id,
                actorType: principal.type,
                principalId: principal.id,
                actorId: principal.subjectId,
                authKind: principal.authKind,
                resourceId: input.resourceId,
                requestId: req.id,
                correlationId: delivery.correlationId,
                causationId: delivery.causationId,
                payload: {
                  deliveryId: delivery.id,
                  deliveryType: 'REQUEST_CREATED_GUARDIAN_NOTIFICATION',
                  recipientId: guardian.discordUserId,
                },
              },
              tx
            );
          }
        } else {
          const delivery = buildOutboxEvent({
            id: deterministicUUID(req.id + '_REQUEST_CREATED'),
            eventType: 'REQUEST_CREATED',
            resourceId: input.resourceId,
            requestId: req.id,
            causationId: req.id,
            payload: {
              requestId: req.id,
              resourceId: input.resourceId,
            },
          });
          await repositories.outbox.create(delivery, tx);

          await this.audit.log(
            {
              eventFamily: 'DELIVERY',
              eventType: 'DELIVERY_ENQUEUE',
              surface: 'DOMAIN',
              operation: 'delivery.guardian.enqueue',
              outcomeCode: 'QUEUED',
              decisionCode: 'ALLOW',
              reasonCode: 'AUTHENTICATED_SUBJECT',
              authoritySources: ['AUTHENTICATED_SUBJECT'],
              targetType: 'DELIVERY',
              targetId: delivery.id,
              actorType: principal.type,
              principalId: principal.id,
              actorId: principal.subjectId,
              authKind: principal.authKind,
              resourceId: input.resourceId,
              requestId: req.id,
              correlationId: delivery.correlationId,
              causationId: delivery.causationId,
              payload: { deliveryType: 'REQUEST_CREATED' },
            },
            tx
          );
        }

        return req;
      });

      logger.info('Created approval request', {
        requestId: request.id,
        resourceId: resource.id,
        resourceName: resource.name,
        guardianCount: guardians.length,
      });

      this.events.publish({
        requestId: request.id,
        resourceId: request.resourceId,
        status: request.status,
        action: request.action,
        requesterId: request.requesterId,
        updatedAt: request.createdAt.toISOString(),
        eventType: 'REQUEST_CREATED',
      });

      return {
        success: true,
        request,
        resource,
        guardians,
      };
    } catch (err) {
      if (idempotencyKey) {
        const concurrentReq = await repositories.approvalRequests.findByIdempotencyKey(
          requesterId,
          idempotencyKey
        );
        if (concurrentReq) {
          if (concurrentReq.payloadDigest === payloadDigest) {
            return {
              success: true,
              request: concurrentReq,
              resource,
              guardians: await getEffectiveGuardians(repositories, input.resourceId),
            };
          }
          throw new ConflictError(
            'Idempotency key reuse with different request parameters is forbidden (409 Conflict).'
          );
        }
      }
      logger.error('Failed to create approval request atomically', {
        resourceId: input.resourceId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err; // Fail closed
    }
  }

  /**
   * Record a decision (approve/deny) on an approval request.
   *
   * @param requestId - The ID of the request
   * @param decision - The decision (APPROVE or DENY)
   * @param principal - Authenticated principal making the decision
   * @param consentId - Optional TOTP delegation consent ID for delegated TOTP approvals
   * @returns The result of recording the decision
   */
  async recordDecision(
    requestId: string,
    decision: ApprovalDecision,
    principal: Principal,
    consentId?: string
  ): Promise<DecisionResult> {
    const { repositories } = this.deps;
    const resolverId = principal.subjectId;
    const resolverType = principal.type;

    // Find the request
    const request = await repositories.approvalRequests.findById(requestId);
    if (!request) {
      return {
        success: false,
        errorCode: 'NOT_FOUND',
        error: 'Request not found',
      };
    }

    // Check authorization/visibility BEFORE revealing status or expiry (prevents existence/state oracle)
    const authorization = await hasCapability(repositories, principal, 'request.decide', {
      requestId,
      resourceId: request.resourceId,
    });

    if (!authorization.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: 'DOMAIN',
        operation: 'request.decide.authorize',
        outcomeCode: 'DENIED',
        capability: 'request.decide',
        decisionCode: authorization.decisionCode,
        reasonCode: authorization.reasonCode,
        authoritySources: authorization.authoritySources,
        targetType: 'APPROVAL_REQUEST',
        targetId: request.id,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: request.resourceId,
        requestId: request.id,
        payload: {},
      });
      if (authorization.reasonCode === 'SELF_APPROVAL_FORBIDDEN') {
        logger.warn('Self-approval rejected', {
          requestId,
          guardianId: resolverId,
        });
        return {
          success: false,
          errorCode: 'FORBIDDEN',
          error: 'Requesters cannot approve their own requests.',
        };
      }

      const canViewOwn = await hasCapability(repositories, principal, 'request.view-own', {
        requestId,
        resourceId: request.resourceId,
      });
      const canViewQueue = canViewOwn.allowed
        ? { allowed: true }
        : await hasCapability(repositories, principal, 'request.queue.view', {
            requestId,
            resourceId: request.resourceId,
          });
      if (!canViewOwn.allowed && !canViewQueue.allowed) {
        return {
          success: false,
          errorCode: 'NOT_FOUND',
          error: 'Request not found',
        };
      }

      logger.warn('Decision made without request.decide capability', {
        requestId,
        discordUserId: resolverId,
        resourceId: request.resourceId,
        reasonCode: authorization.reasonCode,
      });
      return {
        success: false,
        errorCode: 'FORBIDDEN',
        error: 'User cannot decide requests for this resource',
      };
    }

    // Check if request is still pending
    if (request.status !== 'PENDING') {
      return {
        success: false,
        errorCode: 'CONFLICT',
        error: `Request is no longer pending (status: ${request.status})`,
        request,
      };
    }

    // Check if request has expired
    if (request.expiresAt < new Date()) {
      const didExpire = await this.runTransaction(async (tx) => {
        const expired = await repositories.approvalRequests.expire(requestId, tx);
        await this.audit.log(
          {
            eventFamily: 'REQUEST_GRANT_LIFECYCLE',
            eventType: 'REQUEST_EXPIRE',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'request.expire',
            outcomeCode: 'SUCCESS',
            decisionCode: 'ALLOW',
            reasonCode: 'SERVICE',
            authoritySources: [],
            targetType: 'APPROVAL_REQUEST',
            targetId: request.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId: request.resourceId,
            requestId: request.id,
            payload: {},
          },
          tx
        );
        return expired;
      });
      if (didExpire) {
        this.events.publish({
          requestId: request.id,
          resourceId: request.resourceId,
          status: 'EXPIRED',
          action: request.action,
          requesterId: request.requesterId,
          updatedAt: new Date().toISOString(),
          eventType: 'REQUEST_EXPIRED',
        });
      }
      return {
        success: false,
        errorCode: 'CONFLICT',
        error: 'Request has expired',
        request: { ...request, status: 'EXPIRED' },
      };
    }

    const newStatus = decision === 'APPROVE' ? 'APPROVED' : 'DENIED';

    try {
      const { updatedRequest, grant } = await this.runTransaction(async (tx) => {
        await this.audit.log(
          {
            eventFamily: 'AUTHORIZATION',
            eventType: 'AUTHORIZATION_DECISION',
            surface: 'DOMAIN',
            operation: 'request.decide.authorize',
            outcomeCode: 'SUCCESS',
            capability: 'request.decide',
            decisionCode: authorization.decisionCode,
            reasonCode: authorization.reasonCode,
            authoritySources: authorization.authoritySources,
            targetType: 'APPROVAL_REQUEST',
            targetId: request.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId: request.resourceId,
            requestId: request.id,
            payload: {},
          },
          tx
        );

        let issuedGrant: ApprovalGrant | undefined;
        let grantExpiresAt: Date = new Date(Date.now() + 15 * 60 * 1000);
        let consumedConsentRecord: TOTPDelegationConsent | null = null;

        if (decision === 'APPROVE') {
          if (request.action === 'totp.code.read') {
            const nowMs = Date.now();
            // TOTP grants expire in 5 minutes (300 seconds) max
            grantExpiresAt = new Date(nowMs + 5 * 60 * 1000);

            // Fail closed if resource, linked TOTP account, or account metadata is missing
            const resource = await repositories.resources.findById(request.resourceId, tx);
            if (!resource || !resource.totpAccountId) {
              throw new ForbiddenError(
                'TOTP approval requires a currently linked TOTP account on the resource.'
              );
            }
            const accountMetadata = await repositories.totp.findMetadataById(
              resource.totpAccountId,
              tx
            );
            if (!accountMetadata) {
              throw new ForbiddenError('Linked TOTP account could not be found.');
            }
            const expectedTargetVersion = digestVersions(
              'totp-link',
              accountMetadata.version,
              resource.totpLinkVersion
            );
            if (
              request.targetId !== resource.totpAccountId ||
              request.targetVersion !== expectedTargetVersion
            ) {
              throw new ForbiddenError(
                'TOTP account link or seed version changed while this approval request was pending.'
              );
            }

            const isCustodyOwnerRequest =
              isHumanPrincipalType(request.requesterType) &&
              accountMetadata.ownerDiscordUserId === request.requesterId;
            if (!isCustodyOwnerRequest) {
              // Delegated TOTP access: link envelope policy and consent consumption are MANDATORY
              const linkEnvelope = validateTOTPLinkEnvelope(resource.totpDelegationEnvelope);
              if (
                !linkEnvelope ||
                linkEnvelope.resourceId !== resource.id ||
                linkEnvelope.accountOwnerDiscordUserId !== accountMetadata.ownerDiscordUserId ||
                linkEnvelope.accountVersion !== accountMetadata.version ||
                linkEnvelope.linkPolicyVersion !== resource.totpLinkVersion
              ) {
                throw new ForbiddenError(
                  'TOTP link envelope is missing, stale, or does not match current account custody and version.'
                );
              }
              const policy = linkEnvelope.delegationPolicy;
              if (
                !policy.allowDelegation ||
                !policy.allowedOperations.includes(CODE_OPERATION) ||
                !policy.allowedAuthFamilies.includes(request.authFamily) ||
                !policy.allowedAudiences.includes(request.audience)
              ) {
                throw new ForbiddenError(
                  'The current TOTP link policy does not permit this delegated approval.'
                );
              }

              let consent: TOTPDelegationConsent | null = null;
              if (consentId) {
                consent = await repositories.totp.findDelegationConsentById(consentId, tx);
              }
              if (!consent) {
                throw new ForbiddenError(
                  'Delegated TOTP approval requires an active, unconsumed TOTP delegation consent from the custody owner.'
                );
              }

              if (
                consent.authFamily !== request.authFamily ||
                consent.audience !== request.audience ||
                consent.operation !== request.action ||
                consent.requesterId !== request.requesterId ||
                consent.resourceId !== request.resourceId ||
                consent.totpAccountId !== resource.totpAccountId ||
                consent.ownerDiscordUserId !== accountMetadata.ownerDiscordUserId ||
                consent.accountVersion !== accountMetadata.version ||
                consent.linkVersion !== resource.totpLinkVersion
              ) {
                throw new ForbiddenError(
                  'TOTP delegation consent bindings do not match the current account custody, version, operation, auth family, audience, or subject.'
                );
              }

              grantExpiresAt = new Date(
                Math.min(
                  nowMs + 5 * 60 * 1000,
                  nowMs + policy.maxGrantTtlSeconds * 1000,
                  consent.maxGrantExpiresAt.getTime()
                )
              );
              if (grantExpiresAt.getTime() <= nowMs) {
                throw new ForbiddenError(
                  'TOTP delegation consent grant expiry has already elapsed.'
                );
              }

              const consumedConsent = await repositories.totp.consumeDelegationConsent(
                {
                  id: consent.id,
                  resourceId: request.resourceId,
                  totpAccountId: resource.totpAccountId,
                  operation: request.action,
                  requesterId: request.requesterId,
                  ownerDiscordUserId: accountMetadata.ownerDiscordUserId,
                  authFamily: request.authFamily,
                  audience: request.audience,
                  accountVersion: accountMetadata.version,
                  linkVersion: resource.totpLinkVersion,
                  grantExpiresAt,
                },
                tx
              );
              if (!consumedConsent) {
                throw new ForbiddenError(
                  'TOTP delegation consent is invalid, expired, or was already consumed.'
                );
              }
              consumedConsentRecord = consent;
            }
          }
        }

        // Atomic conditional transition
        const transitioned = await repositories.approvalRequests.transitionDecision(
          requestId,
          newStatus,
          resolverId,
          resolverType,
          tx
        );
        if (!transitioned) {
          throw new ConflictError(
            'Request is no longer pending or was decided/cancelled/expired concurrently.'
          );
        }

        if (decision === 'APPROVE') {
          if (consumedConsentRecord) {
            await this.audit.log(
              {
                eventFamily: 'TOTP_LIFECYCLE',
                eventType: 'TOTP_DELEGATION_CONSENT_CONSUME',
                surface: 'DOMAIN',
                operation: 'totp.delegation-consent.consume',
                outcomeCode: 'SUCCESS',
                decisionCode: 'ALLOW',
                reasonCode: 'AUTHENTICATED_SUBJECT',
                authoritySources: ['TOTP_OWNER'],
                targetType: 'TOTP_ACCOUNT',
                targetId: consumedConsentRecord.totpAccountId,
                actorType: principal.type,
                principalId: principal.id,
                actorId: principal.subjectId,
                authKind: principal.authKind,
                resourceId: request.resourceId,
                requestId: request.id,
                payload: { totpAccountId: consumedConsentRecord.totpAccountId },
              },
              tx
            );
          }

          issuedGrant = await repositories.approvalGrants.create(
            {
              id: crypto.randomUUID(),
              requestId: request.id,
              resourceId: request.resourceId,
              projectId: request.projectId,
              environmentId: request.environmentId,
              requesterId: request.requesterId,
              requesterType: request.requesterType,
              authKind: request.authKind,
              authFamily: request.authFamily,
              audience: request.audience,
              action: request.action,
              targetType: request.targetType,
              targetId: request.targetId,
              targetKey: request.targetKey,
              canonicalKeySet: request.canonicalKeySet,
              canonicalKeyDigest: request.canonicalKeyDigest,
              targetVersion: request.targetVersion,
              policyVersion: request.policyVersion,
              constraints: request.constraints,
              resolverId,
              resolverType,
              resolverEvidence: {
                decision,
                resolvedAt: new Date().toISOString(),
                authoritySources: authorization.authoritySources,
                reasonCode: authorization.reasonCode,
              },
              createdAt: new Date(),
              expiresAt: grantExpiresAt,
            },
            tx
          );

          await this.audit.log(
            {
              eventFamily: 'REQUEST_GRANT_LIFECYCLE',
              eventType: 'GRANT_ISSUE',
              surface: 'DOMAIN',
              operation: 'grant.issue',
              outcomeCode: 'SUCCESS',
              capability: 'request.decide',
              decisionCode: 'ALLOW',
              reasonCode: authorization.reasonCode,
              authoritySources: authorization.authoritySources,
              targetType: 'APPROVAL_GRANT',
              targetId: issuedGrant.id,
              actorType: principal.type,
              principalId: principal.id,
              actorId: resolverId,
              authKind: principal.authKind,
              resourceId: request.resourceId,
              requestId: request.id,
              grantId: issuedGrant.id,
              payload: {
                action: issuedGrant.action,
                targetKey: issuedGrant.targetKey,
                expiresAt: issuedGrant.expiresAt.toISOString(),
              },
            },
            tx
          );
        }

        await this.audit.log(
          {
            eventFamily: 'REQUEST_GRANT_LIFECYCLE',
            eventType: 'APPROVAL_DECISION',
            surface: 'DOMAIN',
            operation: 'request.decide',
            outcomeCode: newStatus === 'APPROVED' ? 'SUCCESS' : 'DENIED',
            capability: 'request.decide',
            decisionCode: 'ALLOW',
            reasonCode: authorization.reasonCode,
            authoritySources: authorization.authoritySources,
            targetType: 'APPROVAL_REQUEST',
            targetId: request.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: resolverId,
            authKind: principal.authKind,
            resolverType: principal.type,
            resolverId: principal.subjectId,
            resourceId: request.resourceId,
            requestId: request.id,
            grantId: issuedGrant ? issuedGrant.id : null,
            payload: {
              decision,
              requesterId: request.requesterId,
            },
          },
          tx
        );

        // Enqueue callback delivery events for all active registered destinations
        const activeDestinations = await repositories.callbackDestinations.findByResourceId(
          request.resourceId,
          'ACTIVE',
          tx
        );

        if (activeDestinations.length > 0) {
          for (const dest of activeDestinations) {
            const deliveryId = deterministicUUID(
              request.id + '_CALLBACK_' + dest.id + '_' + newStatus
            );
            const delivery = buildOutboxEvent({
              id: deliveryId,
              deliveryId,
              destinationId: dest.id,
              eventType: 'APPROVAL_CALLBACK',
              resourceId: request.resourceId,
              requestId: request.id,
              causationId: request.id,
              payload: {
                requestId: request.id,
                destinationId: dest.id,
                status: newStatus,
                targetVersion: request.targetVersion,
                grantId: issuedGrant ? issuedGrant.id : null,
              },
            });
            await repositories.outbox.create(delivery, tx);

            await this.audit.log(
              {
                eventFamily: 'DELIVERY',
                eventType: 'DELIVERY_ENQUEUE',
                surface: 'DOMAIN',
                operation: 'delivery.callback.enqueue',
                outcomeCode: 'QUEUED',
                decisionCode: 'ALLOW',
                reasonCode: authorization.reasonCode,
                authoritySources: authorization.authoritySources,
                targetType: 'DELIVERY',
                targetId: delivery.id,
                actorType: principal.type,
                principalId: principal.id,
                actorId: principal.subjectId,
                authKind: principal.authKind,
                resourceId: request.resourceId,
                requestId: request.id,
                correlationId: delivery.correlationId,
                causationId: delivery.causationId,
                payload: {
                  deliveryId: delivery.id,
                  destinationId: dest.id,
                  deliveryType: 'APPROVAL_CALLBACK',
                },
              },
              tx
            );
          }
        } else {
          // Enqueue single fallback callback delivery event deterministically
          const delivery = buildOutboxEvent({
            id: deterministicUUID(request.id + '_APPROVAL_CALLBACK'),
            eventType: 'APPROVAL_CALLBACK',
            resourceId: request.resourceId,
            requestId: request.id,
            causationId: request.id,
            payload: {
              requestId: request.id,
              status: newStatus,
              targetVersion: request.targetVersion,
              grantId: issuedGrant ? issuedGrant.id : null,
            },
          });
          await repositories.outbox.create(delivery, tx);

          await this.audit.log(
            {
              eventFamily: 'DELIVERY',
              eventType: 'DELIVERY_ENQUEUE',
              surface: 'DOMAIN',
              operation: 'delivery.callback.enqueue',
              outcomeCode: 'QUEUED',
              decisionCode: 'ALLOW',
              reasonCode: authorization.reasonCode,
              authoritySources: authorization.authoritySources,
              targetType: 'DELIVERY',
              targetId: delivery.id,
              actorType: principal.type,
              principalId: principal.id,
              actorId: principal.subjectId,
              authKind: principal.authKind,
              resourceId: request.resourceId,
              requestId: request.id,
              correlationId: delivery.correlationId,
              causationId: delivery.causationId,
              payload: { deliveryType: 'APPROVAL_CALLBACK' },
            },
            tx
          );
        }

        const updReq: ApprovalRequest = {
          ...request,
          status: newStatus,
          resolvedBy: resolverId,
          resolvedByType: resolverType,
          resolvedAt: new Date(),
        };

        return { updatedRequest: updReq, grant: issuedGrant };
      });

      logger.info('Recorded decision on approval request', {
        requestId,
        decision,
        byGuardianDiscordId: resolverId,
        newStatus,
      });

      this.events.publish({
        requestId: updatedRequest.id,
        resourceId: updatedRequest.resourceId,
        status: updatedRequest.status,
        action: updatedRequest.action,
        requesterId: updatedRequest.requesterId,
        updatedAt: (updatedRequest.resolvedAt ?? new Date()).toISOString(),
        eventType: newStatus === 'APPROVED' ? 'REQUEST_APPROVED' : 'REQUEST_DENIED',
      });

      const result: DecisionResult = {
        success: true,
        request: updatedRequest,
        grant,
      };

      return result;
    } catch (err) {
      if (err instanceof ConflictError) {
        return {
          success: false,
          errorCode: 'CONFLICT',
          error: err.message,
        };
      }
      if (err instanceof ForbiddenError || err instanceof AccessDeniedError) {
        return {
          success: false,
          errorCode: 'FORBIDDEN',
          error: err.message,
        };
      }
      logger.error('Failed to record decision atomically', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Cancel an approval request by its requester.
   */
  async cancelApprovalRequest(
    requestId: string,
    principal: Principal
  ): Promise<{
    success: boolean;
    error?: string;
    errorCode?: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT';
  }> {
    const { repositories } = this.deps;
    const request = await repositories.approvalRequests.findById(requestId);
    if (!request) {
      return { success: false, errorCode: 'NOT_FOUND', error: 'Request not found' };
    }

    const authorization = await hasCapability(repositories, principal, 'request.cancel-own', {
      requestId,
      resourceId: request.resourceId,
    });
    if (!authorization.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'request.cancel-own',
        outcomeCode: 'DENIED',
        capability: 'request.cancel-own',
        decisionCode: authorization.decisionCode,
        reasonCode: authorization.reasonCode,
        authoritySources: authorization.authoritySources,
        targetType: 'APPROVAL_REQUEST',
        targetId: request.id,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: request.resourceId,
        requestId: request.id,
        payload: {},
      });
      const canViewQueue = await hasCapability(repositories, principal, 'request.queue.view', {
        requestId,
        resourceId: request.resourceId,
      });
      if (!canViewQueue.allowed) {
        return { success: false, errorCode: 'NOT_FOUND', error: 'Request not found' };
      }
      return {
        success: false,
        errorCode: 'FORBIDDEN',
        error: 'Only the requester may cancel their own approval request.',
      };
    }

    try {
      await this.runTransaction(async (tx) => {
        const cancelled = await repositories.approvalRequests.cancel(
          requestId,
          principal.subjectId,
          tx
        );
        if (!cancelled) {
          throw new ConflictError(
            'Request is no longer pending or was cancelled/decided/expired concurrently.'
          );
        }

        await this.audit.log(
          {
            eventFamily: 'REQUEST_GRANT_LIFECYCLE',
            eventType: 'REQUEST_CANCEL',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'request.cancel-own',
            outcomeCode: 'SUCCESS',
            capability: 'request.cancel-own',
            decisionCode: 'ALLOW',
            reasonCode: authorization.reasonCode,
            authoritySources: authorization.authoritySources,
            targetType: 'APPROVAL_REQUEST',
            targetId: request.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId: request.resourceId,
            requestId: request.id,
            payload: {},
          },
          tx
        );
      });
      this.events.publish({
        requestId: request.id,
        resourceId: request.resourceId,
        status: 'CANCELLED',
        action: request.action,
        requesterId: request.requesterId,
        updatedAt: new Date().toISOString(),
        eventType: 'REQUEST_CANCELLED',
      });
      return { success: true };
    } catch (err) {
      if (err instanceof ConflictError) {
        return {
          success: false,
          errorCode: 'CONFLICT',
          error: err.message,
        };
      }
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Get an approval request by ID.
   */
  async getApprovalRequest(id: string): Promise<ApprovalRequest | null> {
    return this.deps.repositories.approvalRequests.findById(id);
  }

  /**
   * Atomically validate and consume an approval grant.
   */
  async consumeGrant(
    grantId: string,
    principal: Principal,
    action: string,
    currentTargetVersion: string,
    currentPolicyVersion: string,
    options?: {
      requiredAuthFamily?: string;
      requiredAudience?: string;
      canonicalKeyDigest?: string | null;
    },
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant> {
    const { repositories } = this.deps;
    if (!repositories.approvalGrants) {
      throw new AccessDeniedError('Approval grants repository not available.');
    }

    const grant = await repositories.approvalGrants.findById(grantId, tx);
    if (!grant) {
      throw new AccessDeniedError('Approval grant not found.');
    }

    if (grant.consumedAt) {
      throw new AccessDeniedError('Approval grant has already been consumed.');
    }

    if (grant.revokedAt) {
      throw new AccessDeniedError('Approval grant has been revoked.');
    }

    if (grant.expiresAt < new Date()) {
      throw new AccessDeniedError('Approval grant has expired.');
    }

    // Revalidate requester (WEB_SESSION and child WEB_BEARER share the WEB authFamily per KB §6.9)
    const isWebGrantType = (value: string): boolean =>
      value === 'WEB_SESSION' || value === 'WEB_BEARER';
    const isWebFamilyPair =
      grant.authFamily === 'WEB' &&
      isWebGrantType(grant.requesterType) &&
      isWebGrantType(grant.authKind) &&
      isWebGrantType(principal.type) &&
      isWebGrantType(principal.authKind);
    if (
      grant.requesterId !== principal.subjectId ||
      ((grant.requesterType !== principal.type || grant.authKind !== principal.authKind) &&
        !isWebFamilyPair)
    ) {
      throw new AccessDeniedError('Principal mismatch on approval grant.');
    }

    if (principal.scopes) {
      if (!principal.scopes.includes('grant.consume')) {
        throw new AccessDeniedError('Credential lacks grant.consume capability scope.');
      }
    } else if (principal.type !== 'DISCORD_USER' && principal.type !== 'WEB_SESSION') {
      throw new AccessDeniedError('Credential lacks grant.consume capability scope.');
    }

    // Revalidate authFamily and audience
    if (options?.requiredAuthFamily && grant.authFamily !== options.requiredAuthFamily) {
      throw new AccessDeniedError('Auth family mismatch on approval grant.');
    }
    if (options?.requiredAudience && grant.audience !== options.requiredAudience) {
      throw new AccessDeniedError('Audience mismatch on approval grant.');
    }

    // Revalidate action
    if (grant.action !== action) {
      throw new AccessDeniedError('Action mismatch on approval grant.');
    }

    // Revalidate canonicalKeyDigest
    if (
      options?.canonicalKeyDigest !== undefined &&
      grant.canonicalKeyDigest !== options.canonicalKeyDigest
    ) {
      throw new AccessDeniedError('Canonical key set digest mismatch on approval grant.');
    }

    // Revalidate target version
    if (grant.targetVersion !== currentTargetVersion) {
      throw new AccessDeniedError('Target state version mismatch. Consent has been invalidated.');
    }

    // Revalidate policy version
    if (grant.policyVersion !== currentPolicyVersion) {
      throw new AccessDeniedError('Policy version mismatch. Consent has been invalidated.');
    }

    const consumeFn = async (clientTx: Prisma.TransactionClient) => {
      const consumed = await repositories.approvalGrants.consume(grant.id, clientTx);
      if (!consumed) {
        throw new AccessDeniedError('Failed to consume approval grant atomically.');
      }

      await this.audit.log(
        {
          eventFamily: 'REQUEST_GRANT_LIFECYCLE',
          eventType: 'GRANT_CONSUME',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'grant.consume',
          outcomeCode: 'SUCCESS',
          capability: 'grant.consume',
          decisionCode: 'ALLOW',
          reasonCode: 'GRANT',
          authoritySources: ['APPROVAL_GRANT'],
          targetType: 'APPROVAL_GRANT',
          targetId: grant.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: grant.resourceId,
          requestId: grant.requestId,
          grantId: grant.id,
          payload: {
            action,
            targetKey: grant.targetKey,
            expiresAt: grant.expiresAt.toISOString(),
          },
        },
        clientTx
      );

      return { ...grant, consumedAt: new Date() };
    };

    if (tx) {
      return consumeFn(tx);
    } else {
      return this.runTransaction(consumeFn);
    }
  }

  /**
   * Automatically expire pending approval requests that have passed their expiration time.
   * @returns The number of expired requests
   */
  async cleanupExpiredRequests(): Promise<number> {
    const count = await this.runTransaction(async (tx) => {
      const expired = await this.deps.repositories.approvalRequests.expireRequests(tx);
      if (expired > 0) {
        await this.audit.log(
          {
            eventFamily: 'REQUEST_GRANT_LIFECYCLE',
            eventType: 'REQUEST_EXPIRY_SWEEP',
            surface: correlationStorage.getStore()?.surface ?? 'SYSTEM',
            operation: 'request.expiry.sweep',
            outcomeCode: 'SUCCESS',
            decisionCode: 'ALLOW',
            reasonCode: 'SERVICE',
            authoritySources: [],
            targetType: 'SYSTEM',
            actorType: 'SERVICE',
            principalId: 'service:request-expiry',
            authKind: 'SERVICE',
            payload: { expiredCount: expired },
          },
          tx
        );
      }
      return expired;
    });
    if (count > 0) {
      logger.info(`Cleaned up expired approval requests`, { count });
    }
    return count;
  }
}
