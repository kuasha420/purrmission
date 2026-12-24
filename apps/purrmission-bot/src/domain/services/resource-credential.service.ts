import type { ServiceDependencies } from './types.js';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type {
  Resource,
  Credential,
  Principal,
  Capability,
  CapabilityContext,
  EvaluationResult,
} from '../models.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import { ForbiddenError } from '../auth.js';
import { ResourceNotFoundError, NotFoundError } from '../errors.js';
import { hasCapability } from '../policy.js';
import {
  computeAllKeyedDigestCandidates,
  computeKeyedDigestRecord,
  KeyManager,
} from '../crypto.js';
import { rateLimiter } from '../../infra/rateLimit.js';

export class ResourceCredentialService {
  readonly deps: ServiceDependencies;
  private readonly audit: AuditService;

  constructor(deps: ServiceDependencies) {
    this.deps = deps;
    this.audit = deps.audit;
  }

  private async runTransaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.deps.repositories.transaction(callback);
  }

  private async evaluateCapability(
    principal: Principal,
    capability: Capability,
    context: CapabilityContext
  ): Promise<EvaluationResult> {
    return hasCapability(this.deps.repositories, principal, capability, context);
  }

  /**
   * Verify an API key and return the resource.
   */
  async verifyApiKey(
    apiKey: string,
    clientIp?: string
  ): Promise<{ resource: Resource; principal: Principal } | null> {
    const { repositories } = this.deps;
    const limiterKey = clientIp ? `resource-credential-validation-failure-check:${clientIp}` : null;

    if (limiterKey && rateLimiter.isLimited(limiterKey)) {
      await this.audit.log({
        eventFamily: 'AUTHENTICATION',
        eventType: 'CREDENTIAL_USE',
        surface: 'DOMAIN',
        operation: 'resource.api-key.validate',
        outcomeCode: 'DENIED',
        decisionCode: 'DENY',
        reasonCode: 'INVALID_AUTH',
        authoritySources: [],
        targetType: 'CREDENTIAL',
        actorType: 'SERVICE',
        principalId: 'anonymous:resource-api-key',
        authKind: 'SERVICE',
        payload: { throttled: true },
      });
      return null;
    }

    // 1. Try new digested credentials lookup
    let credential: Credential | null = null;
    let matchedKeyId: string | null = null;
    for (const candidate of computeAllKeyedDigestCandidates(apiKey, 'RESOURCE_API_KEY')) {
      credential = await repositories.credentials.findByDigest(candidate.digest);
      if (credential) {
        matchedKeyId = candidate.keyId;
        break;
      }
    }

    if (
      credential &&
      credential.type === 'RESOURCE_API_KEY' &&
      credential.digestKeyId === matchedKeyId &&
      credential.audience === 'api' &&
      credential.targetType === 'RESOURCE' &&
      credential.targetId === credential.subjectId &&
      credential.scopes.includes('request.create') &&
      !credential.revokedAt &&
      (!credential.expiresAt || credential.expiresAt > new Date())
    ) {
      const resource = await repositories.resources.findById(credential.targetId);
      if (!resource) return null;
      const acceptedCredential = credential;
      const principal: Principal = {
        type: 'RESOURCE_API_KEY',
        id: credential.id,
        subjectId: resource.id,
        authKind: 'API_KEY',
        scopes: credential.scopes,
        audience: credential.audience,
        credentialTarget: { type: 'RESOURCE', id: resource.id },
        expiresAt: credential.expiresAt,
        createdAt: credential.createdAt,
        lastUsedAt: new Date(),
      };
      await this.runTransaction(async (tx) => {
        if (matchedKeyId !== KeyManager.getActiveKeyId('RESOURCE_API_KEY')) {
          const active = computeKeyedDigestRecord(apiKey, 'RESOURCE_API_KEY');
          await repositories.credentials.updateDigest(
            acceptedCredential.id,
            active.digest,
            active.keyId,
            tx
          );
        }
        await repositories.credentials.updateLastUsed(acceptedCredential.id, tx);
        await this.audit.log(
          {
            eventFamily: 'AUTHENTICATION',
            eventType: 'CREDENTIAL_USE',
            surface: 'DOMAIN',
            operation: 'resource.api-key.validate',
            outcomeCode: resource ? 'SUCCESS' : 'DENIED',
            decisionCode: resource ? 'ALLOW' : 'DENY',
            reasonCode: resource ? 'AUTHENTICATED_SUBJECT' : 'INVALID_AUTH',
            authoritySources: resource ? ['SCOPED_CREDENTIAL'] : [],
            targetType: 'CREDENTIAL',
            targetId: credential.id,
            actorType: 'RESOURCE_API_KEY',
            principalId: credential.id,
            actorId: credential.subjectId,
            authKind: 'API_KEY',
            resourceId: resource?.id ?? credential.subjectId,
            payload: {},
          },
          tx
        );
      });
      return { resource, principal };
    }

    if (limiterKey) {
      rateLimiter.check(limiterKey);
    }
    await this.audit.log({
      eventFamily: 'AUTHENTICATION',
      eventType: 'CREDENTIAL_USE',
      surface: 'DOMAIN',
      operation: 'resource.api-key.validate',
      outcomeCode: 'DENIED',
      decisionCode: 'DENY',
      reasonCode: 'INVALID_AUTH',
      authoritySources: [],
      targetType: 'CREDENTIAL',
      actorType: 'SERVICE',
      principalId: 'anonymous:resource-api-key',
      authKind: 'SERVICE',
      payload: {},
    });

    return null;
  }

  /**
   * Mint a new API key for a resource.
   */
  async mintApiKey(
    resourceId: string,
    principal: Principal,
    name: string,
    expiresInMs?: number
  ): Promise<{ plaintext: string; credential: Credential }> {
    const { repositories } = this.deps;

    // Verify Resource Authority (actor must be resource owner)
    const decision = await this.evaluateCapability(principal, 'resource.api-key.mint', {
      resourceId,
    });
    const hasOwnerAccess = decision.allowed && decision.decisionCode === 'ALLOW';
    if (!hasOwnerAccess) {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError('Only the Resource Owner can mint API keys.');
    }

    const resource = await repositories.resources.findById(resourceId);
    if (!resource) {
      throw new ResourceNotFoundError(`Resource not found: ${resourceId}`);
    }

    const plaintext = 'pur_' + crypto.randomBytes(32).toString('base64url');
    const digest = computeKeyedDigestRecord(plaintext, 'RESOURCE_API_KEY');
    const prefix = plaintext.substring(0, 12);

    const expiresAt = expiresInMs ? new Date(Date.now() + expiresInMs) : null;

    let credential!: Credential;

    try {
      await this.runTransaction(async (tx) => {
        credential = await repositories.credentials.create(
          {
            type: 'RESOURCE_API_KEY',
            subjectId: resourceId,
            name,
            digest: digest.digest,
            digestKeyId: digest.keyId,
            prefix,
            scopes: ['resource.view', 'request.create'],
            audience: 'api',
            targetType: 'RESOURCE',
            targetId: resourceId,
            expiresAt,
            revokedAt: null,
            revokedReason: null,
          },
          tx
        );

        // Update resource version to rotate it
        await repositories.resources.update(resourceId, { version: crypto.randomUUID() }, tx);

        await this.audit.log(
          {
            eventFamily: 'AUTHENTICATION',
            eventType: 'API_KEY_MINT',
            surface: 'DOMAIN',
            operation: 'resource.api-key.mint',
            outcomeCode: 'SUCCESS',
            capability: 'resource.api-key.mint',
            decisionCode: 'ALLOW',
            reasonCode: 'OWNER',
            authoritySources: ['RESOURCE_OWNER'],
            targetType: 'CREDENTIAL',
            targetId: credential.id,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId,
            payload: { credentialId: credential.id },
          },
          tx
        );
      });
    } catch (err) {
      logger.error('Failed to mint API key atomically', {
        resourceId,
        name,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    return { plaintext, credential };
  }

  async mintServiceCredential(
    resourceId: string,
    principal: Principal,
    serviceName: string,
    name: string,
    scopes: Capability[],
    expiresInMs?: number
  ): Promise<{ plaintext: string; credential: Credential }> {
    const decision = await this.evaluateCapability(principal, 'resource.api-key.mint', {
      resourceId,
    });
    if (!decision.allowed || decision.decisionCode !== 'ALLOW') {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError('Only the Resource Owner can mint service credentials.');
    }
    if (!(await this.deps.repositories.resources.findById(resourceId))) {
      throw new ResourceNotFoundError(`Resource not found: ${resourceId}`);
    }
    const plaintext = 'pur_svc_' + crypto.randomBytes(32).toString('base64url');
    const digest = computeKeyedDigestRecord(plaintext, 'SERVICE_CREDENTIAL');
    const expiresAt = expiresInMs ? new Date(Date.now() + expiresInMs) : null;
    return this.runTransaction(async (tx) => {
      const credential = await this.deps.repositories.credentials.create(
        {
          type: 'SERVICE_CREDENTIAL',
          subjectId: serviceName,
          name,
          digest: digest.digest,
          digestKeyId: digest.keyId,
          prefix: plaintext.substring(0, 16),
          scopes,
          audience: 'service',
          targetType: 'RESOURCE',
          targetId: resourceId,
          expiresAt,
          revokedAt: null,
          revokedReason: null,
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'SERVICE_CREDENTIAL_MINT',
          surface: 'DOMAIN',
          operation: 'resource.service-credential.mint',
          outcomeCode: 'SUCCESS',
          capability: 'resource.api-key.mint',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: decision.authoritySources,
          targetType: 'CREDENTIAL',
          targetId: credential.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { credentialId: credential.id },
        },
        tx
      );
      return { plaintext, credential };
    });
  }

  async rotateApiKey(
    resourceId: string,
    credentialId: string,
    principal: Principal
  ): Promise<{ plaintext: string; credential: Credential }> {
    const { repositories } = this.deps;
    const decision = await this.evaluateCapability(principal, 'resource.api-key.rotate', {
      resourceId,
    });
    if (!decision.allowed || decision.decisionCode !== 'ALLOW') {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError('Only the Resource Owner can rotate API keys.');
    }
    return this.runTransaction(async (tx) => {
      const current = await repositories.credentials.findById(credentialId, tx);
      if (
        !current ||
        (current.type !== 'RESOURCE_API_KEY' && current.type !== 'SERVICE_CREDENTIAL') ||
        current.targetType !== 'RESOURCE' ||
        current.targetId !== resourceId ||
        current.revokedAt
      ) {
        throw new ForbiddenError('Credential is not eligible for rotation.');
      }
      const purpose =
        current.type === 'SERVICE_CREDENTIAL' ? 'SERVICE_CREDENTIAL' : 'RESOURCE_API_KEY';
      const plaintext =
        (current.type === 'SERVICE_CREDENTIAL' ? 'pur_svc_' : 'pur_') +
        crypto.randomBytes(32).toString('base64url');
      const digest = computeKeyedDigestRecord(plaintext, purpose);
      const credential = await repositories.credentials.create(
        {
          type: current.type,
          subjectId: current.subjectId,
          name: current.name,
          digest: digest.digest,
          digestKeyId: digest.keyId,
          prefix: plaintext.substring(0, current.type === 'SERVICE_CREDENTIAL' ? 16 : 12),
          scopes: current.scopes,
          audience: current.audience,
          targetType: current.targetType,
          targetId: current.targetId,
          expiresAt: current.expiresAt,
          revokedAt: null,
          revokedReason: null,
        },
        tx
      );
      await repositories.credentials.revoke(current.id, 'rotated', tx);
      await repositories.resources.update(resourceId, { version: crypto.randomUUID() }, tx);
      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'CREDENTIAL_ROTATE',
          surface: 'DOMAIN',
          operation: 'resource.api-key.rotate',
          outcomeCode: 'SUCCESS',
          capability: 'resource.api-key.rotate',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['RESOURCE_OWNER'],
          targetType: 'CREDENTIAL',
          targetId: credential.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { credentialId: credential.id },
        },
        tx
      );
      return { plaintext, credential };
    });
  }

  /**
   * Revoke an API key.
   */
  async revokeApiKey(
    resourceId: string,
    credentialId: string,
    principal: Principal
  ): Promise<void> {
    const { repositories } = this.deps;

    // Verify Resource Authority (actor must be resource owner)
    const decision = await this.evaluateCapability(principal, 'resource.api-key.revoke', {
      resourceId,
    });
    const hasOwnerAccess = decision.allowed && decision.decisionCode === 'ALLOW';
    if (!hasOwnerAccess) {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError('Only the Resource Owner can revoke credentials.');
    }

    const credential = await repositories.credentials.findById(credentialId);
    if (!credential || credential.targetType !== 'RESOURCE' || credential.targetId !== resourceId) {
      throw new ForbiddenError('Credential is not bound to this Resource.');
    }

    try {
      await this.runTransaction(async (tx) => {
        await repositories.credentials.revoke(credentialId, 'owner-revoked', tx);

        // Update resource version
        await repositories.resources.update(resourceId, { version: crypto.randomUUID() }, tx);

        await this.audit.log(
          {
            eventFamily: 'AUTHENTICATION',
            eventType:
              credential.type === 'SERVICE_CREDENTIAL' ? 'CREDENTIAL_REVOKE' : 'API_KEY_REVOKE',
            surface: 'DOMAIN',
            operation: 'resource.api-key.revoke',
            outcomeCode: 'SUCCESS',
            capability: 'resource.api-key.revoke',
            decisionCode: 'ALLOW',
            reasonCode: 'OWNER',
            authoritySources: ['RESOURCE_OWNER'],
            targetType: 'CREDENTIAL',
            targetId: credentialId,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId,
            payload: { credentialId },
          },
          tx
        );
      });
    } catch (err) {
      logger.error('Failed to revoke API key atomically', {
        resourceId,
        credentialId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * List API keys/credentials for a resource.
   */
  async listApiKeys(resourceId: string, principal: Principal): Promise<Credential[]> {
    const { repositories } = this.deps;

    const decision = await this.evaluateCapability(principal, 'resource.api-key.list', {
      resourceId,
    });
    if (!decision.allowed) {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError('Access denied. Only the resource owner may list API keys.');
    }

    const resource = await repositories.resources.findMetadataById(resourceId);
    if (!resource) {
      throw new NotFoundError('Resource not found');
    }

    return repositories.credentials.findByTarget('RESOURCE', resourceId);
  }
}
