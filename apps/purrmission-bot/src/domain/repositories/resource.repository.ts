import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import type {
  ApprovalMode,
  CreateResourceInput,
  Resource,
  ResourceMetadata,
  TOTPLinkEnvelope,
} from '../models.js';

export interface ResourceRepository {
  create(resource: CreateResourceInput, tx?: Prisma.TransactionClient): Promise<Resource>;

  findById(id: string, tx?: Prisma.TransactionClient): Promise<Resource | null>;

  update(
    id: string,
    data: {
      name?: string;
      mode?: ApprovalMode;
      totpAccountId?: string | null;
      totpDelegationEnvelope?: TOTPLinkEnvelope | null;
      version?: string;
      totpLinkVersion?: string;
    },
    tx?: Prisma.TransactionClient
  ): Promise<Resource>;

  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;

  findMetadataById(id: string, tx?: Prisma.TransactionClient): Promise<ResourceMetadata | null>;
  findMetadataManyByIds(ids: string[]): Promise<ResourceMetadata[]>;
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
      name?: string;
      mode?: ApprovalMode;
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
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.mode !== undefined ? { mode: data.mode } : {}),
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

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    try {
      await client.resource.delete({ where: { id } });
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2025'
      ) {
        return;
      }
      throw error;
    }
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
