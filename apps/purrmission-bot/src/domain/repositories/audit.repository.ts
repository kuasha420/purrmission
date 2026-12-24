import { type PrismaClient, Prisma } from '@prisma/client';
import { containsAuditSubject, type AuditScope } from '../audit.js';
import type { AuditLog, AuditCheckpoint, CreateAuditLogInput } from '../models.js';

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
