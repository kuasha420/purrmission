import { type PrismaClient, Prisma } from '@prisma/client';
import type { AuthSession, AuthSessionStatus } from '../models.js';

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
