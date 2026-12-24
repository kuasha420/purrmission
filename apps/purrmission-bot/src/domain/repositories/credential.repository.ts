import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { Credential, CredentialType, CreateCredentialInput } from '../models.js';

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
  revokeByTarget(
    targetType: string,
    targetId: string,
    reason: string,
    tx?: Prisma.TransactionClient
  ): Promise<number>;
  updateLastUsed(id: string, tx?: Prisma.TransactionClient): Promise<void>;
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

  async revokeByTarget(
    targetType: string,
    targetId: string,
    reason: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || this.prisma;
    const result = await client.credential.updateMany({
      where: { targetType, targetId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason, version: randomUUID() },
    });
    return result.count;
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
