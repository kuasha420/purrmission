import { type PrismaClient, Prisma } from '@prisma/client';
import type { OutboxEvent, CreateOutboxEventInput } from '../models.js';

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
  pruneTerminalEvents(
    options?: { now?: Date; retentionMs?: number },
    tx?: Prisma.TransactionClient
  ): Promise<number>;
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

  async pruneTerminalEvents(
    options: { now?: Date; retentionMs?: number } = {},
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || this.prisma;
    const now = options.now ?? new Date();
    const retentionMs = options.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
    const cutoff = new Date(now.getTime() - retentionMs);
    const result = await client.outboxEvent.deleteMany({
      where: {
        status: { in: ['PROCESSED', 'FAILED'] },
        updatedAt: { lt: cutoff },
      },
    });
    return result.count;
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
