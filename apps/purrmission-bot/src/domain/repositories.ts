/**
 * Repository interfaces and in-memory implementations.
 *
 * This module defines the data access layer for the Purrmission system.
 * Currently uses in-memory storage for MVP; designed for easy replacement
 * with a real database implementation.
 *
 * TODO: Replace in-memory implementations with Postgres/Prisma for production.
 */
import {
  type ApprovalGrant as PrismaApprovalGrant,
  type ApprovalRequest as PrismaApprovalRequest,
  type PrismaClient,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'crypto';

import { decryptValue, encryptValue } from '../infra/crypto.js';
import { logger } from '../logging/logger.js';
import { DuplicateError } from './errors.js';
import { containsAuditSubject, type AuditScope } from './audit.js';
import type {
  AddGuardianInput,
  ApprovalMode,
  ApprovalRequest,
  ApprovalRequestMetadataProjection,
  ApprovalStatus,
  ApprovalGrant,
  ApprovalGrantMetadataProjection,
  CreateApprovalGrantInput,
  AuditLog,
  AuditCheckpoint,
  AuthSession,
  AuthSessionStatus,
  CreateApprovalRequestInput,
  CreateAuditLogInput,
  CreateEnvironmentInput,
  CreateProjectInput,
  CreateProjectMemberInput,
  CreateResourceFieldInput,
  CreateResourceInput,
  Environment,
  Guardian,
  GuardianRole,
  Project,
  ProjectMember,
  ProjectMemberRole,
  Resource,
  ResourceMetadata,
  ResourceField,
  TOTPAccount,
  Credential,
  CredentialType,
  CreateCredentialInput,
  OutboxEvent,
  CreateOutboxEventInput,
  TOTPAccountMetadata,
  ResourceFieldMetadata,
  TOTPLinkConsent,
  TOTPDelegationConsent,
  TOTPDelegationPolicy,
  TOTPLinkEnvelope,
  CallbackDestination,
  CreateCallbackDestinationInput,
  CallbackDestinationStatus,
  CallbackDestinationMetadataProjection,
} from './models.js';

export interface ResourceRepository {
  create(resource: CreateResourceInput, tx?: Prisma.TransactionClient): Promise<Resource>;

  findById(id: string, tx?: Prisma.TransactionClient): Promise<Resource | null>;

  update(
    id: string,
    data: {
      totpAccountId?: string | null;
      totpDelegationEnvelope?: TOTPLinkEnvelope | null;
      version?: string;
      totpLinkVersion?: string;
    },
    tx?: Prisma.TransactionClient
  ): Promise<Resource>;

  findMetadataById(id: string, tx?: Prisma.TransactionClient): Promise<ResourceMetadata | null>;
  findMetadataManyByIds(ids: string[]): Promise<ResourceMetadata[]>;
}

/**
 * Repository for managing Guardian entities.
 */
export interface GuardianRepository {
  /**
   * Add a new guardian to a resource.
   */
  add(guardian: AddGuardianInput, tx?: Prisma.TransactionClient): Promise<Guardian>;

  /**
   * Find all guardians for a specific resource.
   */
  findByResourceId(resourceId: string): Promise<Guardian[]>;

  /**
   * List all guardians for a specific resource (alias for findByResourceId).
   */
  list(resourceId: string): Promise<Guardian[]>;

  /**
   * Find a specific guardian by resource and Discord user ID.
   */
  findByResourceAndUser(resourceId: string, discordUserId: string): Promise<Guardian | null>;

  /**
   * Find all guardianships for a specific user.
   */
  findByUserId(discordUserId: string): Promise<Guardian[]>;

  /**
   * Remove a guardian from a resource.
   */
  remove(resourceId: string, discordUserId: string, tx?: Prisma.TransactionClient): Promise<void>;
}

/**
 * Repository for managing ApprovalRequest entities.
 */
export interface ApprovalRequestRepository {
  /**
   * Create a new approval request.
   */
  create(
    request: CreateApprovalRequestInput,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest>;

  /**
   * Conditionally transition a pending request to APPROVED or DENIED in-transaction.
   * Returns true if exactly 1 row was updated, false if the request was already decided/expired/cancelled.
   */
  transitionDecision(
    id: string,
    status: 'APPROVED' | 'DENIED',
    resolvedBy: string,
    resolvedByType?: string,
    tx?: Prisma.TransactionClient
  ): Promise<boolean>;

  /**
   * Conditionally cancel a pending request by the requester.
   * Returns true if exactly 1 row was updated, false if not pending, expired, or not owned.
   */
  cancel(id: string, requesterId: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  /**
   * Conditionally expire a single pending request.
   */
  expire(id: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  /**
   * Update the status of an approval request (compatibility/fallback).
   */
  updateStatus(
    id: string,
    status: ApprovalStatus,
    resolvedBy?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;

  /** Store the Discord delivery reference after an outbox notification succeeds. */
  updateDeliveryReference(
    id: string,
    discordMessageId: string,
    discordChannelId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;

  /**
   * Find an approval request by its ID.
   */
  findById(id: string, tx?: Prisma.TransactionClient): Promise<ApprovalRequest | null>;

  /**
   * Find an approval request by actor subject ID and idempotency key.
   */
  findByIdempotencyKey(
    requesterId: string,
    idempotencyKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null>;

  /**
   * Find all pending requests for a resource.
   */
  findPendingByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest[]>;

  /**
   * Find all requests for a resource.
   */
  findByResourceId(resourceId: string, tx?: Prisma.TransactionClient): Promise<ApprovalRequest[]>;

  /** Subject-bound request discovery; never substitutes a global request scan. */
  findByRequesterId(requesterId: string, tx?: Prisma.TransactionClient): Promise<ApprovalRequest[]>;
  findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection | null>;
  findMetadataByRequesterId(
    requesterId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection[]>;
  findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection[]>;

  /**
   * Find an active approval request by resource, requester, action and targetKey.
   */
  findActiveByRequester(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null>;

  /**
   * Find a pending request by resource, requester, action, and targetKey.
   */
  findPending(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null>;

  /**
   * Find a pending request by exact signature (authFamily, audience, canonicalKeyDigest or targetKey).
   */
  findPendingSignature(
    resourceId: string,
    requesterId: string,
    action: string,
    authFamily: string,
    audience: string,
    canonicalKeyDigest: string | null,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null>;

  /**
   * Mark all pending requests that have passed their expiresAt time as EXPIRED.
   * @returns The number of requests updated.
   */
  expireRequests(tx?: Prisma.TransactionClient): Promise<number>;
}

export interface ApprovalGrantRepository {
  create(input: CreateApprovalGrantInput, tx?: Prisma.TransactionClient): Promise<ApprovalGrant>;

  findById(id: string, tx?: Prisma.TransactionClient): Promise<ApprovalGrant | null>;

  findByRequestId(requestId: string, tx?: Prisma.TransactionClient): Promise<ApprovalGrant | null>;
  findMetadataByRequestId(
    requestId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrantMetadataProjection | null>;

  findActiveUnconsumed(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    canonicalKeyDigest?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant | null>;

  consume(id: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  revoke(id: string, reason?: string, tx?: Prisma.TransactionClient): Promise<boolean>;
}

/**
 * Repository for managing TOTPAccount entities.
 */
export interface TOTPRepository {
  create(
    account: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccount>;
  update(account: TOTPAccount, tx?: Prisma.TransactionClient): Promise<TOTPAccount>;
  updateBackupKey(
    id: string,
    backupKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccountMetadata>;
  deleteById(id: string, tx?: Prisma.TransactionClient): Promise<void>;
  findById(id: string): Promise<TOTPAccount | null>;
  findMetadataById(id: string, tx?: Prisma.TransactionClient): Promise<TOTPAccountMetadata | null>;
  findMetadataByOwnerAndName(
    ownerDiscordUserId: string,
    accountName: string
  ): Promise<TOTPAccountMetadata | null>;
  findMetadataByOwnerDiscordUserId(ownerDiscordUserId: string): Promise<TOTPAccountMetadata[]>;

  createLinkConsent(
    input: Omit<TOTPLinkConsent, 'id' | 'createdAt' | 'usedAt'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPLinkConsent>;
  findLinkConsentById(id: string, tx?: Prisma.TransactionClient): Promise<TOTPLinkConsent | null>;
  useLinkConsent(id: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  createDelegationConsent(
    input: Omit<TOTPDelegationConsent, 'id' | 'createdAt' | 'usedAt'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPDelegationConsent>;
  findDelegationConsentById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPDelegationConsent | null>;
  consumeDelegationConsent(
    expected: Pick<
      TOTPDelegationConsent,
      | 'id'
      | 'resourceId'
      | 'totpAccountId'
      | 'operation'
      | 'requesterId'
      | 'ownerDiscordUserId'
      | 'authFamily'
      | 'audience'
      | 'accountVersion'
      | 'linkVersion'
    > & { grantExpiresAt: Date },
    tx?: Prisma.TransactionClient
  ): Promise<boolean>;
}

/**
 * Repository for managing ResourceField entities.
 * Values are encrypted at rest using AES-256-GCM.
 */
export interface ResourceFieldRepository {
  /**
   * Create a new field for a resource.
   * The value will be encrypted before storage.
   */
  create(input: CreateResourceFieldInput, tx?: Prisma.TransactionClient): Promise<ResourceField>;

  /**
   * Find a field by its ID.
   */
  findById(id: string): Promise<ResourceField | null>;

  /**
   * Find all fields for a resource.
   */
  findByResourceId(resourceId: string): Promise<ResourceField[]>;

  /**
   * Find a field by resource ID and name.
   */
  findByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField | null>;

  /**
   * Update a field's value.
   * The value will be encrypted before storage.
   */
  update(id: string, value: string, tx?: Prisma.TransactionClient): Promise<ResourceField>;

  /**
   * Delete a field by ID.
   */
  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;

  findMetadataByResourceId(resourceId: string): Promise<ResourceFieldMetadata[]>;
  findMetadataByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceFieldMetadata | null>;
}

/**
 * Prisma implementation of ResourceRepository.
 * Persists resources to the database for production use.
 */
export class PrismaResourceRepository implements ResourceRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(input: CreateResourceInput, tx?: Prisma.TransactionClient): Promise<Resource> {
    const client = tx || this.prisma;
    const created = await client.resource.create({
      data: {
        id: input.id ?? undefined,
        name: input.name,
        mode: input.mode,
        totpAccountId: input.totpAccountId ?? null,
        version: input.version || randomUUID(),
        totpLinkVersion: input.totpLinkVersion || randomUUID(),
      },
    });
    return this.mapPrismaToDomain(created);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Resource | null> {
    const row = await (tx ?? this.prisma).resource.findUnique({
      where: { id },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async update(
    id: string,
    data: {
      totpAccountId?: string | null;
      totpDelegationEnvelope?: TOTPLinkEnvelope | null;
      version?: string;
      totpLinkVersion?: string;
    },
    tx?: Prisma.TransactionClient
  ): Promise<Resource> {
    const client = tx || this.prisma;
    const linkChanges = 'totpAccountId' in data || 'totpDelegationEnvelope' in data;
    const updated = await client.resource.update({
      where: { id },
      data: {
        totpAccountId: data.totpAccountId,
        totpDelegationEnvelope:
          data.totpDelegationEnvelope === null
            ? Prisma.DbNull
            : (data.totpDelegationEnvelope as unknown as Prisma.InputJsonValue | undefined),
        version: data.version || randomUUID(),
        totpLinkVersion: data.totpLinkVersion ?? (linkChanges ? randomUUID() : undefined),
      },
    });
    return this.mapPrismaToDomain(updated);
  }

  async findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceMetadata | null> {
    return (tx ?? this.prisma).resource.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        mode: true,
        totpAccountId: true,
        version: true,
        totpLinkVersion: true,
        createdAt: true,
      },
    });
  }

  async findMetadataManyByIds(ids: string[]): Promise<ResourceMetadata[]> {
    return this.prisma.resource.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        mode: true,
        totpAccountId: true,
        version: true,
        totpLinkVersion: true,
        createdAt: true,
      },
    });
  }

  private mapPrismaToDomain(row: {
    id: string;
    name: string;
    mode: string;
    totpAccountId: string | null;
    totpDelegationEnvelope: Prisma.JsonValue;
    version: string;
    totpLinkVersion: string;
    createdAt: Date;
  }): Resource {
    // Validate mode is a valid ApprovalMode
    if (!(['ONE_OF_N'] as string[]).includes(row.mode)) {
      throw new Error(`Invalid resource mode in database: ${row.mode}`);
    }

    return {
      id: row.id,
      name: row.name,
      mode: row.mode as ApprovalMode,
      totpAccountId: row.totpAccountId ?? undefined,
      totpDelegationEnvelope: row.totpDelegationEnvelope
        ? (row.totpDelegationEnvelope as unknown as TOTPLinkEnvelope)
        : undefined,
      version: row.version,
      totpLinkVersion: row.totpLinkVersion,
      createdAt: row.createdAt,
    };
  }
}

export class PrismaTOTPRepository implements TOTPRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * Encrypt secret and optional backupKey for storage.
   * @param secret - The TOTP secret to encrypt
   * @param backupKey - Optional backup key to encrypt
   * @param context - Context for logging (e.g., 'creation', 'update')
   * @param accountId - Optional account ID for update context
   */
  private encryptAccountData(
    secret: string,
    backupKey: string | undefined,
    context: string,
    accountId?: string
  ): { encryptedSecret: string; encryptedBackupKey: string | null } {
    try {
      const encryptedSecret = encryptValue(secret);
      const encryptedBackupKey = backupKey ? encryptValue(backupKey) : null;
      return { encryptedSecret, encryptedBackupKey };
    } catch (error) {
      logger.error(`Failed to encrypt TOTP data during ${context}`, {
        ...(accountId && { accountId }),
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to encrypt TOTP data. Check encryption key configuration.');
    }
  }

  /**
   * Decrypt a field value with context-aware error handling.
   * @param encryptedValue - The encrypted value to decrypt
   * @param fieldName - Name of the field for error messages
   * @param accountId - Account ID for logging
   * @param accountName - Account name for logging
   */
  private decryptField(
    encryptedValue: string,
    fieldName: string,
    accountId: string,
    accountName: string
  ): string {
    try {
      return decryptValue(encryptedValue);
    } catch (error) {
      logger.error(`Failed to decrypt TOTP ${fieldName}`, {
        accountId,
        accountName,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(`Failed to decrypt TOTP ${fieldName}. Check encryption key configuration.`);
    }
  }

  async create(
    account: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccount> {
    const client = tx || this.prisma;
    const { encryptedSecret, encryptedBackupKey } = this.encryptAccountData(
      account.secret,
      account.backupKey,
      'creation'
    );

    const created = await client.tOTPAccount.create({
      data: {
        ownerDiscordUserId: account.ownerDiscordUserId,
        accountName: account.accountName,
        secret: encryptedSecret,
        issuer: account.issuer ?? null,
        backupKey: encryptedBackupKey,
        version: randomUUID(),
      },
    });

    return this.mapPrismaToDomain(created);
  }

  async update(account: TOTPAccount, tx?: Prisma.TransactionClient): Promise<TOTPAccount> {
    const client = tx || this.prisma;
    const { encryptedSecret, encryptedBackupKey } = this.encryptAccountData(
      account.secret,
      account.backupKey,
      'update',
      account.id
    );

    const updated = await client.tOTPAccount.update({
      where: { id: account.id },
      data: {
        ownerDiscordUserId: account.ownerDiscordUserId,
        accountName: account.accountName,
        secret: encryptedSecret,
        issuer: account.issuer ?? null,
        backupKey: encryptedBackupKey,
        version: randomUUID(),
      },
    });

    // Rotate version on parent/linked Resource if exists
    const linkedResource = await client.resource.findUnique({
      where: { totpAccountId: account.id },
    });
    if (linkedResource) {
      await client.resource.update({
        where: { id: linkedResource.id },
        data: { version: randomUUID() },
      });
    }

    return this.mapPrismaToDomain(updated);
  }

  async updateBackupKey(
    id: string,
    backupKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccountMetadata> {
    const client = tx || this.prisma;
    const updated = await client.tOTPAccount.update({
      where: { id },
      data: { backupKey: encryptValue(backupKey), version: randomUUID() },
      select: {
        id: true,
        ownerDiscordUserId: true,
        accountName: true,
        issuer: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return updated;
  }

  async deleteById(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    // Find linked resource first
    const linkedResource = await client.resource.findUnique({
      where: { totpAccountId: id },
    });

    try {
      await client.tOTPAccount.delete({
        where: { id },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2025') {
        return;
      }
      throw e;
    }

    if (linkedResource) {
      await client.resource.update({
        where: { id: linkedResource.id },
        data: { version: randomUUID() },
      });
    }
  }

  async findById(id: string): Promise<TOTPAccount | null> {
    const row = await this.prisma.tOTPAccount.findUnique({
      where: { id },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccountMetadata | null> {
    return (tx ?? this.prisma).tOTPAccount.findUnique({
      where: { id },
      select: {
        id: true,
        ownerDiscordUserId: true,
        accountName: true,
        issuer: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async findMetadataByOwnerDiscordUserId(
    ownerDiscordUserId: string
  ): Promise<TOTPAccountMetadata[]> {
    const rows = await this.prisma.tOTPAccount.findMany({
      where: { ownerDiscordUserId },
      select: {
        id: true,
        ownerDiscordUserId: true,
        accountName: true,
        issuer: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { accountName: 'asc' },
    });
    return rows;
  }

  async findMetadataByOwnerAndName(
    ownerDiscordUserId: string,
    accountName: string
  ): Promise<TOTPAccountMetadata | null> {
    return this.prisma.tOTPAccount.findUnique({
      where: { ownerDiscordUserId_accountName: { ownerDiscordUserId, accountName } },
      select: {
        id: true,
        ownerDiscordUserId: true,
        accountName: true,
        issuer: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async createLinkConsent(
    input: Omit<TOTPLinkConsent, 'id' | 'createdAt' | 'usedAt'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPLinkConsent> {
    const client = tx || this.prisma;
    const created = await client.tOTPLinkConsent.create({
      data: {
        accountId: input.accountId,
        resourceId: input.resourceId,
        ownerDiscordUserId: input.ownerDiscordUserId,
        initiatingResourceOwnerId: input.initiatingResourceOwnerId,
        accountVersion: input.accountVersion,
        linkPolicyVersion: input.linkPolicyVersion,
        delegationPolicy: input.delegationPolicy as unknown as Prisma.InputJsonValue,
        expiresAt: input.expiresAt,
      },
    });
    return {
      id: created.id,
      accountId: created.accountId,
      resourceId: created.resourceId,
      ownerDiscordUserId: created.ownerDiscordUserId,
      initiatingResourceOwnerId: created.initiatingResourceOwnerId,
      accountVersion: created.accountVersion,
      linkPolicyVersion: created.linkPolicyVersion,
      delegationPolicy: created.delegationPolicy as unknown as TOTPDelegationPolicy,
      expiresAt: created.expiresAt,
      usedAt: created.usedAt,
      createdAt: created.createdAt,
    };
  }

  async findLinkConsentById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPLinkConsent | null> {
    const found = await (tx ?? this.prisma).tOTPLinkConsent.findUnique({
      where: { id },
    });
    if (!found) return null;
    return {
      id: found.id,
      accountId: found.accountId,
      resourceId: found.resourceId,
      ownerDiscordUserId: found.ownerDiscordUserId,
      initiatingResourceOwnerId: found.initiatingResourceOwnerId,
      accountVersion: found.accountVersion,
      linkPolicyVersion: found.linkPolicyVersion,
      delegationPolicy: found.delegationPolicy as unknown as TOTPDelegationPolicy,
      expiresAt: found.expiresAt,
      usedAt: found.usedAt,
      createdAt: found.createdAt,
    };
  }

  async useLinkConsent(id: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx || this.prisma;
    const result = await client.tOTPLinkConsent.updateMany({
      where: { id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  }

  async createDelegationConsent(
    input: Omit<TOTPDelegationConsent, 'id' | 'createdAt' | 'usedAt'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPDelegationConsent> {
    const client = tx || this.prisma;
    const created = await client.tOTPDelegationConsent.create({
      data: {
        resourceId: input.resourceId,
        totpAccountId: input.totpAccountId,
        operation: input.operation,
        requesterId: input.requesterId,
        ownerDiscordUserId: input.ownerDiscordUserId,
        authFamily: input.authFamily,
        audience: input.audience,
        accountVersion: input.accountVersion,
        linkVersion: input.linkVersion,
        maxGrantExpiresAt: input.maxGrantExpiresAt,
        expiresAt: input.expiresAt,
      },
    });
    return {
      id: created.id,
      resourceId: created.resourceId,
      totpAccountId: created.totpAccountId,
      operation: created.operation,
      requesterId: created.requesterId,
      ownerDiscordUserId: created.ownerDiscordUserId,
      authFamily: created.authFamily,
      audience: created.audience,
      accountVersion: created.accountVersion,
      linkVersion: created.linkVersion,
      maxGrantExpiresAt: created.maxGrantExpiresAt,
      expiresAt: created.expiresAt,
      usedAt: created.usedAt,
      createdAt: created.createdAt,
    };
  }

  async findDelegationConsentById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPDelegationConsent | null> {
    const client = tx || this.prisma;
    const found = await client.tOTPDelegationConsent.findUnique({
      where: { id },
    });
    if (!found) return null;
    return {
      id: found.id,
      resourceId: found.resourceId,
      totpAccountId: found.totpAccountId,
      operation: found.operation,
      requesterId: found.requesterId,
      ownerDiscordUserId: found.ownerDiscordUserId,
      authFamily: found.authFamily,
      audience: found.audience,
      accountVersion: found.accountVersion,
      linkVersion: found.linkVersion,
      maxGrantExpiresAt: found.maxGrantExpiresAt,
      expiresAt: found.expiresAt,
      usedAt: found.usedAt,
      createdAt: found.createdAt,
    };
  }

  async consumeDelegationConsent(
    expected: Parameters<TOTPRepository['consumeDelegationConsent']>[0],
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const client = tx || this.prisma;
    const result = await client.tOTPDelegationConsent.updateMany({
      where: {
        id: expected.id,
        resourceId: expected.resourceId,
        totpAccountId: expected.totpAccountId,
        operation: expected.operation,
        requesterId: expected.requesterId,
        ownerDiscordUserId: expected.ownerDiscordUserId,
        authFamily: expected.authFamily,
        audience: expected.audience,
        accountVersion: expected.accountVersion,
        linkVersion: expected.linkVersion,
        usedAt: null,
        expiresAt: { gt: new Date() },
        maxGrantExpiresAt: { gte: expected.grantExpiresAt },
      },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  }

  private mapDelegationConsent(row: {
    id: string;
    resourceId: string;
    totpAccountId: string;
    operation: string;
    requesterId: string;
    ownerDiscordUserId: string;
    authFamily: string;
    audience: string;
    accountVersion: string;
    linkVersion: string;
    maxGrantExpiresAt: Date;
    expiresAt: Date;
    usedAt: Date | null;
    createdAt: Date;
  }): TOTPDelegationConsent {
    return { ...row };
  }

  private mapPrismaToDomain(row: {
    id: string;
    ownerDiscordUserId: string;
    accountName: string;
    secret: string;
    issuer: string | null;
    backupKey?: string | null;
    version: string;
    createdAt: Date;
    updatedAt: Date;
  }): TOTPAccount {
    const decryptedSecret = this.decryptField(row.secret, 'secret', row.id, row.accountName);
    const decryptedBackupKey = row.backupKey
      ? this.decryptField(row.backupKey, 'backup key', row.id, row.accountName)
      : undefined;

    return {
      id: row.id,
      ownerDiscordUserId: row.ownerDiscordUserId,
      accountName: row.accountName,
      secret: decryptedSecret,
      issuer: row.issuer ?? undefined,
      backupKey: decryptedBackupKey,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

/**
 * Prisma implementation of ResourceFieldRepository.
 * Encrypts values at rest using AES-256-GCM.
 */
export class PrismaResourceFieldRepository implements ResourceFieldRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(
    input: CreateResourceFieldInput,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField> {
    const client = tx || this.prisma;
    const encryptedValue = encryptValue(input.value);
    const created = await client.resourceField.create({
      data: {
        resourceId: input.resourceId,
        name: input.name,
        value: encryptedValue,
        version: randomUUID(),
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: input.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(created);
  }

  async findById(id: string): Promise<ResourceField | null> {
    const row = await this.prisma.resourceField.findUnique({
      where: { id },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByResourceId(resourceId: string): Promise<ResourceField[]> {
    const rows = await this.prisma.resourceField.findMany({
      where: { resourceId },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async findByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField | null> {
    const client = tx || this.prisma;
    const row = await client.resourceField.findUnique({
      where: {
        resourceId_name: {
          resourceId,
          name,
        },
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async update(id: string, value: string, tx?: Prisma.TransactionClient): Promise<ResourceField> {
    const client = tx || this.prisma;
    const encryptedValue = encryptValue(value);
    const updated = await client.resourceField.update({
      where: { id },
      data: { value: encryptedValue, version: randomUUID() },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: updated.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(updated);
  }

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    // Find record first
    const field = await client.resourceField.findUnique({
      where: { id },
    });
    if (!field) return;

    try {
      await client.resourceField.delete({
        where: { id },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2025') {
        return; // Already deleted
      }
      throw e;
    }

    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: field.resourceId },
      data: { version: randomUUID() },
    });
  }

  async findMetadataByResourceId(resourceId: string): Promise<ResourceFieldMetadata[]> {
    const rows = await this.prisma.resourceField.findMany({
      where: { resourceId },
      select: {
        id: true,
        resourceId: true,
        name: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { name: 'asc' },
    });
    return rows;
  }

  async findMetadataByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceFieldMetadata | null> {
    const client = tx || this.prisma;
    const row = await client.resourceField.findUnique({
      where: {
        resourceId_name: {
          resourceId,
          name,
        },
      },
      select: {
        id: true,
        resourceId: true,
        name: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return row;
  }

  private mapPrismaToDomain(row: {
    id: string;
    resourceId: string;
    name: string;
    value: string;
    version: string;
    createdAt: Date;
    updatedAt: Date;
  }): ResourceField {
    let decryptedValue: string;
    try {
      decryptedValue = decryptValue(row.value);
    } catch (error) {
      // Re-throw with context about which field failed to decrypt
      throw new Error(
        `Failed to decrypt field '${row.name}' (id: ${row.id}) on resource '${row.resourceId}': ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return {
      id: row.id,
      resourceId: row.resourceId,
      name: row.name,
      value: decryptedValue,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

/**
 * Container for all repositories.
 * Used for dependency injection throughout the application.
 */
export interface Repositories {
  /** Required unit-of-work capability for mutations paired with audit/outbox writes. */
  transaction: <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  resources: ResourceRepository;
  guardians: GuardianRepository;
  approvalRequests: ApprovalRequestRepository;
  totp: TOTPRepository;
  resourceFields: ResourceFieldRepository;
  audit: AuditRepository;
  auth: AuthRepository;
  projects: ProjectRepository;
  outbox: OutboxRepository;
  credentials: CredentialRepository;
  approvalGrants: ApprovalGrantRepository;
  callbackDestinations: CallbackDestinationRepository;
}

/**
 * Repository for logging audit events.
 */
export interface AuditRepository {
  create(input: CreateAuditLogInput, tx?: Prisma.TransactionClient): Promise<AuditLog>;
  replace(event: AuditLog, tx?: Prisma.TransactionClient): Promise<AuditLog>;
  findByScope(scope: AuditScope): Promise<AuditLog[]>;
  findThrough?(through: Date): Promise<AuditLog[]>;
  createCheckpoint?(checkpoint: AuditCheckpoint): Promise<AuditCheckpoint>;
  findLatestCheckpoint?(): Promise<AuditCheckpoint | null>;
  deleteRetainedBefore?(cutoff: Date): Promise<number>;
  countRetainedBefore?(cutoff: Date): Promise<number>;
  countSinceCheckpoint?(throughCreatedAt: Date | null, throughId: string | null): Promise<number>;
}

/**
 * Repository for transactional outbox.
 */
export interface OutboxRepository {
  create(input: CreateOutboxEventInput, tx?: Prisma.TransactionClient): Promise<OutboxEvent>;
  findById(id: string, tx?: Prisma.TransactionClient): Promise<OutboxEvent | null>;
  findByDeliveryId(deliveryId: string, tx?: Prisma.TransactionClient): Promise<OutboxEvent | null>;
  findPending(limit?: number): Promise<OutboxEvent[]>;
  claimEvents(
    workerId: string,
    limit: number,
    leaseDurationMs: number,
    tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent[]>;
  releaseClaim(
    id: string,
    nextRetryAt?: Date,
    lastErrorCode?: string,
    attempts?: number,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  markProcessed(id: string, attempts?: number, tx?: Prisma.TransactionClient): Promise<void>;
  markFailed(
    id: string,
    lastErrorCode: string,
    attempts?: number,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  updateStatus(
    id: string,
    status: 'PENDING' | 'DELIVERY_IN_PROGRESS' | 'DELIVERED_PENDING_AUDIT' | 'PROCESSED' | 'FAILED',
    attempts: number,
    lastErrorCode?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
}

/**
 * Prisma implementation of AuditRepository.
 */
export class PrismaAuditRepository implements AuditRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(input: CreateAuditLogInput, tx?: Prisma.TransactionClient): Promise<AuditLog> {
    const client = tx || this.prisma;
    const created = await client.auditLog.create({
      data: {
        id: input.id,
        schemaVersion: input.schemaVersion,
        eventFamily: input.eventFamily,
        eventType: input.eventType,
        surface: input.surface,
        operation: input.operation,
        outcomeCode: input.outcomeCode,
        capability: input.capability ?? null,
        decisionCode: input.decisionCode,
        reasonCode: input.reasonCode,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        authoritySources: input.authoritySources as Prisma.InputJsonValue,
        actorType: input.actorType,
        principalId: input.principalId,
        actorId: input.actorId ?? null,
        authKind: input.authKind ?? null,
        resolverType: input.resolverType ?? null,
        resolverId: input.resolverId ?? null,
        resourceId: input.resourceId ?? null,
        projectId: input.projectId ?? null,
        environmentId: input.environmentId ?? null,
        requestId: input.requestId ?? null,
        grantId: input.grantId ?? null,
        correlationId: input.correlationId ?? null,
        causationId: input.causationId ?? null,
        statusCode: input.statusCode ?? null,
        durationMs: input.durationMs ?? null,
        retentionClass: input.retentionClass,
        integrityKeyId: input.integrityKeyId,
        integrityHash: input.integrityHash,
        payload:
          input.payload === null || input.payload === undefined
            ? Prisma.JsonNull
            : (input.payload as Prisma.InputJsonValue),
        createdAt: input.createdAt,
      },
    });
    return this.mapPrismaToDomain(created);
  }

  async replace(event: AuditLog, tx?: Prisma.TransactionClient): Promise<AuditLog> {
    const client = tx ?? this.prisma;
    const updated = await client.auditLog.update({
      where: { id: event.id },
      data: {
        schemaVersion: event.schemaVersion,
        eventFamily: event.eventFamily,
        eventType: event.eventType,
        surface: event.surface,
        operation: event.operation,
        outcomeCode: event.outcomeCode,
        capability: event.capability,
        decisionCode: event.decisionCode,
        reasonCode: event.reasonCode,
        targetType: event.targetType,
        targetId: event.targetId,
        authoritySources: event.authoritySources as Prisma.InputJsonValue,
        actorType: event.actorType,
        principalId: event.principalId,
        actorId: event.actorId,
        authKind: event.authKind,
        resolverType: event.resolverType,
        resolverId: event.resolverId,
        resourceId: event.resourceId,
        projectId: event.projectId,
        environmentId: event.environmentId,
        requestId: event.requestId,
        grantId: event.grantId,
        correlationId: event.correlationId,
        causationId: event.causationId,
        statusCode: event.statusCode,
        durationMs: event.durationMs,
        retentionClass: event.retentionClass,
        integrityKeyId: event.integrityKeyId,
        integrityHash: event.integrityHash,
        payload:
          event.payload === null ? Prisma.JsonNull : (event.payload as Prisma.InputJsonValue),
        createdAt: event.createdAt,
      },
    });
    return this.mapPrismaToDomain(updated);
  }

  async findByScope(scope: AuditScope): Promise<AuditLog[]> {
    if (scope.type === 'SUBJECT') {
      const subjectId = scope.id;
      const jsonEscapedSubjectId = JSON.stringify(subjectId).slice(1, -1);
      const matchingIds = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "AuditLog"
        WHERE "actorId" = ${subjectId}
           OR "principalId" = ${subjectId}
           OR instr(COALESCE("actorId", ''), ${subjectId}) > 0
           OR instr(COALESCE("principalId", ''), ${subjectId}) > 0
           OR instr(COALESCE("targetId", ''), ${subjectId}) > 0
           OR instr(COALESCE("resolverId", ''), ${subjectId}) > 0
           OR instr(COALESCE("payload", ''), ${subjectId}) > 0
           OR instr(COALESCE("payload", ''), ${jsonEscapedSubjectId}) > 0
        ORDER BY "createdAt" DESC
      `;
      if (matchingIds.length === 0) {
        return [];
      }
      const idChunks: string[][] = [];
      for (let i = 0; i < matchingIds.length; i += 500) {
        idChunks.push(matchingIds.slice(i, i + 500).map(({ id }) => id));
      }
      const rows = (
        await Promise.all(
          idChunks.map((ids) =>
            this.prisma.auditLog.findMany({
              where: { id: { in: ids } },
              orderBy: { createdAt: 'desc' },
            })
          )
        )
      )
        .flat()
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return rows
        .map((row) => this.mapPrismaToDomain(row))
        .filter((event) =>
          containsAuditSubject(
            {
              targetId: event.targetId,
              principalId: event.principalId,
              actorId: event.actorId,
              resolverId: event.resolverId,
              payload: event.payload,
            },
            scope.id
          )
        );
    }
    if (scope.type === 'PROJECT') {
      const environments = await this.prisma.environment.findMany({
        where: { projectId: scope.id },
        select: { id: true, resourceId: true },
      });
      const environmentIds = environments.map(({ id }) => id);
      const resourceIds = environments.flatMap(({ resourceId }) =>
        resourceId === null ? [] : [resourceId]
      );
      const rows = await this.prisma.auditLog.findMany({
        where: {
          OR: [
            { projectId: scope.id },
            ...(environmentIds.length > 0 ? [{ environmentId: { in: environmentIds } }] : []),
            ...(resourceIds.length > 0 ? [{ resourceId: { in: resourceIds } }] : []),
          ],
        },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((row) => this.mapPrismaToDomain(row));
    }
    const where: Prisma.AuditLogWhereInput =
      scope.type === 'RESOURCE'
        ? { resourceId: scope.id }
        : scope.type === 'REQUEST'
          ? { requestId: scope.id }
          : {};
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async findThrough(through: Date): Promise<AuditLog[]> {
    const batchSize = 500;
    const results: AuditLog[] = [];
    let cursorId: string | undefined;

    while (true) {
      const rows = await this.prisma.auditLog.findMany({
        where: { createdAt: { lte: through } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        results.push(this.mapPrismaToDomain(row));
      }
      if (rows.length < batchSize) break;
      cursorId = rows[rows.length - 1].id;
    }

    return results;
  }

  async createCheckpoint(checkpoint: AuditCheckpoint): Promise<AuditCheckpoint> {
    return this.prisma.auditCheckpoint.create({ data: checkpoint });
  }

  async findLatestCheckpoint(): Promise<AuditCheckpoint | null> {
    return this.prisma.auditCheckpoint.findFirst({ orderBy: { createdAt: 'desc' } });
  }

  async deleteRetainedBefore(cutoff: Date): Promise<number> {
    const result = await this.prisma.auditLog.deleteMany({
      where: { createdAt: { lt: cutoff }, retentionClass: { in: ['OPERATIONAL', 'PRIVACY'] } },
    });
    return result.count;
  }

  async countRetainedBefore(cutoff: Date): Promise<number> {
    return this.prisma.auditLog.count({
      where: { createdAt: { lt: cutoff }, retentionClass: { in: ['OPERATIONAL', 'PRIVACY'] } },
    });
  }

  async countSinceCheckpoint(
    throughCreatedAt: Date | null,
    throughId: string | null
  ): Promise<number> {
    if (!throughCreatedAt) return this.prisma.auditLog.count();
    return this.prisma.auditLog.count({
      where: {
        OR: [
          { createdAt: { gt: throughCreatedAt } },
          ...(throughId ? [{ createdAt: throughCreatedAt, id: { gt: throughId } }] : []),
        ],
      },
    });
  }

  private mapPrismaToDomain(row: {
    id: string;
    schemaVersion: number;
    eventFamily: string;
    eventType: string;
    surface: string;
    operation: string;
    outcomeCode: string;
    capability: string | null;
    decisionCode: string;
    reasonCode: string;
    targetType: string;
    targetId: string | null;
    authoritySources: Prisma.JsonValue;
    actorType: string;
    principalId: string;
    actorId: string | null;
    authKind: string | null;
    resolverType: string | null;
    resolverId: string | null;
    resourceId: string | null;
    projectId: string | null;
    environmentId: string | null;
    requestId: string | null;
    grantId: string | null;
    correlationId: string | null;
    causationId: string | null;
    statusCode: number | null;
    durationMs: number | null;
    retentionClass: string;
    integrityKeyId: string;
    integrityHash: string;
    payload: Prisma.JsonValue;
    createdAt: Date;
  }): AuditLog {
    return {
      id: row.id,
      schemaVersion: row.schemaVersion,
      eventFamily: row.eventFamily as AuditLog['eventFamily'],
      eventType: row.eventType,
      surface: row.surface as AuditLog['surface'],
      operation: row.operation,
      outcomeCode: row.outcomeCode as AuditLog['outcomeCode'],
      capability: row.capability as AuditLog['capability'],
      decisionCode: row.decisionCode as AuditLog['decisionCode'],
      reasonCode: row.reasonCode as AuditLog['reasonCode'],
      targetType: row.targetType as AuditLog['targetType'],
      targetId: row.targetId,
      authoritySources: row.authoritySources as AuditLog['authoritySources'],
      actorType: row.actorType as AuditLog['actorType'],
      principalId: row.principalId,
      actorId: row.actorId,
      authKind: row.authKind as AuditLog['authKind'],
      resolverType: row.resolverType as AuditLog['resolverType'],
      resolverId: row.resolverId,
      resourceId: row.resourceId,
      projectId: row.projectId,
      environmentId: row.environmentId,
      requestId: row.requestId,
      grantId: row.grantId,
      correlationId: row.correlationId,
      causationId: row.causationId,
      statusCode: row.statusCode,
      durationMs: row.durationMs,
      retentionClass: row.retentionClass as AuditLog['retentionClass'],
      integrityKeyId: row.integrityKeyId,
      integrityHash: row.integrityHash,
      payload: row.payload as AuditLog['payload'],
      createdAt: row.createdAt,
    };
  }
}

/**
 * Prisma implementation of OutboxRepository.
 */
export class PrismaOutboxRepository implements OutboxRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(input: CreateOutboxEventInput, tx?: Prisma.TransactionClient): Promise<OutboxEvent> {
    const client = tx || this.prisma;
    const created = await client.outboxEvent.create({
      data: {
        id: input.id,
        schemaVersion: input.schemaVersion,
        eventType: input.eventType,
        resourceId: input.resourceId ?? null,
        requestId: input.requestId ?? null,
        destinationId: input.destinationId ?? null,
        recipientId: input.recipientId ?? null,
        deliveryId: input.deliveryId ?? null,
        correlationId: input.correlationId,
        causationId: input.causationId ?? null,
        integrityKeyId: input.integrityKeyId,
        integrityHash: input.integrityHash,
        payload: input.payload as Prisma.InputJsonValue,
        status: input.status ?? 'PENDING',
        attempts: input.attempts ?? 0,
        claimedAt: input.claimedAt ?? null,
        claimExpiresAt: input.claimExpiresAt ?? null,
        claimedBy: input.claimedBy ?? null,
        nextRetryAt: input.nextRetryAt ?? null,
        createdAt: input.createdAt,
      },
    });
    return this.mapPrismaToDomain(created);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<OutboxEvent | null> {
    const client = tx || this.prisma;
    const row = await client.outboxEvent.findUnique({ where: { id } });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByDeliveryId(
    deliveryId: string,
    tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent | null> {
    const client = tx || this.prisma;
    const row = await client.outboxEvent.findUnique({ where: { deliveryId } });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findPending(limit = 100): Promise<OutboxEvent[]> {
    const now = new Date();
    const rows = await this.prisma.outboxEvent.findMany({
      where: {
        OR: [
          { status: 'PENDING' },
          { status: 'DELIVERY_IN_PROGRESS', claimExpiresAt: { lt: now } },
        ],
        AND: [
          {
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async claimEvents(
    workerId: string,
    limit: number,
    leaseDurationMs: number,
    tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent[]> {
    const client = tx || this.prisma;
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);

    const candidates = await client.outboxEvent.findMany({
      where: {
        OR: [
          { status: 'PENDING' },
          { status: 'DELIVERY_IN_PROGRESS', claimExpiresAt: { lt: now } },
        ],
        AND: [
          {
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    const claimed: OutboxEvent[] = [];
    for (const candidate of candidates) {
      const updateResult = await client.outboxEvent.updateMany({
        where: {
          id: candidate.id,
          OR: [
            { status: 'PENDING' },
            { status: 'DELIVERY_IN_PROGRESS', claimExpiresAt: { lt: now } },
          ],
          AND: [
            {
              OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
            },
          ],
        },
        data: {
          status: 'DELIVERY_IN_PROGRESS',
          claimedBy: workerId,
          claimedAt: now,
          claimExpiresAt: leaseExpiresAt,
        },
      });

      if (updateResult.count === 1) {
        claimed.push({
          ...this.mapPrismaToDomain(candidate),
          status: 'DELIVERY_IN_PROGRESS',
          claimedBy: workerId,
          claimedAt: now,
          claimExpiresAt: leaseExpiresAt,
        });
      }
    }

    return claimed;
  }

  async releaseClaim(
    id: string,
    nextRetryAt?: Date,
    lastErrorCode?: string,
    attempts?: number,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.outboxEvent.update({
      where: { id },
      data: {
        status: 'PENDING',
        claimedBy: null,
        claimedAt: null,
        claimExpiresAt: null,
        nextRetryAt: nextRetryAt ?? null,
        lastErrorCode: lastErrorCode ?? null,
        ...(attempts !== undefined ? { attempts } : {}),
      },
    });
  }

  async markProcessed(id: string, attempts?: number, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    await client.outboxEvent.update({
      where: { id },
      data: {
        status: 'PROCESSED',
        claimedBy: null,
        claimedAt: null,
        claimExpiresAt: null,
        nextRetryAt: null,
        lastErrorCode: null,
        ...(attempts !== undefined ? { attempts } : {}),
      },
    });
  }

  async markFailed(
    id: string,
    lastErrorCode: string,
    attempts?: number,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.outboxEvent.update({
      where: { id },
      data: {
        status: 'FAILED',
        lastErrorCode,
        claimedBy: null,
        claimedAt: null,
        claimExpiresAt: null,
        nextRetryAt: null,
        ...(attempts !== undefined ? { attempts } : {}),
      },
    });
  }

  async updateStatus(
    id: string,
    status: 'PENDING' | 'DELIVERY_IN_PROGRESS' | 'DELIVERED_PENDING_AUDIT' | 'PROCESSED' | 'FAILED',
    attempts: number,
    lastErrorCode?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.outboxEvent.update({
      where: { id },
      data: {
        status,
        attempts,
        lastErrorCode: lastErrorCode ?? null,
      },
    });
  }

  private mapPrismaToDomain(row: {
    id: string;
    schemaVersion: number;
    eventType: string;
    resourceId: string | null;
    requestId: string | null;
    destinationId?: string | null;
    recipientId?: string | null;
    deliveryId?: string | null;
    correlationId: string;
    causationId: string | null;
    integrityKeyId: string;
    integrityHash: string;
    payload: Prisma.JsonValue;
    status: string;
    attempts: number;
    lastErrorCode: string | null;
    claimedAt?: Date | null;
    claimExpiresAt?: Date | null;
    claimedBy?: string | null;
    nextRetryAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): OutboxEvent {
    return {
      id: row.id,
      schemaVersion: row.schemaVersion,
      eventType: row.eventType,
      resourceId: row.resourceId,
      requestId: row.requestId,
      destinationId: row.destinationId ?? null,
      recipientId: row.recipientId ?? null,
      deliveryId: row.deliveryId ?? null,
      correlationId: row.correlationId,
      causationId: row.causationId,
      integrityKeyId: row.integrityKeyId,
      integrityHash: row.integrityHash,
      payload: row.payload as OutboxEvent['payload'],
      status: row.status as OutboxEvent['status'],
      attempts: row.attempts,
      lastErrorCode: row.lastErrorCode,
      claimedAt: row.claimedAt ?? null,
      claimExpiresAt: row.claimExpiresAt ?? null,
      claimedBy: row.claimedBy ?? null,
      nextRetryAt: row.nextRetryAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

/**
 * Prisma implementation of GuardianRepository.
 */
export class PrismaGuardianRepository implements GuardianRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async add(input: AddGuardianInput, tx?: Prisma.TransactionClient): Promise<Guardian> {
    const client = tx || this.prisma;
    const created = await client.guardian.create({
      data: {
        id: input.id,
        resourceId: input.resourceId,
        discordUserId: input.discordUserId,
        role: input.role,
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: input.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(created);
  }

  async findByResourceId(resourceId: string): Promise<Guardian[]> {
    const rows = await this.prisma.guardian.findMany({
      where: { resourceId },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async list(resourceId: string): Promise<Guardian[]> {
    return this.findByResourceId(resourceId);
  }

  async findByResourceAndUser(resourceId: string, discordUserId: string): Promise<Guardian | null> {
    const row = await this.prisma.guardian.findFirst({
      where: {
        resourceId,
        discordUserId,
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByUserId(discordUserId: string): Promise<Guardian[]> {
    const rows = await this.prisma.guardian.findMany({
      where: { discordUserId },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async remove(
    resourceId: string,
    discordUserId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    // Using deleteMany is safe and idempotent-ish (won't fail if not found).
    await client.guardian.deleteMany({
      where: {
        resourceId,
        discordUserId,
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: resourceId },
      data: { version: randomUUID() },
    });
  }

  private mapPrismaToDomain(row: {
    id: string;
    resourceId: string;
    discordUserId: string;
    role: string; // Prisma returns string for enums by default unless typed
    createdAt: Date;
  }): Guardian {
    return {
      id: row.id,
      resourceId: row.resourceId,
      discordUserId: row.discordUserId,
      role: row.role as GuardianRole,
      createdAt: row.createdAt,
    };
  }
}

/**
 * Prisma implementation of ApprovalRequestRepository.
 */
export class PrismaApprovalRequestRepository implements ApprovalRequestRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(
    input: CreateApprovalRequestInput,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest> {
    const client = tx || this.prisma;
    const created = await client.approvalRequest.create({
      data: {
        id: input.id,
        resourceId: input.resourceId,
        projectId: input.projectId ?? null,
        environmentId: input.environmentId ?? null,
        status: input.status,
        context: input.context ? (input.context as Prisma.InputJsonValue) : Prisma.JsonNull,
        requesterId: input.requesterId,
        requesterType: input.requesterType,
        authKind: input.authKind,
        authFamily: input.authFamily,
        audience: input.audience,
        action: input.action,
        targetType: input.targetType ?? 'RESOURCE',
        targetId: input.targetId ?? null,
        targetKey: input.targetKey ?? null,
        canonicalKeySet: input.canonicalKeySet
          ? (input.canonicalKeySet as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        canonicalKeyDigest: input.canonicalKeyDigest ?? null,
        targetVersion: input.targetVersion,
        policyVersion: input.policyVersion,
        reason: input.reason ?? null,
        constraints: input.constraints ? JSON.stringify(input.constraints) : null,
        callbackUrl: input.callbackUrl ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        payloadDigest: input.payloadDigest ?? null,
        deliveryState: input.deliveryState ?? 'PENDING',
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        discordMessageId: input.discordMessageId,
        discordChannelId: input.discordChannelId,
      },
    });
    return this.mapPrismaToDomain(created);
  }

  async transitionDecision(
    id: string,
    status: 'APPROVED' | 'DENIED',
    resolvedBy: string,
    resolvedByType = 'DISCORD_USER',
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const client = tx || this.prisma;
    const now = new Date();
    const result = await client.approvalRequest.updateMany({
      where: {
        id,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      data: {
        status,
        resolvedBy,
        resolvedByType,
        resolvedAt: now,
      },
    });
    return result.count === 1;
  }

  async cancel(id: string, requesterId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx || this.prisma;
    const now = new Date();
    const result = await client.approvalRequest.updateMany({
      where: {
        id,
        requesterId,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      data: {
        status: 'CANCELLED',
        cancelledBy: requesterId,
        cancelledAt: now,
      },
    });
    return result.count === 1;
  }

  async expire(id: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx || this.prisma;
    const result = await client.approvalRequest.updateMany({
      where: {
        id,
        status: 'PENDING',
      },
      data: {
        status: 'EXPIRED',
      },
    });
    return result.count === 1;
  }

  async updateStatus(
    id: string,
    status: ApprovalStatus,
    resolvedBy?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    const data: Prisma.ApprovalRequestUpdateInput = { status };
    if (resolvedBy) {
      data.resolvedBy = resolvedBy;
      data.resolvedAt = new Date();
    }

    await client.approvalRequest.update({
      where: { id },
      data,
    });
  }

  async updateDeliveryReference(
    id: string,
    discordMessageId: string,
    discordChannelId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.approvalRequest.update({
      where: { id },
      data: { discordMessageId, discordChannelId },
    });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<ApprovalRequest | null> {
    const client = tx || this.prisma;
    const row = await client.approvalRequest.findUnique({
      where: { id },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByIdempotencyKey(
    requesterId: string,
    idempotencyKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null> {
    const client = tx || this.prisma;
    const row = await client.approvalRequest.findFirst({
      where: {
        requesterId,
        idempotencyKey,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findPendingByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest[]> {
    const client = tx || this.prisma;
    const rows = await client.approvalRequest.findMany({
      where: {
        resourceId,
        status: 'PENDING',
      },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async findByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest[]> {
    const client = tx || this.prisma;
    const rows = await client.approvalRequest.findMany({
      where: {
        resourceId,
      },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async findByRequesterId(
    requesterId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest[]> {
    const client = tx || this.prisma;
    const rows = await client.approvalRequest.findMany({ where: { requesterId } });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  private metadataSelect() {
    return {
      id: true,
      resourceId: true,
      projectId: true,
      environmentId: true,
      status: true,
      requesterId: true,
      requesterType: true,
      authKind: true,
      authFamily: true,
      audience: true,
      action: true,
      targetType: true,
      targetId: true,
      targetKey: true,
      canonicalKeySet: true,
      canonicalKeyDigest: true,
      targetVersion: true,
      policyVersion: true,
      createdAt: true,
      expiresAt: true,
    } as const;
  }

  private mapMetadataRow(row: {
    id: string;
    resourceId: string;
    projectId: string | null;
    environmentId: string | null;
    status: string;
    requesterId: string;
    requesterType: string;
    authKind: string;
    authFamily: string;
    audience: string;
    action: string;
    targetType: string;
    targetId: string | null;
    targetKey: string | null;
    canonicalKeySet: Prisma.JsonValue | null;
    canonicalKeyDigest: string | null;
    targetVersion: string;
    policyVersion: string;
    createdAt: Date;
    expiresAt: Date;
  }): ApprovalRequestMetadataProjection {
    const canonicalKeySet =
      Array.isArray(row.canonicalKeySet) &&
      row.canonicalKeySet.every((key): key is string => typeof key === 'string')
        ? row.canonicalKeySet
        : null;
    return {
      ...row,
      status: row.status as ApprovalRequestMetadataProjection['status'],
      canonicalKeySet,
    };
  }

  async findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection | null> {
    const client = tx || this.prisma;
    const row = await client.approvalRequest.findUnique({
      where: { id },
      select: this.metadataSelect(),
    });
    return row ? this.mapMetadataRow(row) : null;
  }

  async findMetadataByRequesterId(
    requesterId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection[]> {
    const client = tx || this.prisma;
    const rows = await client.approvalRequest.findMany({
      where: { requesterId },
      select: this.metadataSelect(),
    });
    return rows.map((row) => this.mapMetadataRow(row));
  }

  async findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequestMetadataProjection[]> {
    const client = tx || this.prisma;
    const rows = await client.approvalRequest.findMany({
      where: { resourceId },
      select: this.metadataSelect(),
    });
    return rows.map((row) => this.mapMetadataRow(row));
  }

  async findActiveByRequester(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null> {
    const client = tx || this.prisma;
    const now = new Date();
    const row = await client.approvalRequest.findFirst({
      where: {
        resourceId,
        requesterId,
        action,
        targetKey,
        status: { in: ['PENDING', 'APPROVED'] },
        expiresAt: { gt: now },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findPending(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null> {
    const client = tx || this.prisma;
    const now = new Date();
    const row = await client.approvalRequest.findFirst({
      where: {
        resourceId,
        requesterId,
        action,
        targetKey,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findPendingSignature(
    resourceId: string,
    requesterId: string,
    action: string,
    authFamily: string,
    audience: string,
    canonicalKeyDigest: string | null,
    targetKey: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null> {
    const client = tx || this.prisma;
    const now = new Date();
    const where: Prisma.ApprovalRequestWhereInput = {
      resourceId,
      requesterId,
      action,
      authFamily,
      audience,
      status: 'PENDING',
      expiresAt: { gt: now },
    };
    if (canonicalKeyDigest !== null) {
      where.canonicalKeyDigest = canonicalKeyDigest;
    } else {
      where.targetKey = targetKey;
    }
    const row = await client.approvalRequest.findFirst({
      where,
      orderBy: {
        createdAt: 'desc',
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async expireRequests(tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx || this.prisma;
    const now = new Date();
    const result = await client.approvalRequest.updateMany({
      where: {
        status: 'PENDING',
        expiresAt: { lt: now },
      },
      data: {
        status: 'EXPIRED',
      },
    });
    return result.count;
  }

  private mapPrismaToDomain(row: PrismaApprovalRequest): ApprovalRequest {
    return {
      id: row.id,
      resourceId: row.resourceId,
      projectId: row.projectId ?? null,
      environmentId: row.environmentId ?? null,
      status: row.status as ApprovalStatus,
      context: row.context as Record<string, unknown> | null,
      requesterId: row.requesterId,
      requesterType: row.requesterType,
      authKind: row.authKind,
      authFamily: row.authFamily,
      audience: row.audience,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId ?? null,
      targetKey: row.targetKey,
      canonicalKeySet: row.canonicalKeySet as string[] | null,
      canonicalKeyDigest: row.canonicalKeyDigest ?? null,
      targetVersion: row.targetVersion,
      policyVersion: row.policyVersion,
      reason: row.reason ?? null,
      constraints: row.constraints ? JSON.parse(row.constraints) : null,
      callbackUrl: row.callbackUrl ?? undefined,
      idempotencyKey: row.idempotencyKey ?? null,
      payloadDigest: row.payloadDigest ?? null,
      deliveryState: row.deliveryState,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      resolvedBy: row.resolvedBy ?? undefined,
      resolvedByType: row.resolvedByType ?? undefined,
      resolvedAt: row.resolvedAt ?? undefined,
      cancelledBy: row.cancelledBy ?? undefined,
      cancelledAt: row.cancelledAt ?? undefined,
      discordMessageId: row.discordMessageId ?? undefined,
      discordChannelId: row.discordChannelId ?? undefined,
    };
  }
}

export class PrismaApprovalGrantRepository implements ApprovalGrantRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    input: CreateApprovalGrantInput,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant> {
    const client = tx || this.prisma;
    const row = await client.approvalGrant.create({
      data: {
        id: input.id,
        requestId: input.requestId,
        resourceId: input.resourceId,
        projectId: input.projectId ?? null,
        environmentId: input.environmentId ?? null,
        requesterId: input.requesterId,
        requesterType: input.requesterType,
        authKind: input.authKind,
        authFamily: input.authFamily,
        audience: input.audience,
        action: input.action,
        targetType: input.targetType ?? 'RESOURCE',
        targetId: input.targetId ?? null,
        targetKey: input.targetKey ?? null,
        canonicalKeySet: input.canonicalKeySet
          ? (input.canonicalKeySet as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        canonicalKeyDigest: input.canonicalKeyDigest ?? null,
        targetVersion: input.targetVersion,
        policyVersion: input.policyVersion,
        constraints: input.constraints ? JSON.stringify(input.constraints) : null,
        resolverId: input.resolverId,
        resolverType: input.resolverType,
        resolverEvidence: input.resolverEvidence
          ? (input.resolverEvidence as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        consumedAt: input.consumedAt ?? null,
        revokedAt: input.revokedAt ?? null,
        revokedReason: input.revokedReason ?? null,
      },
    });
    return this.mapRow(row);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<ApprovalGrant | null> {
    const client = tx || this.prisma;
    const row = await client.approvalGrant.findUnique({ where: { id } });
    return row ? this.mapRow(row) : null;
  }

  async findByRequestId(
    requestId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant | null> {
    const client = tx || this.prisma;
    const row = await client.approvalGrant.findUnique({ where: { requestId } });
    return row ? this.mapRow(row) : null;
  }

  async findMetadataByRequestId(
    requestId: string,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrantMetadataProjection | null> {
    const client = tx || this.prisma;
    return client.approvalGrant.findUnique({
      where: { requestId },
      select: {
        id: true,
        requestId: true,
        resourceId: true,
        projectId: true,
        environmentId: true,
        requesterId: true,
        action: true,
        targetType: true,
        targetId: true,
        targetKey: true,
        canonicalKeyDigest: true,
        expiresAt: true,
        consumedAt: true,
        revokedAt: true,
      },
    });
  }

  async findActiveUnconsumed(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    canonicalKeyDigest?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant | null> {
    const client = tx || this.prisma;
    const now = new Date();
    const where: Prisma.ApprovalGrantWhereInput = {
      resourceId,
      requesterId,
      action,
      consumedAt: null,
      revokedAt: null,
      expiresAt: { gt: now },
    };
    if (canonicalKeyDigest !== undefined && canonicalKeyDigest !== null) {
      where.canonicalKeyDigest = canonicalKeyDigest;
    } else if (targetKey !== null) {
      where.targetKey = targetKey;
    }
    const row = await client.approvalGrant.findFirst({
      where,
      orderBy: {
        createdAt: 'desc',
      },
    });
    return row ? this.mapRow(row) : null;
  }

  async consume(id: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx || this.prisma;
    const result = await client.approvalGrant.updateMany({
      where: {
        id,
        consumedAt: null,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: {
        consumedAt: new Date(),
      },
    });
    return result.count === 1;
  }

  async revoke(id: string, reason?: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx || this.prisma;
    const result = await client.approvalGrant.updateMany({
      where: {
        id,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
        revokedReason: reason ?? null,
      },
    });
    return result.count === 1;
  }

  private mapRow(row: PrismaApprovalGrant): ApprovalGrant {
    return {
      id: row.id,
      requestId: row.requestId,
      resourceId: row.resourceId,
      projectId: row.projectId ?? null,
      environmentId: row.environmentId ?? null,
      requesterId: row.requesterId,
      requesterType: row.requesterType,
      authKind: row.authKind,
      authFamily: row.authFamily,
      audience: row.audience,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId ?? null,
      targetKey: row.targetKey ?? null,
      canonicalKeySet: row.canonicalKeySet as string[] | null,
      canonicalKeyDigest: row.canonicalKeyDigest ?? null,
      targetVersion: row.targetVersion,
      policyVersion: row.policyVersion,
      constraints: row.constraints ? JSON.parse(row.constraints) : null,
      resolverId: row.resolverId,
      resolverType: row.resolverType,
      resolverEvidence: row.resolverEvidence as Record<string, unknown> | null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      consumedAt: row.consumedAt ?? null,
      revokedAt: row.revokedAt ?? null,
      revokedReason: row.revokedReason ?? null,
    };
  }
}

export interface AuthRepository {
  createSession(
    input: {
      deviceCode: string;
      userCode: string;
      expiresAt: Date;
    },
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession>;
  findSessionByDeviceCode(
    deviceCode: string,
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession | null>;
  findSessionByUserCode(
    userCode: string,
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession | null>;
  updateSessionStatus(
    id: string,
    status: AuthSessionStatus,
    userId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  transitionSessionStatus(
    id: string,
    fromStatus: AuthSessionStatus,
    toStatus: AuthSessionStatus,
    userId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<boolean>;
  incrementSessionAttempts(
    id: string,
    kind: 'APPROVAL' | 'POLL',
    maximum: number,
    tx?: Prisma.TransactionClient
  ): Promise<boolean>;
  deleteExpiredSessions(tx?: Prisma.TransactionClient): Promise<number>;
}

export interface CredentialRepository {
  create(input: CreateCredentialInput, tx?: Prisma.TransactionClient): Promise<Credential>;
  findById(id: string, tx?: Prisma.TransactionClient): Promise<Credential | null>;
  findByDigest(digest: string, tx?: Prisma.TransactionClient): Promise<Credential | null>;
  findBySubject(subjectId: string, type?: CredentialType): Promise<Credential[]>;
  findByTarget(targetType: string, targetId: string): Promise<Credential[]>;
  updateDigest(
    id: string,
    digest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  revoke(id: string, reason: string, tx?: Prisma.TransactionClient): Promise<void>;
  updateLastUsed(id: string, tx?: Prisma.TransactionClient): Promise<void>;
}

export interface ProjectRepository {
  createProject(input: CreateProjectInput, tx?: Prisma.TransactionClient): Promise<Project>;
  findById(id: string): Promise<Project | null>;
  listProjectsByOwner(ownerId: string): Promise<Project[]>;

  createEnvironment(
    input: CreateEnvironmentInput,
    tx?: Prisma.TransactionClient
  ): Promise<Environment>;
  listEnvironments(projectId: string): Promise<Environment[]>;
  findEnvironment(projectId: string, slug: string): Promise<Environment | null>;
  getEnvironmentById(projectId: string, envId: string): Promise<Environment | null>;
  findEnvironmentByResourceId(resourceId: string): Promise<Environment | null>;

  addMember(input: CreateProjectMemberInput, tx?: Prisma.TransactionClient): Promise<ProjectMember>;
  removeMember(projectId: string, userId: string, tx?: Prisma.TransactionClient): Promise<void>;
  getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null>;
  listMembers(projectId: string): Promise<ProjectMember[]>;
  listMembershipsByUser(userId: string): Promise<ProjectMember[]>;
}

export class PrismaAuthRepository implements AuthRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async createSession(
    input: { deviceCode: string; userCode: string; expiresAt: Date },
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession> {
    const client = tx || this.prisma;
    const session = await client.authSession.create({
      data: {
        deviceCode: input.deviceCode,
        userCode: input.userCode,
        status: 'PENDING',
        expiresAt: input.expiresAt,
      },
    });
    return this.mapSession(session);
  }

  async findSessionByDeviceCode(
    deviceCode: string,
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession | null> {
    const session = await (tx ?? this.prisma).authSession.findUnique({ where: { deviceCode } });
    return session ? this.mapSession(session) : null;
  }

  async findSessionByUserCode(
    userCode: string,
    tx?: Prisma.TransactionClient
  ): Promise<AuthSession | null> {
    const session = await (tx ?? this.prisma).authSession.findUnique({ where: { userCode } });
    return session ? this.mapSession(session) : null;
  }

  async updateSessionStatus(
    id: string,
    status: AuthSessionStatus,
    userId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    if (status === 'APPROVED' && !userId) {
      throw new Error('userId is required for APPROVED status');
    }

    const client = tx || this.prisma;
    const data: Prisma.AuthSessionUpdateInput = { status };
    if (userId !== undefined) data.userId = userId;
    if (status === 'APPROVED') data.approvedAt = new Date();
    if (status === 'CONSUMED') data.consumedAt = new Date();
    await client.authSession.update({
      where: { id },
      data,
    });
  }

  async transitionSessionStatus(
    id: string,
    fromStatus: AuthSessionStatus,
    toStatus: AuthSessionStatus,
    userId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const data: Prisma.AuthSessionUpdateInput = { status: toStatus };
    if (userId !== undefined) {
      data.userId = userId;
    }
    if (toStatus === 'APPROVED') data.approvedAt = new Date();
    if (toStatus === 'CONSUMED') data.consumedAt = new Date();
    const client = tx || this.prisma;
    const result = await client.authSession.updateMany({
      where: {
        id,
        status: fromStatus,
      },
      data,
    });
    return result.count === 1;
  }

  async incrementSessionAttempts(
    id: string,
    kind: 'APPROVAL' | 'POLL',
    maximum: number,
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const client = tx || this.prisma;
    const field = kind === 'APPROVAL' ? 'approvalAttempts' : 'pollAttempts';
    const result = await client.authSession.updateMany({
      where: { id, [field]: { lt: maximum } },
      data: { [field]: { increment: 1 } },
    });
    return result.count === 1;
  }

  async deleteExpiredSessions(tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx || this.prisma;
    const result = await client.authSession.deleteMany({
      where: {
        OR: [{ status: 'EXPIRED' }, { status: 'CONSUMED' }, { expiresAt: { lt: new Date() } }],
      },
    });
    return result.count;
  }

  private isValidAuthSessionStatus(value: unknown): value is AuthSessionStatus {
    return (
      value === 'PENDING' ||
      value === 'APPROVED' ||
      value === 'EXPIRED' ||
      value === 'DENIED' ||
      value === 'CONSUMED'
    );
  }
  private mapSession(row: {
    id: string;
    deviceCode: string;
    userCode: string;
    status: string; // Prisma returns string for enums unless typed
    userId: string | null;
    approvalAttempts: number;
    pollAttempts: number;
    approvedAt: Date | null;
    consumedAt: Date | null;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
  }): AuthSession {
    const status = row.status;
    if (!this.isValidAuthSessionStatus(status)) {
      throw new Error(`Invalid auth session status from database: ${String(status)}`);
    }
    return {
      id: row.id,
      deviceCode: row.deviceCode,
      userCode: row.userCode,
      status: status,
      userId: row.userId ?? undefined,
      approvalAttempts: row.approvalAttempts,
      pollAttempts: row.pollAttempts,
      approvedAt: row.approvedAt,
      consumedAt: row.consumedAt,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

/**
 * Prisma implementation of ProjectRepository.
 */
export class PrismaProjectRepository implements ProjectRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async createProject(input: CreateProjectInput, tx?: Prisma.TransactionClient): Promise<Project> {
    const client = tx || this.prisma;
    const project = await client.project.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        ownerId: input.ownerId,
        policyVersion: randomUUID(),
      },
    });
    return {
      ...project,
      description: project.description ?? null,
      policyVersion: project.policyVersion,
    };
  }

  async findById(id: string): Promise<Project | null> {
    const row = await this.prisma.project.findUnique({ where: { id } });
    if (!row) return null;
    return {
      ...row,
      description: row.description ?? null,
      policyVersion: row.policyVersion,
    };
  }

  async listProjectsByOwner(ownerId: string): Promise<Project[]> {
    const rows = await this.prisma.project.findMany({
      where: { ownerId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => ({
      ...row,
      description: row.description ?? null,
      policyVersion: row.policyVersion,
    }));
  }

  async createEnvironment(
    input: CreateEnvironmentInput,
    tx?: Prisma.TransactionClient
  ): Promise<Environment> {
    try {
      const client = tx || this.prisma;
      const env = await client.environment.create({
        data: {
          name: input.name,
          slug: input.slug,
          projectId: input.projectId,
          resourceId: input.resourceId,
        },
      });
      return {
        ...env,
        resourceId: env.resourceId ?? undefined,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        throw new DuplicateError(
          `Environment with slug "${input.slug}" already exists in this project.`
        );
      }
      throw error;
    }
  }

  async listEnvironments(projectId: string): Promise<Environment[]> {
    const rows = await this.prisma.environment.findMany({
      where: { projectId },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => ({
      ...row,
      resourceId: row.resourceId ?? undefined,
    }));
  }

  async findEnvironment(projectId: string, slug: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findUnique({
      where: {
        projectId_slug: { projectId, slug },
      },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async getEnvironmentById(projectId: string, envId: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findFirst({
      where: {
        projectId,
        id: envId,
      },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async addMember(
    input: CreateProjectMemberInput,
    tx?: Prisma.TransactionClient
  ): Promise<ProjectMember> {
    const client = tx || this.prisma;
    try {
      const member = await client.projectMember.create({
        data: {
          projectId: input.projectId,
          userId: input.userId,
          role: input.role ?? 'READER',
          addedBy: input.addedBy,
        },
      });
      // Rotate project policyVersion
      await client.project.update({
        where: { id: input.projectId },
        data: { policyVersion: randomUUID() },
      });
      return {
        ...member,
        role: member.role as ProjectMemberRole,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        // Already exists, try to update role? Or just throw duplicate.
        // For now, let's treat it as an update if they try to add again
        const member = await client.projectMember.update({
          where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          data: { role: input.role ?? 'READER' },
        });
        // Rotate project policyVersion
        await client.project.update({
          where: { id: input.projectId },
          data: { policyVersion: randomUUID() },
        });
        return { ...member, role: member.role as ProjectMemberRole };
      }
      throw error;
    }
  }

  async removeMember(
    projectId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    try {
      await client.projectMember.delete({
        where: { projectId_userId: { projectId, userId } },
      });
      // Rotate project policyVersion
      await client.project.update({
        where: { id: projectId },
        data: { policyVersion: randomUUID() },
      });
    } catch (e: unknown) {
      if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2025')
        return; // Not found, ignore
      throw e;
    }
  }

  async getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    const member = await this.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    });
    return member ? (member.role as ProjectMemberRole) : null;
  }

  async listMembers(projectId: string): Promise<ProjectMember[]> {
    const members = await this.prisma.projectMember.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
    });
    return members.map((m) => ({
      ...m,
      role: m.role as ProjectMemberRole,
    }));
  }

  async findEnvironmentByResourceId(resourceId: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findUnique({
      where: { resourceId },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async listMembershipsByUser(userId: string): Promise<ProjectMember[]> {
    const memberships = await this.prisma.projectMember.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return memberships.map((m) => ({
      ...m,
      role: m.role as ProjectMemberRole,
    }));
  }
}

export class PrismaCredentialRepository implements CredentialRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(input: CreateCredentialInput, tx?: Prisma.TransactionClient): Promise<Credential> {
    const client = tx || this.prisma;
    const row = await client.credential.create({
      data: {
        type: input.type,
        subjectId: input.subjectId,
        name: input.name,
        digest: input.digest,
        digestKeyId: input.digestKeyId,
        prefix: input.prefix,
        scopes: JSON.stringify(input.scopes),
        audience: input.audience,
        targetType: input.targetType,
        targetId: input.targetId,
        expiresAt: input.expiresAt,
        revokedAt: input.revokedAt,
        revokedReason: input.revokedReason,
      },
    });
    return this.mapRow(row);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Credential | null> {
    const row = await (tx ?? this.prisma).credential.findUnique({ where: { id } });
    return row ? this.mapRow(row) : null;
  }

  async findByDigest(digest: string, tx?: Prisma.TransactionClient): Promise<Credential | null> {
    const row = await (tx ?? this.prisma).credential.findUnique({ where: { digest } });
    return row ? this.mapRow(row) : null;
  }

  async findBySubject(subjectId: string, type?: CredentialType): Promise<Credential[]> {
    const rows = await this.prisma.credential.findMany({ where: { subjectId, type } });
    return rows.map((r) => this.mapRow(r));
  }

  async findByTarget(targetType: string, targetId: string): Promise<Credential[]> {
    const rows = await this.prisma.credential.findMany({ where: { targetType, targetId } });
    return rows.map((row) => this.mapRow(row));
  }

  async updateDigest(
    id: string,
    digest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    await (tx ?? this.prisma).credential.update({
      where: { id },
      data: { digest, digestKeyId, version: randomUUID() },
    });
  }

  async revoke(id: string, reason: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    await client.credential.update({
      where: { id },
      data: { revokedAt: new Date(), revokedReason: reason, version: randomUUID() },
    });
  }

  async updateLastUsed(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    await client.credential.update({
      where: { id },
      data: { lastUsedAt: new Date() },
    });
  }

  private mapRow(row: {
    id: string;
    type: string;
    subjectId: string;
    name: string;
    digest: string;
    digestKeyId: string;
    prefix: string;
    scopes: string;
    audience: string;
    targetType: string;
    targetId: string;
    createdAt: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
    revokedReason: string | null;
    lastUsedAt: Date | null;
    version: string;
  }): Credential {
    const scopes = JSON.parse(row.scopes) as unknown;
    if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === 'string')) {
      throw new Error(`Credential ${row.id} has invalid scopes.`);
    }
    if (!['ACCOUNT', 'PROJECT', 'ENVIRONMENT', 'RESOURCE'].includes(row.targetType)) {
      throw new Error(`Credential ${row.id} has invalid target type.`);
    }
    return {
      id: row.id,
      type: row.type as CredentialType,
      subjectId: row.subjectId,
      name: row.name,
      digest: row.digest,
      digestKeyId: row.digestKeyId,
      prefix: row.prefix,
      scopes,
      audience: row.audience,
      targetType: row.targetType as Credential['targetType'],
      targetId: row.targetId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      revokedReason: row.revokedReason,
      lastUsedAt: row.lastUsedAt,
      version: row.version,
    };
  }
}

export interface CallbackDestinationRepository {
  create(
    input: CreateCallbackDestinationInput,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination>;
  findById(id: string, tx?: Prisma.TransactionClient): Promise<CallbackDestination | null>;
  findByResourceId(
    resourceId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]>;
  findByProjectId(
    projectId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]>;
  findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection[]>;
  findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection | null>;
  updateStatus(
    id: string,
    status: CallbackDestinationStatus,
    verifiedAt?: Date | null,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  updateVerificationChallenge(
    id: string,
    verificationToken: string,
    verificationChallengeExpiresAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  rotateSecret(
    id: string,
    keyId: string,
    encryptedSecret: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;
}

export class PrismaCallbackDestinationRepository implements CallbackDestinationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    input: CreateCallbackDestinationInput,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination> {
    const client = tx || this.prisma;
    const row = await client.callbackDestination.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        resourceId: input.resourceId,
        projectId: input.projectId ?? null,
        name: input.name ?? null,
        url: input.url,
        status: input.status ?? 'PENDING_VERIFICATION',
        keyId: input.keyId,
        encryptedSecret: input.encryptedSecret,
        verificationToken: input.verificationToken ?? null,
        verificationChallengeExpiresAt: input.verificationChallengeExpiresAt ?? null,
      },
    });
    return this.mapRow(row);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<CallbackDestination | null> {
    const client = tx || this.prisma;
    const row = await client.callbackDestination.findUnique({
      where: { id },
    });
    return row ? this.mapRow(row) : null;
  }

  async findByResourceId(
    resourceId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: {
        resourceId,
        ...(status ? { status } : {}),
      },
    });
    return rows.map((r) => this.mapRow(r));
  }

  async findByProjectId(
    projectId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: {
        projectId,
        ...(status ? { status } : {}),
      },
    });
    return rows.map((r) => this.mapRow(r));
  }

  async findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: { resourceId },
      select: {
        id: true,
        resourceId: true,
        projectId: true,
        name: true,
        url: true,
        status: true,
        verifiedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      resourceId: r.resourceId,
      projectId: r.projectId,
      name: r.name,
      url: r.url,
      status: r.status as CallbackDestinationStatus,
      verifiedAt: r.verifiedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection | null> {
    const client = tx || this.prisma;
    const r = await client.callbackDestination.findUnique({
      where: { id },
      select: {
        id: true,
        resourceId: true,
        projectId: true,
        name: true,
        url: true,
        status: true,
        verifiedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!r) return null;
    return {
      id: r.id,
      resourceId: r.resourceId,
      projectId: r.projectId,
      name: r.name,
      url: r.url,
      status: r.status as CallbackDestinationStatus,
      verifiedAt: r.verifiedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async updateStatus(
    id: string,
    status: CallbackDestinationStatus,
    verifiedAt?: Date | null,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        status,
        ...(verifiedAt !== undefined ? { verifiedAt } : {}),
        ...(status !== 'PENDING_VERIFICATION'
          ? { verificationToken: null, verificationChallengeExpiresAt: null }
          : {}),
      },
    });
  }

  async updateVerificationChallenge(
    id: string,
    verificationToken: string,
    verificationChallengeExpiresAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        verificationToken,
        verificationChallengeExpiresAt,
      },
    });
  }

  async rotateSecret(
    id: string,
    keyId: string,
    encryptedSecret: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        keyId,
        encryptedSecret,
      },
    });
  }

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.delete({
      where: { id },
    });
  }

  private mapRow(row: {
    id: string;
    resourceId: string;
    projectId: string | null;
    name: string | null;
    url: string;
    status: string;
    keyId: string;
    encryptedSecret: string;
    verificationToken: string | null;
    verificationChallengeExpiresAt: Date | null;
    verifiedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): CallbackDestination {
    return {
      id: row.id,
      resourceId: row.resourceId,
      projectId: row.projectId,
      name: row.name,
      url: row.url,
      status: row.status as CallbackDestinationStatus,
      keyId: row.keyId,
      encryptedSecret: row.encryptedSecret,
      verificationToken: row.verificationToken,
      verificationChallengeExpiresAt: row.verificationChallengeExpiresAt,
      verifiedAt: row.verifiedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
