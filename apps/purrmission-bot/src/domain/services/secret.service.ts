import type { ServiceDependencies } from './types.js';
import type { Prisma } from '@prisma/client';
import type { ResourceField, ResourceFieldMetadata, Principal } from '../models.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import { AccessDeniedError, ForbiddenError } from '../auth.js';
import {
  ResourceNotFoundError,
  DuplicateError,
  ValidationError,
  ConflictError,
} from '../errors.js';
import { hasCapability } from '../policy.js';
import { audienceForPrincipal, authFamilyForPrincipal } from '../principal.js';
import { resolveTargetVersions } from '../target_versions.js';
import { correlationStorage } from '../../logging/correlationContext.js';

export class SecretService {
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

  /**
   * Create a new field for a resource.
   */
  async createField(
    resourceId: string,
    name: string,
    value: string,
    principal: Principal
  ): Promise<ResourceField> {
    const { repositories } = this.deps;

    // Verify resource exists via metadata projection (no secret decryption)
    const resource = await repositories.resources.findMetadataById(resourceId);
    if (!resource) {
      throw new ResourceNotFoundError(`Resource not found: ${resourceId}`);
    }

    const decision = await hasCapability(repositories, principal, 'secret.write', {
      resourceId,
      fieldName: name,
    });
    if (!decision.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'secret.create',
        outcomeCode: 'DENIED',
        capability: 'secret.write',
        decisionCode: decision.decisionCode,
        reasonCode: decision.reasonCode,
        authoritySources: decision.authoritySources,
        targetType: 'SECRET',
        targetId: `${resourceId}:${name}`,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        payload: { fieldName: name },
      });
      throw new ForbiddenError(decision.safeExplanation);
    }

    // Check if field already exists without decrypting secret values
    const existing = await repositories.resourceFields.findMetadataByResourceAndName(
      resourceId,
      name
    );
    if (existing) {
      throw new DuplicateError(`Field '${name}' already exists for this resource`);
    }

    try {
      const field = await this.runTransaction(async (tx) => {
        const createdField = await repositories.resourceFields.create(
          {
            resourceId,
            name,
            value,
          },
          tx
        );

        await this.audit.log(
          {
            eventFamily: 'SECRET_LIFECYCLE',
            eventType: 'SECRET_CREATE',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'secret.create',
            outcomeCode: 'SUCCESS',
            capability: 'secret.write',
            decisionCode: decision.decisionCode,
            reasonCode: decision.reasonCode,
            authoritySources: decision.authoritySources,
            targetType: 'SECRET',
            targetId: `${resourceId}:${name}`,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId,
            payload: { fieldName: name }, // Redacted value!
          },
          tx
        );
        return createdField;
      });

      logger.info('Created resource field', {
        resourceId,
        fieldName: name,
      });

      return field;
    } catch (err) {
      logger.error('Failed to create field atomically', {
        resourceId,
        name,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async listFieldsMetadata(resourceId: string): Promise<ResourceFieldMetadata[]> {
    const { repositories } = this.deps;
    return repositories.resourceFields.findMetadataByResourceId(resourceId);
  }

  async revealField(
    resourceId: string,
    name: string,
    principal: Principal,
    grantId?: string
  ): Promise<ResourceField | null> {
    const decision = await hasCapability(this.deps.repositories, principal, 'secret.value.read', {
      resourceId,
      fieldName: name,
    });

    let consumedGrantId: string | null = null;

    if (decision.allowed) {
      // Direct access allowed
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'secret.value.read.authorize',
        outcomeCode: 'SUCCESS',
        capability: 'secret.value.read',
        decisionCode: decision.decisionCode,
        reasonCode: decision.reasonCode,
        authoritySources: decision.authoritySources,
        targetType: 'SECRET',
        targetId: `${resourceId}:${name}`,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        payload: { fieldName: name },
      });
    } else if (grantId && this.deps.approval) {
      const approvalService = this.deps.approval;
      // Delegated access via grant
      const versions = await resolveTargetVersions(
        this.deps.repositories,
        resourceId,
        'secret.value.read',
        name
      );
      if (!versions) return null;

      const authFamily = authFamilyForPrincipal(principal);
      const audience = audienceForPrincipal(principal);

      try {
        await this.runTransaction(async (tx) => {
          await approvalService.consumeGrant(
            grantId,
            principal,
            'secret.value.read',
            versions.targetVersion,
            versions.policyVersion,
            {
              requiredAuthFamily: authFamily,
              requiredAudience: audience,
              canonicalKeyDigest: versions.canonicalKeyDigest,
            },
            tx
          );
        });
        consumedGrantId = grantId;
      } catch (err) {
        if (err instanceof AccessDeniedError || err instanceof ConflictError) {
          return null;
        }
        logger.error('Failed to consume grant in revealField', {
          error: err instanceof Error ? err.message : String(err),
          resourceId,
          fieldName: name,
        });
        throw err;
      }
    } else {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'secret.value.read.authorize',
        outcomeCode: 'DENIED',
        capability: 'secret.value.read',
        decisionCode: decision.decisionCode,
        reasonCode: decision.reasonCode,
        authoritySources: decision.authoritySources,
        targetType: 'SECRET',
        targetId: `${resourceId}:${name}`,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        payload: { fieldName: name },
      });
      return null;
    }

    const revealAuditBase = {
      eventFamily: 'SECRET_LIFECYCLE' as const,
      eventType: 'SECRET_REVEAL' as const,
      surface: correlationStorage.getStore()?.surface ?? ('DOMAIN' as const),
      operation: 'secret.value.reveal',
      capability: 'secret.value.read' as const,
      decisionCode: 'ALLOW' as const,
      reasonCode: consumedGrantId ? ('GRANT' as const) : decision.reasonCode,
      authoritySources: consumedGrantId ? (['APPROVAL_GRANT'] as const) : decision.authoritySources,
      targetType: 'SECRET' as const,
      targetId: `${resourceId}:${name}`,
      actorType: principal.type,
      principalId: principal.id,
      actorId: principal.subjectId,
      authKind: principal.authKind,
      resourceId,
      grantId: consumedGrantId,
      payload: { fieldName: name },
    };

    // Persist fail-closed authorized-reveal intent before decrypting the field value
    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: 'QUEUED',
    });

    let field: ResourceField | null;
    try {
      field = await this.deps.repositories.resourceFields.findByResourceAndName(resourceId, name);
    } catch (err) {
      try {
        await this.audit.log({
          ...revealAuditBase,
          authoritySources: [...revealAuditBase.authoritySources],
          outcomeCode: 'FAILURE',
        });
      } catch (auditErr) {
        logger.error('Failed to record SECRET_REVEAL failure outcome', {
          resourceId,
          fieldName: name,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      throw err;
    }

    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: field ? 'SUCCESS' : 'NOOP',
    });
    return field;
  }

  async getFieldMetadata(resourceId: string, name: string): Promise<ResourceFieldMetadata | null> {
    const { repositories } = this.deps;
    return repositories.resourceFields.findMetadataByResourceAndName(resourceId, name);
  }

  /**
   * Delete a field from a resource.
   */
  async deleteField(resourceId: string, name: string, principal: Principal): Promise<void> {
    const { repositories } = this.deps;

    const decision = await hasCapability(repositories, principal, 'secret.delete', {
      resourceId,
      fieldName: name,
    });
    if (!decision.allowed) {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'AUTHORIZATION_DECISION',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'secret.delete',
        outcomeCode: 'DENIED',
        capability: 'secret.delete',
        decisionCode: decision.decisionCode,
        reasonCode: decision.reasonCode,
        authoritySources: decision.authoritySources,
        targetType: 'SECRET',
        targetId: `${resourceId}:${name}`,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        payload: { fieldName: name },
      });
      throw new ForbiddenError(decision.safeExplanation);
    }

    const field = await repositories.resourceFields.findMetadataByResourceAndName(resourceId, name);
    if (!field) {
      // Idempotent success
      return;
    }

    try {
      await this.runTransaction(async (tx) => {
        await repositories.resourceFields.delete(field.id, tx);

        await this.audit.log(
          {
            eventFamily: 'SECRET_LIFECYCLE',
            eventType: 'SECRET_DELETE',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'secret.delete',
            outcomeCode: 'SUCCESS',
            capability: 'secret.delete',
            decisionCode: decision.decisionCode,
            reasonCode: decision.reasonCode,
            authoritySources: decision.authoritySources,
            targetType: 'SECRET',
            targetId: `${resourceId}:${name}`,
            actorType: principal.type,
            principalId: principal.id,
            actorId: principal.subjectId,
            authKind: principal.authKind,
            resourceId,
            payload: { fieldName: name },
          },
          tx
        );
      });

      logger.info('Deleted resource field', {
        resourceId,
        fieldName: name,
      });
    } catch (err) {
      logger.error('Failed to delete field atomically', {
        resourceId,
        name,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Set secrets in batch with strict validation constraints and transactional execution.
   */
  async setSecrets(
    resourceId: string,
    secrets: Record<string, string>,
    actorPrincipal: Principal
  ): Promise<void> {
    const { repositories } = this.deps;

    // 1. Verify resource exists
    const resource = await repositories.resources.findById(resourceId);
    if (!resource) {
      throw new ResourceNotFoundError(`Resource not found: ${resourceId}`);
    }

    // 2. Validate batch constraints
    const entries = Object.entries(secrets);
    if (entries.length > 100) {
      throw new ValidationError('Secret batch count exceeds maximum of 100.');
    }

    let totalSize = 0;
    const keyPattern = /^[a-zA-Z0-9_-]+$/;

    for (const [key, value] of entries) {
      if (!keyPattern.test(key)) {
        throw new ValidationError(
          `Invalid secret key format: "${key}". Only alphanumeric, underscores, and hyphens are allowed.`
        );
      }
      if (key.length > 250) {
        throw new ValidationError(`Secret key "${key}" exceeds maximum length of 250 characters.`);
      }
      if (value.length > 65536) {
        throw new ValidationError(`Secret value for "${key}" exceeds maximum size of 64KB.`);
      }
      totalSize += key.length + value.length;
    }

    if (totalSize > 524288) {
      throw new ValidationError('Total secret batch size exceeds maximum of 512KB.');
    }

    // 3. Perform batch mutation inside a single database transaction
    await this.runTransaction(async (tx) => {
      for (const [key, value] of entries) {
        const existing = await repositories.resourceFields.findMetadataByResourceAndName(
          resourceId,
          key,
          tx
        );
        let eventType: 'SECRET_CREATE' | 'SECRET_UPDATE' = 'SECRET_CREATE';

        if (existing) {
          await repositories.resourceFields.update(existing.id, value, tx);
          eventType = 'SECRET_UPDATE';
        } else {
          await repositories.resourceFields.create(
            {
              resourceId,
              name: key,
              value,
            },
            tx
          );
        }

        await this.audit.log(
          {
            eventFamily: 'SECRET_LIFECYCLE',
            eventType,
            surface: 'DOMAIN',
            operation: existing ? 'secret.update' : 'secret.create',
            outcomeCode: 'SUCCESS',
            capability: 'secret.write',
            decisionCode: 'ALLOW',
            reasonCode: actorPrincipal.type === 'SERVICE' ? 'SERVICE' : 'AUTHENTICATED_SUBJECT',
            authoritySources:
              actorPrincipal.type === 'SERVICE' ? ['SCOPED_CREDENTIAL'] : ['AUTHENTICATED_SUBJECT'],
            targetType: 'SECRET',
            targetId: `${resourceId}:${key}`,
            actorType: actorPrincipal.type,
            principalId: actorPrincipal.id,
            actorId: actorPrincipal.subjectId,
            authKind: actorPrincipal.authKind,
            resourceId,
            payload: { fieldName: key },
          },
          tx
        );
      }
    });
  }
}
