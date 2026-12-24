import {
  type PrismaClient,
  type ApprovalGrant as PrismaApprovalGrant,
  Prisma,
} from '@prisma/client';
import type {
  ApprovalGrant,
  ApprovalGrantMetadataProjection,
  CreateApprovalGrantInput,
} from '../models.js';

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

  pruneStaleGrants(
    options?: { now?: Date; consumedRetentionMs?: number },
    tx?: Prisma.TransactionClient
  ): Promise<number>;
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

  async pruneStaleGrants(
    options: { now?: Date; consumedRetentionMs?: number } = {},
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || this.prisma;
    const now = options.now ?? new Date();
    const consumedRetentionMs = options.consumedRetentionMs ?? 24 * 60 * 60 * 1000;
    const consumedCutoff = new Date(now.getTime() - consumedRetentionMs);
    const result = await client.approvalGrant.deleteMany({
      where: {
        OR: [{ expiresAt: { lt: now } }, { consumedAt: { lt: consumedCutoff } }],
      },
    });
    return result.count;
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
