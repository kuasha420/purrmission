import type { Prisma, PrismaClient } from '@prisma/client';

import type {
  CreateWebBearerTokenInput,
  CreateWebOAuthAttemptInput,
  CreateWebSessionInput,
  WebBearerToken,
  WebOAuthAttempt,
  WebOAuthPurpose,
  WebSession,
} from '../models.js';

export interface WebSessionRepository {
  // OAuth attempts
  createAttempt(
    input: CreateWebOAuthAttemptInput,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt>;
  findAttemptByStateDigest(
    stateDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt | null>;
  consumeAttemptAtomically(
    stateDigest: string,
    attemptCookieDigest: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt | null>;
  pruneExpiredAttempts(now?: Date, tx?: Prisma.TransactionClient): Promise<number>;

  // Web sessions
  createSession(input: CreateWebSessionInput, tx?: Prisma.TransactionClient): Promise<WebSession>;
  findSessionById(id: string, tx?: Prisma.TransactionClient): Promise<WebSession | null>;
  findSessionBySecretDigest(
    secretDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebSession | null>;
  listSessionsByUserId(discordUserId: string, tx?: Prisma.TransactionClient): Promise<WebSession[]>;
  touchSession(
    id: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
    lastUsedIp?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  updateSessionDigest(
    id: string,
    secretDigest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  revokeSessionWithBearers(
    sessionId: string,
    reason: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<{ sessionRevoked: boolean; revokedBearerCount: number }>;
  pruneExpiredSessions(now?: Date, tx?: Prisma.TransactionClient): Promise<number>;

  // Web bearer tokens
  createBearerToken(
    input: CreateWebBearerTokenInput,
    tx?: Prisma.TransactionClient
  ): Promise<WebBearerToken>;
  findBearerById(id: string, tx?: Prisma.TransactionClient): Promise<WebBearerToken | null>;
  findBearerBySecretDigest(
    secretDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebBearerToken | null>;
  updateBearerLastUsed(id: string, lastUsedAt: Date, tx?: Prisma.TransactionClient): Promise<void>;
  updateBearerDigest(
    id: string,
    secretDigest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  revokeBearerToken(
    id: string,
    reason: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<boolean>;
}

function parsePurpose(value: string): WebOAuthPurpose {
  if (value === 'login' || value === 'recent-auth') {
    return value;
  }
  throw new Error(`Invalid WebOAuthAttempt purpose from database: ${value}`);
}

export class PrismaWebSessionRepository implements WebSessionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createAttempt(
    input: CreateWebOAuthAttemptInput,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt> {
    const client = tx ?? this.prisma;
    const row = await client.webOAuthAttempt.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        stateDigest: input.stateDigest,
        attemptCookieDigest: input.attemptCookieDigest,
        digestKeyId: input.digestKeyId,
        purpose: input.purpose,
        initiatingSessionId: input.initiatingSessionId,
        initiatingUserId: input.initiatingUserId,
        returnTo: input.returnTo,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        expiresAt: input.expiresAt,
      },
    });
    return this.mapAttempt(row);
  }

  async findAttemptByStateDigest(
    stateDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt | null> {
    const client = tx ?? this.prisma;
    const row = await client.webOAuthAttempt.findUnique({ where: { stateDigest } });
    return row ? this.mapAttempt(row) : null;
  }

  async consumeAttemptAtomically(
    stateDigest: string,
    attemptCookieDigest: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<WebOAuthAttempt | null> {
    const client = tx ?? this.prisma;
    const result = await client.webOAuthAttempt.updateMany({
      where: {
        stateDigest,
        attemptCookieDigest,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        consumedAt: now,
      },
    });
    if (result.count !== 1) {
      return null;
    }
    const row = await client.webOAuthAttempt.findUnique({ where: { stateDigest } });
    return row ? this.mapAttempt(row) : null;
  }

  async pruneExpiredAttempts(now = new Date(), tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx ?? this.prisma;
    const result = await client.webOAuthAttempt.deleteMany({
      where: {
        OR: [{ expiresAt: { lte: now } }, { consumedAt: { not: null } }],
      },
    });
    return result.count;
  }

  async createSession(
    input: CreateWebSessionInput,
    tx?: Prisma.TransactionClient
  ): Promise<WebSession> {
    const client = tx ?? this.prisma;
    const row = await client.webSession.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        discordUserId: input.discordUserId,
        discordUsername: input.discordUsername,
        discordGlobalName: input.discordGlobalName,
        discordAvatar: input.discordAvatar,
        secretDigest: input.secretDigest,
        digestKeyId: input.digestKeyId,
        csrfVersion: input.csrfVersion,
        createdAt: input.createdAt,
        lastSeenAt: input.lastSeenAt,
        idleExpiresAt: input.idleExpiresAt,
        absoluteExpiresAt: input.absoluteExpiresAt,
        recentAuthAt: input.recentAuthAt,
        revokedAt: input.revokedAt ?? null,
        revokedReason: input.revokedReason ?? null,
        deviceLabel: input.deviceLabel,
        lastUsedIp: input.lastUsedIp,
      },
    });
    return this.mapSession(row);
  }

  async findSessionById(id: string, tx?: Prisma.TransactionClient): Promise<WebSession | null> {
    const client = tx ?? this.prisma;
    const row = await client.webSession.findUnique({ where: { id } });
    return row ? this.mapSession(row) : null;
  }

  async findSessionBySecretDigest(
    secretDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebSession | null> {
    const client = tx ?? this.prisma;
    const row = await client.webSession.findUnique({ where: { secretDigest } });
    return row ? this.mapSession(row) : null;
  }

  async listSessionsByUserId(
    discordUserId: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebSession[]> {
    const client = tx ?? this.prisma;
    const rows = await client.webSession.findMany({
      where: { discordUserId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.mapSession(row));
  }

  async touchSession(
    id: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
    lastUsedIp?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.webSession.updateMany({
      where: { id, revokedAt: null },
      data: {
        lastSeenAt,
        idleExpiresAt,
        ...(lastUsedIp !== undefined ? { lastUsedIp } : {}),
      },
    });
  }

  async updateSessionDigest(
    id: string,
    secretDigest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.webSession.update({
      where: { id },
      data: { secretDigest, digestKeyId },
    });
  }

  async revokeSessionWithBearers(
    sessionId: string,
    reason: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<{ sessionRevoked: boolean; revokedBearerCount: number }> {
    const execute = async (client: Prisma.TransactionClient) => {
      const sessionUpdate = await client.webSession.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: now, revokedReason: reason },
      });
      const bearerUpdate = await client.webBearerToken.updateMany({
        where: { parentSessionId: sessionId, revokedAt: null },
        data: { revokedAt: now, revokedReason: `parent-session:${reason}` },
      });
      return {
        sessionRevoked: sessionUpdate.count === 1,
        revokedBearerCount: bearerUpdate.count,
      };
    };

    if (tx) {
      return execute(tx);
    }
    return this.prisma.$transaction((innerTx) => execute(innerTx));
  }

  async pruneExpiredSessions(now = new Date(), tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx ?? this.prisma;
    // Retain revoked/expired sessions briefly? Prune rows whose absolute deadline has passed.
    const result = await client.webSession.deleteMany({
      where: {
        absoluteExpiresAt: { lte: now },
      },
    });
    return result.count;
  }

  async createBearerToken(
    input: CreateWebBearerTokenInput,
    tx?: Prisma.TransactionClient
  ): Promise<WebBearerToken> {
    const client = tx ?? this.prisma;
    const row = await client.webBearerToken.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        parentSessionId: input.parentSessionId,
        discordUserId: input.discordUserId,
        secretDigest: input.secretDigest,
        digestKeyId: input.digestKeyId,
        audience: input.audience,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        expiresAt: input.expiresAt,
      },
    });
    return this.mapBearer(row);
  }

  async findBearerById(id: string, tx?: Prisma.TransactionClient): Promise<WebBearerToken | null> {
    const client = tx ?? this.prisma;
    const row = await client.webBearerToken.findUnique({ where: { id } });
    return row ? this.mapBearer(row) : null;
  }

  async findBearerBySecretDigest(
    secretDigest: string,
    tx?: Prisma.TransactionClient
  ): Promise<WebBearerToken | null> {
    const client = tx ?? this.prisma;
    const row = await client.webBearerToken.findUnique({ where: { secretDigest } });
    return row ? this.mapBearer(row) : null;
  }

  async updateBearerLastUsed(
    id: string,
    lastUsedAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.webBearerToken.updateMany({
      where: { id, revokedAt: null },
      data: { lastUsedAt },
    });
  }

  async updateBearerDigest(
    id: string,
    secretDigest: string,
    digestKeyId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.webBearerToken.update({
      where: { id },
      data: { secretDigest, digestKeyId },
    });
  }

  async revokeBearerToken(
    id: string,
    reason: string,
    now: Date,
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const result = await client.webBearerToken.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
    });
    return result.count === 1;
  }

  private mapAttempt(row: {
    id: string;
    stateDigest: string;
    attemptCookieDigest: string;
    digestKeyId: string;
    purpose: string;
    initiatingSessionId: string | null;
    initiatingUserId: string | null;
    returnTo: string;
    createdAt: Date;
    expiresAt: Date;
    consumedAt: Date | null;
  }): WebOAuthAttempt {
    return {
      id: row.id,
      stateDigest: row.stateDigest,
      attemptCookieDigest: row.attemptCookieDigest,
      digestKeyId: row.digestKeyId,
      purpose: parsePurpose(row.purpose),
      initiatingSessionId: row.initiatingSessionId,
      initiatingUserId: row.initiatingUserId,
      returnTo: row.returnTo,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      consumedAt: row.consumedAt,
    };
  }

  private mapSession(row: {
    id: string;
    discordUserId: string;
    discordUsername: string | null;
    discordGlobalName: string | null;
    discordAvatar: string | null;
    secretDigest: string;
    digestKeyId: string;
    csrfVersion: number;
    createdAt: Date;
    lastSeenAt: Date;
    idleExpiresAt: Date;
    absoluteExpiresAt: Date;
    recentAuthAt: Date;
    revokedAt: Date | null;
    revokedReason: string | null;
    deviceLabel: string | null;
    lastUsedIp: string | null;
  }): WebSession {
    return {
      id: row.id,
      discordUserId: row.discordUserId,
      discordUsername: row.discordUsername,
      discordGlobalName: row.discordGlobalName,
      discordAvatar: row.discordAvatar,
      secretDigest: row.secretDigest,
      digestKeyId: row.digestKeyId,
      csrfVersion: row.csrfVersion,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      idleExpiresAt: row.idleExpiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
      recentAuthAt: row.recentAuthAt,
      revokedAt: row.revokedAt,
      revokedReason: row.revokedReason,
      deviceLabel: row.deviceLabel,
      lastUsedIp: row.lastUsedIp,
    };
  }

  private mapBearer(row: {
    id: string;
    parentSessionId: string;
    discordUserId: string;
    secretDigest: string;
    digestKeyId: string;
    audience: string;
    createdAt: Date;
    expiresAt: Date;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
    revokedReason: string | null;
  }): WebBearerToken {
    return {
      id: row.id,
      parentSessionId: row.parentSessionId,
      discordUserId: row.discordUserId,
      secretDigest: row.secretDigest,
      digestKeyId: row.digestKeyId,
      audience: row.audience,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      lastUsedAt: row.lastUsedAt,
      revokedAt: row.revokedAt,
      revokedReason: row.revokedReason,
    };
  }
}
