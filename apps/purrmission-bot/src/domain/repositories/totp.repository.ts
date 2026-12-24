import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { decryptValue, encryptValue } from '../../infra/crypto.js';
import { logger } from '../../logging/logger.js';
import { DuplicateError } from '../errors.js';
import type {
  TOTPAccount,
  TOTPAccountMetadata,
  TOTPLinkConsent,
  TOTPDelegationConsent,
  TOTPDelegationPolicy,
} from '../models.js';

/**
 * Repository for managing TOTPAccount entities.
 */
export interface TOTPRepository {
  create(
    account: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>,
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccount>;
  update(account: TOTPAccount, tx?: Prisma.TransactionClient): Promise<TOTPAccount>;
  updateMetadata(
    id: string,
    data: { accountName?: string; issuer?: string | null },
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccountMetadata>;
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

  pruneExpiredConsents(
    now?: Date,
    tx?: Prisma.TransactionClient
  ): Promise<{ linkConsents: number; delegationConsents: number }>;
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

    try {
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
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        throw new DuplicateError(`TOTP account "${account.accountName}" already exists.`);
      }
      throw error;
    }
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

  async updateMetadata(
    id: string,
    data: { accountName?: string; issuer?: string | null },
    tx?: Prisma.TransactionClient
  ): Promise<TOTPAccountMetadata> {
    const client = tx || this.prisma;
    try {
      const updated = await client.tOTPAccount.update({
        where: { id },
        data: {
          ...(data.accountName !== undefined ? { accountName: data.accountName } : {}),
          ...(data.issuer !== undefined ? { issuer: data.issuer } : {}),
          version: randomUUID(),
        },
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
      const linkedResource = await client.resource.findUnique({
        where: { totpAccountId: id },
      });
      if (linkedResource) {
        await client.resource.update({
          where: { id: linkedResource.id },
          data: { version: randomUUID() },
        });
      }
      return updated;
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        throw new DuplicateError(`TOTP account "${data.accountName ?? ''}" already exists.`);
      }
      throw error;
    }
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

  async pruneExpiredConsents(
    now: Date = new Date(),
    tx?: Prisma.TransactionClient
  ): Promise<{ linkConsents: number; delegationConsents: number }> {
    const client = tx || this.prisma;
    const [linkResult, delegationResult] = await Promise.all([
      client.tOTPLinkConsent.deleteMany({ where: { expiresAt: { lt: now } } }),
      client.tOTPDelegationConsent.deleteMany({ where: { expiresAt: { lt: now } } }),
    ]);
    return {
      linkConsents: linkResult.count,
      delegationConsents: delegationResult.count,
    };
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
