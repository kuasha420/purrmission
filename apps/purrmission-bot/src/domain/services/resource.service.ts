import { ResourceCredentialService } from './resource-credential.service.js';
import { SecretService } from './secret.service.js';
import { TotpService } from './totp.service.js';
import type { ServiceDependencies } from './types.js';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type {
  Resource,
  Guardian,
  TOTPAccount,
  TOTPAccountMetadata,
  ResourceField,
  ResourceFieldMetadata,
  TOTPLinkConsent,
  TOTPDelegationConsent,
  Credential,
  Principal,
  Capability,
  CapabilityContext,
  EvaluationResult,
} from '../models.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import { getEffectiveGuardians, hasCapability } from '../policy.js';
import { createDiscordPrincipal } from '../principal.js';
import { computeKeyedDigestRecord } from '../crypto.js';
import { correlationStorage } from '../../logging/correlationContext.js';

/**
 * Service for managing resources.
 */
export class ResourceService {
  readonly deps: ServiceDependencies;
  private readonly audit: AuditService;
  private readonly credentials: ResourceCredentialService;
  private readonly totp: TotpService;
  private readonly secrets: SecretService;

  constructor(deps: ServiceDependencies) {
    if (!deps.audit) throw new TypeError('ResourceService requires an audit dependency.');
    this.deps = deps;
    this.audit = deps.audit;
    this.credentials = new ResourceCredentialService(deps);
    this.totp = new TotpService(deps);
    this.secrets = new SecretService(deps);
  }

  private async runTransaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.deps.repositories.transaction(callback);
  }

  /**
   * Get a resource by ID.
   */
  async getResource(id: string): Promise<Resource | null> {
    return this.deps.repositories.resources.findById(id);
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
   * Evaluate one exact capability against the authenticated principal and target.
   *
   * Legacy adapters use this narrow bridge while their full #128/#129 cutovers remain deferred.
   * It keeps role interpretation in the domain evaluator instead of recreating broad Guardian
   * booleans at each transport boundary.
   */
  async evaluateCapability(
    principal: Principal,
    capability: Capability,
    context: CapabilityContext
  ): Promise<EvaluationResult> {
    return hasCapability(this.deps.repositories, principal, capability, context);
  }

  /**
   * Create a new resource.
   *
   * @param name - Name of the resource
   * @param ownerDiscordId - Discord user ID of the owner
   * @returns The created resource
   */
  async createResource(
    name: string,
    principal: Principal,
    tx?: Prisma.TransactionClient
  ): Promise<{
    resource: Resource;
    guardian: Guardian;
    plaintextApiKey: string;
    credential: Credential;
  }> {
    if (!tx) {
      return this.runTransaction((transaction) =>
        this.createResource(name, principal, transaction)
      );
    }
    const { repositories } = this.deps;
    const ownerDiscordId = principal.subjectId;

    const plaintextApiKey = 'pur_' + crypto.randomBytes(32).toString('base64url');
    const digestRecord = computeKeyedDigestRecord(plaintextApiKey, 'RESOURCE_API_KEY');

    // Create the resource
    const resource = await repositories.resources.create(
      {
        id: crypto.randomUUID(),
        name,
        mode: 'ONE_OF_N',
      },
      tx
    );

    // Add the creator as owner
    const guardian = await repositories.guardians.add(
      {
        id: crypto.randomUUID(),
        resourceId: resource.id,
        discordUserId: ownerDiscordId,
        role: 'OWNER',
      },
      tx
    );

    const credential = await repositories.credentials.create(
      {
        type: 'RESOURCE_API_KEY',
        subjectId: resource.id,
        name: 'Initial resource API key',
        digest: digestRecord.digest,
        digestKeyId: digestRecord.keyId,
        prefix: plaintextApiKey.substring(0, 12),
        scopes: ['resource.view', 'request.create'],
        audience: 'api',
        targetType: 'RESOURCE',
        targetId: resource.id,
        expiresAt: null,
        revokedAt: null,
        revokedReason: null,
      },
      tx
    );

    await this.audit.log(
      {
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'RESOURCE_CREATE',
        surface: 'DOMAIN',
        operation: 'resource.create',
        outcomeCode: 'SUCCESS',
        capability: 'resource.create',
        decisionCode: 'ALLOW',
        reasonCode: 'AUTHENTICATED_SUBJECT',
        authoritySources: ['AUTHENTICATED_SUBJECT'],
        targetType: 'RESOURCE',
        targetId: resource.id,
        actorType: principal.type,
        principalId: principal.id,
        actorId: ownerDiscordId,
        authKind: principal.authKind,
        resourceId: resource.id,
        payload: {},
      },
      tx
    );

    logger.info('Created resource', {
      resourceId: resource.id,
      name: resource.name,
      ownerId: ownerDiscordId,
    });

    return { resource, guardian, plaintextApiKey, credential };
  }

  /**
   * Add a guardian to a resource.
   *
   * @param resourceId - ID of the resource
   * @param discordUserId - Discord user ID to add as guardian
   * @returns The created guardian
   */
  async addGuardian(
    resourceId: string,
    discordUserId: string,
    actorId: string
  ): Promise<{ success: boolean; guardian?: Guardian; error?: string }> {
    const { repositories } = this.deps;

    // Verify resource exists
    const resource = await repositories.resources.findById(resourceId);
    if (!resource) {
      return {
        success: false,
        error: `Resource not found: ${resourceId}`,
      };
    }

    // Verify Actor has guardian.manage capability
    const actorPrincipal = createDiscordPrincipal(actorId);
    const decision = await hasCapability(repositories, actorPrincipal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      return { success: false, error: 'Only the resource owner can add guardians.' };
    }

    // Check if user is already a guardian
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

    // Verify Actor has guardian.manage capability
    const actorPrincipal = createDiscordPrincipal(actorId);
    const decision = await hasCapability(repositories, actorPrincipal, 'guardian.manage', {
      resourceId,
    });
    if (!decision.allowed) {
      return { success: false, error: 'Only the resource owner can remove guardians.' };
    }

    // Verify Target is a Guardian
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
    const decision = await this.evaluateCapability(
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
   * Remove a guardian from a resource (alias for removeGuardian).
   */
  async remove(
    resourceId: string,
    actorId: string,
    targetUserId: string
  ): Promise<{ success: boolean; error?: string }> {
    return this.removeGuardian(resourceId, actorId, targetUserId);
  }

  /**
   * List confirmed guardians for a resource (alias for listGuardians).
   */
  async list(
    resourceId: string,
    actorId: string
  ): Promise<{ success: boolean; guardians?: Guardian[]; error?: string }> {
    return this.listGuardians(resourceId, actorId);
  }

  /**
   * Get guardians for a resource.
   */
  async getGuardians(resourceId: string): Promise<Guardian[]> {
    return getEffectiveGuardians(this.deps.repositories, resourceId);
  }

  async verifyApiKey(
    apiKey: string,
    clientIp?: string
  ): Promise<{ resource: Resource; principal: Principal } | null> {
    return this.credentials.verifyApiKey(apiKey, clientIp);
  }

  async mintApiKey(
    resourceId: string,
    principal: Principal,
    name: string,
    expiresInMs?: number
  ): Promise<{ plaintext: string; credential: Credential }> {
    return this.credentials.mintApiKey(resourceId, principal, name, expiresInMs);
  }

  async mintServiceCredential(
    resourceId: string,
    principal: Principal,
    serviceName: string,
    name: string,
    scopes: Capability[],
    expiresInMs?: number
  ): Promise<{ plaintext: string; credential: Credential }> {
    return this.credentials.mintServiceCredential(
      resourceId,
      principal,
      serviceName,
      name,
      scopes,
      expiresInMs
    );
  }

  async rotateApiKey(
    resourceId: string,
    credentialId: string,
    principal: Principal
  ): Promise<{ plaintext: string; credential: Credential }> {
    return this.credentials.rotateApiKey(resourceId, credentialId, principal);
  }

  async revokeApiKey(
    resourceId: string,
    credentialId: string,
    principal: Principal
  ): Promise<void> {
    return this.credentials.revokeApiKey(resourceId, credentialId, principal);
  }

  async listApiKeys(resourceId: string, principal: Principal): Promise<Credential[]> {
    return this.credentials.listApiKeys(resourceId, principal);
  }

  async linkTOTPAccount(
    resourceId: string,
    totpAccountId: string,
    principal: Principal,
    consentId: string
  ): Promise<void> {
    return this.totp.linkTOTPAccount(resourceId, totpAccountId, principal, consentId);
  }

  async unlinkTOTPAccount(resourceId: string, principal: Principal): Promise<void> {
    return this.totp.unlinkTOTPAccount(resourceId, principal);
  }

  async hasLinkedTOTP(resourceId: string): Promise<boolean> {
    return this.totp.hasLinkedTOTP(resourceId);
  }

  async createTOTPLinkConsent(
    accountId: string,
    resourceId: string,
    principal: Principal,
    initiatingResourceOwnerId: string,
    delegationPolicyInput: Record<string, unknown>
  ): Promise<TOTPLinkConsent> {
    return this.totp.createTOTPLinkConsent(
      accountId,
      resourceId,
      principal,
      initiatingResourceOwnerId,
      delegationPolicyInput
    );
  }

  async createTOTPAccount(
    input: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>,
    principal: Principal
  ): Promise<TOTPAccount> {
    return this.totp.createTOTPAccount(input, principal);
  }

  async updateTOTPAccount(account: TOTPAccount, principal: Principal): Promise<TOTPAccount> {
    return this.totp.updateTOTPAccount(account, principal);
  }

  async updateTOTPBackupKey(
    accountName: string,
    backupKey: string,
    principal: Principal
  ): Promise<TOTPAccountMetadata> {
    return this.totp.updateTOTPBackupKey(accountName, backupKey, principal);
  }

  async createTOTPDelegationConsent(
    input: {
      resourceId: string;
      requesterId: string;
      operation: string;
      authFamily: string;
      audience: string;
    },
    principal: Principal
  ): Promise<TOTPDelegationConsent> {
    return this.totp.createTOTPDelegationConsent(input, principal);
  }

  async revealTOTPCode(
    resourceId: string,
    principal: Principal,
    grantId?: string,
    consentId?: string
  ): Promise<string> {
    return this.totp.revealTOTPCode(resourceId, principal, grantId, consentId);
  }

  async revealPersonalTOTPCode(totpAccountId: string, principal: Principal): Promise<string> {
    return this.totp.revealPersonalTOTPCode(totpAccountId, principal);
  }

  async revealTOTPRecoveryKey(totpAccountId: string, principal: Principal): Promise<string> {
    return this.totp.revealTOTPRecoveryKey(totpAccountId, principal);
  }

  async createField(
    resourceId: string,
    name: string,
    value: string,
    principal: Principal
  ): Promise<ResourceField> {
    return this.secrets.createField(resourceId, name, value, principal);
  }

  async listFieldsMetadata(resourceId: string): Promise<ResourceFieldMetadata[]> {
    return this.secrets.listFieldsMetadata(resourceId);
  }

  async revealField(
    resourceId: string,
    name: string,
    principal: Principal,
    grantId?: string
  ): Promise<ResourceField | null> {
    return this.secrets.revealField(resourceId, name, principal, grantId);
  }

  async getFieldMetadata(resourceId: string, name: string): Promise<ResourceFieldMetadata | null> {
    return this.secrets.getFieldMetadata(resourceId, name);
  }

  async deleteField(resourceId: string, name: string, principal: Principal): Promise<void> {
    return this.secrets.deleteField(resourceId, name, principal);
  }

  async setSecrets(
    resourceId: string,
    secrets: Record<string, string>,
    actorPrincipal: Principal
  ): Promise<void> {
    return this.secrets.setSecrets(resourceId, secrets, actorPrincipal);
  }
}
