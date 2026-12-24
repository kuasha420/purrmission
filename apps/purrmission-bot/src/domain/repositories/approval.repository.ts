import {
  type PrismaClient,
  type ApprovalRequest as PrismaApprovalRequest,
  Prisma,
} from '@prisma/client';
import type {
  ApprovalRequest,
  ApprovalRequestMetadataProjection,
  ApprovalStatus,
  CreateApprovalRequestInput,
} from '../models.js';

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
