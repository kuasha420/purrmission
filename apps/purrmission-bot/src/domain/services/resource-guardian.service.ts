import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { correlationStorage } from '../../logging/correlationContext.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import type { Guardian, Principal } from '../models.js';
import { getEffectiveGuardians, hasCapability } from '../policy.js';
import { createDiscordPrincipal } from '../principal.js';
import type { ServiceDependencies } from './types.js';

/**
 * Service for managing resource Guardian assignments and lookups.
 */
export class ResourceGuardianService {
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
   * Find a specific explicit Guardian row for a resource and user.
   */
  async getGuardianAssignment(resourceId: string, discordUserId: string): Promise<Guardian | null> {
    return this.deps.repositories.guardians.findByResourceAndUser(resourceId, discordUserId);
  }

  /**
   * Principal-aware addGuardian for HTTP/web/CLI adapters.
   */
  async addGuardianWithPrincipal(
    resourceId: string,
    discordUserId: string,
    principal: Principal
  ): Promise<Guardian> {
    const { repositories } = this.deps;
    const resource = await repositories.resources.findMetadataById(resourceId);
    if (!resource) {
      throw new NotFoundError('Resource not found');
    }
    const decision = await hasCapability(repositories, principal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      const viewDecision = await hasCapability(repositories, principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(decision.safeExplanation);
    }

    const existing = await repositories.guardians.findByResourceAndUser(resourceId, discordUserId);
    if (existing) {
      throw new ConflictError('User is already a guardian for this resource.');
    }

    return this.runTransaction(async (tx) => {
      const created = await repositories.guardians.add(
        {
          id: crypto.randomUUID(),
          resourceId,
          discordUserId,
          role: 'GUARDIAN',
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'RESOURCE_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'resource.guardian.add',
          outcomeCode: 'SUCCESS',
          capability: 'guardian.manage',
          decisionCode: decision.decisionCode,
          reasonCode: decision.reasonCode,
          authoritySources: decision.authoritySources,
          targetType: 'RESOURCE',
          targetId: resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { guardianId: created.id, memberUserId: discordUserId },
        },
        tx
      );
      return created;
    });
  }

  /**
   * Principal-aware removeGuardian for HTTP/web/CLI adapters.
   */
  async removeGuardianWithPrincipal(
    resourceId: string,
    principal: Principal,
    targetUserId: string
  ): Promise<void> {
    const { repositories } = this.deps;
    const resource = await repositories.resources.findMetadataById(resourceId);
    if (!resource) {
      throw new NotFoundError('Resource not found');
    }
    const decision = await hasCapability(repositories, principal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      const viewDecision = await hasCapability(repositories, principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(decision.safeExplanation);
    }

    const targetGuardian = await repositories.guardians.findByResourceAndUser(
      resourceId,
      targetUserId
    );
    if (!targetGuardian) {
      throw new NotFoundError('Guardian assignment not found.');
    }
    if (targetGuardian.role === 'OWNER') {
      throw new ConflictError('Cannot remove the resource owner.');
    }

    await this.runTransaction(async (tx) => {
      await repositories.guardians.remove(resourceId, targetUserId, tx);
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'RESOURCE_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'resource.guardian.remove',
          outcomeCode: 'SUCCESS',
          capability: 'guardian.manage',
          decisionCode: decision.decisionCode,
          reasonCode: decision.reasonCode,
          authoritySources: decision.authoritySources,
          targetType: 'RESOURCE',
          targetId: resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { memberUserId: targetUserId },
        },
        tx
      );
    });
  }

  /**
   * Check if a user has Guardian or Owner context on a resource via canonical capability evaluation.
   */
  async isGuardian(resourceId: string, userId: string): Promise<boolean> {
    const decision = await hasCapability(
      this.deps.repositories,
      createDiscordPrincipal(userId),
      'guardian.context.read',
      { resourceId }
    );
    return decision.allowed;
  }

  /**
   * Add a guardian to a resource.
   */
  async addGuardian(
    resourceId: string,
    discordUserId: string,
    actorId: string
  ): Promise<{ success: boolean; guardian?: Guardian; error?: string }> {
    const { repositories } = this.deps;

    const resource = await repositories.resources.findById(resourceId);
    if (!resource) {
      return {
        success: false,
        error: `Resource not found: ${resourceId}`,
      };
    }

    const actorPrincipal = createDiscordPrincipal(actorId);
    const decision = await hasCapability(repositories, actorPrincipal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      return { success: false, error: 'Only the resource owner can add guardians.' };
    }

    const existing = await repositories.guardians.findByResourceAndUser(resourceId, discordUserId);
    if (existing) {
      return {
        success: false,
        error: 'User is already a guardian for this resource',
      };
    }

    const guardian = await this.runTransaction(async (tx) => {
      const created = await repositories.guardians.add(
        {
          id: crypto.randomUUID(),
          resourceId,
          discordUserId,
          role: 'GUARDIAN',
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'RESOURCE_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'resource.guardian.add',
          outcomeCode: 'SUCCESS',
          capability: 'guardian.manage',
          decisionCode: decision.decisionCode,
          reasonCode: decision.reasonCode,
          authoritySources: decision.authoritySources,
          targetType: 'RESOURCE',
          targetId: resourceId,
          actorType: actorPrincipal.type,
          principalId: actorPrincipal.id,
          actorId,
          authKind: actorPrincipal.authKind,
          resourceId,
          payload: { guardianId: created.id, memberUserId: discordUserId },
        },
        tx
      );
      return created;
    });

    logger.info('Added guardian to resource', {
      resourceId,
      guardianId: guardian.id,
      discordUserId,
    });

    return { success: true, guardian };
  }

  /**
   * Remove a guardian from a resource.
   */
  async removeGuardian(
    resourceId: string,
    actorId: string,
    targetUserId: string
  ): Promise<{ success: boolean; error?: string }> {
    const { repositories } = this.deps;

    const actorPrincipal = createDiscordPrincipal(actorId);
    const decision = await hasCapability(repositories, actorPrincipal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      return { success: false, error: 'Only the resource owner can remove guardians.' };
    }

    const targetGuardian = await repositories.guardians.findByResourceAndUser(
      resourceId,
      targetUserId
    );
    if (!targetGuardian) {
      return { success: false, error: 'User is not a guardian of this resource.' };
    }
    if (targetGuardian.role === 'OWNER') {
      return { success: false, error: 'Cannot remove the resource owner.' };
    }

    await this.runTransaction(async (tx) => {
      await repositories.guardians.remove(resourceId, targetUserId, tx);
      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'RESOURCE_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'resource.guardian.remove',
          outcomeCode: 'SUCCESS',
          capability: 'guardian.manage',
          decisionCode: decision.decisionCode,
          reasonCode: decision.reasonCode,
          authoritySources: decision.authoritySources,
          targetType: 'RESOURCE',
          targetId: resourceId,
          actorType: actorPrincipal.type,
          principalId: actorPrincipal.id,
          actorId,
          authKind: actorPrincipal.authKind,
          resourceId,
          payload: { memberUserId: targetUserId },
        },
        tx
      );
    });

    logger.info('Removed guardian from resource', {
      resourceId,
      actorId,
      targetUserId,
    });

    return { success: true };
  }

  /**
   * List confirmed guardians for a resource.
   */
  async listGuardians(
    resourceId: string,
    actorId: string
  ): Promise<{ success: boolean; guardians?: Guardian[]; error?: string }> {
    const decision = await hasCapability(
      this.deps.repositories,
      createDiscordPrincipal(actorId),
      'guardian.view',
      { resourceId }
    );
    if (!decision.allowed) {
      return {
        success: false,
        error: 'Access denied. Only the resource owner may list Guardian assignments.',
      };
    }

    const guardians = await getEffectiveGuardians(this.deps.repositories, resourceId);
    return { success: true, guardians };
  }

  /**
   * Get guardians for a resource.
   */
  async getGuardians(resourceId: string): Promise<Guardian[]> {
    return getEffectiveGuardians(this.deps.repositories, resourceId);
  }
}
