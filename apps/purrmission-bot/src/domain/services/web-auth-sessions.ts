import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';

import type { WebAuthConfig } from '../../config/webAuth.js';
import type { RateLimiter } from '../../infra/rateLimit.js';
import type { AuditService } from '../audit.js';
import { ForbiddenError, NotFoundError, RateLimitError, UnauthorizedError } from '../errors.js';
import type { AuditSurface, Principal, WebSession, WebSessionMetadata } from '../models.js';
import { hasCapability } from '../policy.js';
import {
  createWebBearerPrincipal,
  createWebSessionPrincipal,
  WEB_BEARER_AUDIENCE,
} from '../principal.js';
import type { Repositories } from '../repositories.js';
import {
  computeRingCandidates,
  hmacBase64Url,
  hmacHex,
  sanitizeClientIp,
  type MintWebBearerResult,
  type WebSessionInfoDTO,
} from './web-auth.helpers.js';

export interface WebAuthSessionContext {
  repositories: Repositories;
  audit: AuditService;
  limiter: RateLimiter;
  getConfig: () => WebAuthConfig | null;
  requireConfig: () => WebAuthConfig;
  now: () => Date;
  getSurface: () => AuditSurface;
  runTransaction: <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}

/**
 * Manages web session validation, CSRF HMAC tokens, short-lived web bearer tokens,
 * session inventory, logout/revocation, and expiry pruning.
 */
export class WebAuthSessionManager {
  private readonly ctx: WebAuthSessionContext;

  constructor(ctx: WebAuthSessionContext) {
    this.ctx = ctx;
  }

  /**
   * Computes a reproducible, session-bound CSRF token without rotating on reads.
   */
  computeCsrfToken(session: Pick<WebSession, 'id' | 'csrfVersion'>): string {
    const config = this.ctx.requireConfig();
    return hmacBase64Url(
      config.csrfHmacKeys.activeKey,
      `csrf:v1:${session.id}:${session.csrfVersion}`
    );
  }

  /**
   * Constant-time verification of a session-bound CSRF token across the active and
   * historical CSRF HMAC key ring.
   */
  verifyCsrfToken(session: Pick<WebSession, 'id' | 'csrfVersion'>, presented: string): boolean {
    const config = this.ctx.requireConfig();
    if (!presented) return false;
    const domainInput = `csrf:v1:${session.id}:${session.csrfVersion}`;
    const presentedBuf = Buffer.from(presented, 'utf8');
    for (const key of config.csrfHmacKeys.keys.values()) {
      const expected = hmacBase64Url(key, domainInput);
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (
        presentedBuf.length === expectedBuf.length &&
        timingSafeEqual(presentedBuf, expectedBuf)
      ) {
        return true;
      }
    }
    return false;
  }

  isRecentAuthValid(recentAuthAt: Date, now = this.ctx.now()): boolean {
    const config = this.ctx.getConfig();
    const windowMs = (config?.recentAuthWindowSeconds ?? 300) * 1000;
    const elapsedMs = now.getTime() - recentAuthAt.getTime();
    return elapsedMs >= 0 && elapsedMs <= windowMs;
  }

  /**
   * Lightweight read-only liveness check for long-lived streams (e.g. SSE).
   * Verifies that a WEB_SESSION or WEB_BEARER (and its parent session) is still
   * unrevoked and unexpired without mutating lastSeenAt or emitting audit writes.
   */
  async isPrincipalActive(principal: Principal, now = this.ctx.now()): Promise<boolean> {
    if (principal.type === 'WEB_SESSION') {
      const session = await this.ctx.repositories.webSessions.findSessionById(principal.id);
      return (
        session !== null &&
        session.revokedAt === null &&
        session.idleExpiresAt > now &&
        session.absoluteExpiresAt > now
      );
    }

    if (principal.type === 'WEB_BEARER') {
      const bearer = await this.ctx.repositories.webSessions.findBearerById(principal.id);
      if (!bearer || bearer.revokedAt !== null || bearer.expiresAt <= now) {
        return false;
      }
      const parentSession = await this.ctx.repositories.webSessions.findSessionById(
        bearer.parentSessionId
      );
      return (
        parentSession !== null &&
        parentSession.revokedAt === null &&
        parentSession.idleExpiresAt > now &&
        parentSession.absoluteExpiresAt > now
      );
    }

    return false;
  }

  async authenticateSessionCookie(
    cookieSecret: string,
    clientIp?: string,
    correlationId?: string
  ): Promise<{ session: WebSession; principal: Principal } | null> {
    const config = this.ctx.getConfig();
    if (!config || !cookieSecret) return null;

    if (clientIp && this.ctx.limiter.isLimited(`web-session-validation-failure:${clientIp}`)) {
      return null;
    }

    const candidates = computeRingCandidates(config.sessionDigestKeys, `session:${cookieSecret}`);
    let session: WebSession | null = null;
    let matchedKeyId: string | null = null;
    for (const candidate of candidates) {
      session = await this.ctx.repositories.webSessions.findSessionBySecretDigest(candidate.digest);
      if (session) {
        matchedKeyId = candidate.keyId;
        break;
      }
    }

    if (!session || session.digestKeyId !== matchedKeyId || session.revokedAt !== null) {
      if (clientIp) {
        this.ctx.limiter.check(`web-session-validation-failure:${clientIp}`);
      }
      return null;
    }

    const now = this.ctx.now();
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
      const expireReason = session.absoluteExpiresAt <= now ? 'absolute-expired' : 'idle-expired';
      await this.ctx.runTransaction(async (tx) => {
        const result = await this.ctx.repositories.webSessions.revokeSessionWithBearers(
          session.id,
          expireReason,
          now,
          tx
        );
        if (result.sessionRevoked) {
          await this.ctx.audit.log(
            {
              eventFamily: 'AUTHENTICATION',
              eventType: 'WEB_SESSION_EXPIRE',
              surface: this.ctx.getSurface(),
              operation: 'web.session.expire',
              outcomeCode: 'SUCCESS',
              decisionCode: 'ALLOW',
              reasonCode: 'SERVICE',
              authoritySources: [],
              targetType: 'SESSION',
              targetId: session.id,
              actorType: 'SERVICE',
              principalId: 'service:web-session-expiry',
              actorId: session.discordUserId,
              authKind: 'SERVICE',
              payload: { reason: expireReason },
            },
            tx
          );
        }
      });
      return null;
    }

    // Slide idle window forward without ever extending the absolute expiry deadline.
    const nextIdleExpiresAt = new Date(
      Math.min(
        now.getTime() + config.sessionIdleTtlSeconds * 1000,
        session.absoluteExpiresAt.getTime()
      )
    );
    const sanitizedIp = sanitizeClientIp(clientIp);

    await this.ctx.runTransaction(async (tx) => {
      if (matchedKeyId !== config.sessionDigestKeys.activeKeyId) {
        const activeDigest = hmacHex(config.sessionDigestKeys.activeKey, `session:${cookieSecret}`);
        await this.ctx.repositories.webSessions.updateSessionDigest(
          session.id,
          activeDigest,
          config.sessionDigestKeys.activeKeyId,
          tx
        );
      }
      await this.ctx.repositories.webSessions.touchSession(
        session.id,
        now,
        nextIdleExpiresAt,
        sanitizedIp,
        tx
      );
    });

    const refreshedSession: WebSession = {
      ...session,
      lastSeenAt: now,
      idleExpiresAt: nextIdleExpiresAt,
      lastUsedIp: sanitizedIp ?? session.lastUsedIp,
    };

    return {
      session: refreshedSession,
      principal: createWebSessionPrincipal(refreshedSession, correlationId),
    };
  }

  getSessionInfo(session: WebSession): WebSessionInfoDTO {
    const now = this.ctx.now();
    return {
      authenticated: true,
      sessionId: session.id,
      user: {
        id: session.discordUserId,
        username: session.discordUsername,
        globalName: session.discordGlobalName,
        avatar: session.discordAvatar,
      },
      createdAt: session.createdAt.toISOString(),
      lastSeenAt: session.lastSeenAt.toISOString(),
      idleExpiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
      recentAuthAt: session.recentAuthAt.toISOString(),
      recentAuthValid: this.isRecentAuthValid(session.recentAuthAt, now),
      csrfToken: this.computeCsrfToken(session),
    };
  }

  async mintWebBearer(principal: Principal, session: WebSession): Promise<MintWebBearerResult> {
    const config = this.ctx.requireConfig();
    if (principal.type !== 'WEB_SESSION' || principal.id !== session.id) {
      throw new ForbiddenError(
        'Short-lived web bearer tokens may only be minted from a web session'
      );
    }
    if (!this.ctx.limiter.check(`web-bearer-mint:${principal.subjectId}`)) {
      throw new RateLimitError('Rate limit exceeded for web bearer minting');
    }

    const now = this.ctx.now();
    const liveSession = await this.ctx.repositories.webSessions.findSessionById(session.id);
    if (
      !liveSession ||
      liveSession.revokedAt !== null ||
      liveSession.idleExpiresAt <= now ||
      liveSession.absoluteExpiresAt <= now
    ) {
      throw new UnauthorizedError('Parent web session is no longer active');
    }

    const maxExpiresMs = now.getTime() + config.webBearerMaxTtlSeconds * 1000;
    const parentRemainingMs = Math.min(
      liveSession.idleExpiresAt.getTime(),
      liveSession.absoluteExpiresAt.getTime()
    );
    const expiresAt = new Date(Math.min(maxExpiresMs, parentRemainingMs));
    const expiresIn = Math.max(1, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));

    const plaintext = `pwb_${randomBytes(32).toString('base64url')}`;
    const secretDigest = hmacHex(config.sessionDigestKeys.activeKey, `web-bearer:${plaintext}`);

    await this.ctx.runTransaction(async (tx) => {
      const created = await this.ctx.repositories.webSessions.createBearerToken(
        {
          parentSessionId: liveSession.id,
          discordUserId: liveSession.discordUserId,
          secretDigest,
          digestKeyId: config.sessionDigestKeys.activeKeyId,
          audience: WEB_BEARER_AUDIENCE,
          createdAt: now,
          expiresAt,
        },
        tx
      );

      await this.ctx.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_BEARER_MINT',
          surface: this.ctx.getSurface(),
          operation: 'web.bearer.mint',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'CREDENTIAL',
          targetId: created.id,
          actorType: 'WEB_SESSION',
          principalId: liveSession.id,
          actorId: liveSession.discordUserId,
          authKind: 'WEB_SESSION',
          payload: {
            audience: WEB_BEARER_AUDIENCE,
            expiresAt: expiresAt.toISOString(),
          },
        },
        tx
      );
    });

    return {
      token: plaintext,
      tokenType: 'Bearer',
      audience: WEB_BEARER_AUDIENCE,
      expiresAt,
      expiresIn,
    };
  }

  async validateWebBearer(
    token: string,
    clientIp?: string,
    correlationId?: string
  ): Promise<Principal | null> {
    const config = this.ctx.getConfig();
    if (!config || !token) return null;

    if (clientIp && this.ctx.limiter.isLimited(`web-bearer-validation-failure:${clientIp}`)) {
      await this.ctx.audit.log({
        eventFamily: 'AUTHENTICATION',
        eventType: 'WEB_BEARER_USE',
        surface: this.ctx.getSurface(),
        operation: 'web.bearer.validate',
        outcomeCode: 'DENIED',
        decisionCode: 'DENY',
        reasonCode: 'INVALID_AUTH',
        authoritySources: [],
        targetType: 'CREDENTIAL',
        actorType: 'SERVICE',
        principalId: 'anonymous:web-bearer',
        authKind: 'SERVICE',
        payload: { audience: WEB_BEARER_AUDIENCE, throttled: true },
      });
      return null;
    }

    const candidates = computeRingCandidates(config.sessionDigestKeys, `web-bearer:${token}`);
    let bearer = null;
    let matchedKeyId: string | null = null;
    for (const candidate of candidates) {
      bearer = await this.ctx.repositories.webSessions.findBearerBySecretDigest(candidate.digest);
      if (bearer) {
        matchedKeyId = candidate.keyId;
        break;
      }
    }

    const now = this.ctx.now();
    if (
      !bearer ||
      bearer.digestKeyId !== matchedKeyId ||
      bearer.revokedAt !== null ||
      bearer.expiresAt <= now ||
      bearer.audience !== WEB_BEARER_AUDIENCE
    ) {
      if (clientIp) {
        this.ctx.limiter.check(`web-bearer-validation-failure:${clientIp}`);
      }
      return null;
    }

    const parentSession = await this.ctx.repositories.webSessions.findSessionById(
      bearer.parentSessionId
    );
    if (
      !parentSession ||
      parentSession.revokedAt !== null ||
      parentSession.idleExpiresAt <= now ||
      parentSession.absoluteExpiresAt <= now
    ) {
      if (clientIp) {
        this.ctx.limiter.check(`web-bearer-validation-failure:${clientIp}`);
      }
      return null;
    }

    const acceptedBearer = bearer;
    await this.ctx.runTransaction(async (tx) => {
      if (matchedKeyId !== config.sessionDigestKeys.activeKeyId) {
        const activeDigest = hmacHex(config.sessionDigestKeys.activeKey, `web-bearer:${token}`);
        await this.ctx.repositories.webSessions.updateBearerDigest(
          acceptedBearer.id,
          activeDigest,
          config.sessionDigestKeys.activeKeyId,
          tx
        );
      }
      await this.ctx.repositories.webSessions.updateBearerLastUsed(acceptedBearer.id, now, tx);
      await this.ctx.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_BEARER_USE',
          surface: this.ctx.getSurface(),
          operation: 'web.bearer.validate',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'CREDENTIAL',
          targetId: acceptedBearer.id,
          actorType: 'WEB_BEARER',
          principalId: acceptedBearer.id,
          actorId: acceptedBearer.discordUserId,
          authKind: 'WEB_BEARER',
          payload: { audience: WEB_BEARER_AUDIENCE },
        },
        tx
      );
    });

    return createWebBearerPrincipal(
      { ...acceptedBearer, lastUsedAt: now },
      parentSession.recentAuthAt,
      correlationId
    );
  }

  async logout(principal: Principal, sessionId: string): Promise<void> {
    if (principal.type !== 'WEB_SESSION' || principal.id !== sessionId) {
      throw new ForbiddenError('Logout requires an active web session');
    }
    const now = this.ctx.now();
    await this.ctx.runTransaction(async (tx) => {
      const result = await this.ctx.repositories.webSessions.revokeSessionWithBearers(
        sessionId,
        'logout',
        now,
        tx
      );
      await this.ctx.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_SESSION_LOGOUT',
          surface: this.ctx.getSurface(),
          operation: 'web.session.logout',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'SESSION',
          targetId: sessionId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: { revokedBearerCount: result.revokedBearerCount },
        },
        tx
      );
    });
  }

  async listOwnSessions(
    principal: Principal,
    currentSessionId?: string
  ): Promise<WebSessionMetadata[]> {
    const decision = await hasCapability(this.ctx.repositories, principal, 'session.view-own', {
      subjectId: principal.subjectId,
    });
    if (!decision.allowed) {
      throw new ForbiddenError(decision.safeExplanation);
    }

    const sessions = await this.ctx.repositories.webSessions.listSessionsByUserId(
      principal.subjectId
    );
    const activeCurrentId =
      currentSessionId ??
      (principal.type === 'WEB_SESSION' ? principal.id : principal.parentSessionId);

    return sessions.map((session) => ({
      id: session.id,
      discordUserId: session.discordUserId,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      idleExpiresAt: session.idleExpiresAt,
      absoluteExpiresAt: session.absoluteExpiresAt,
      recentAuthAt: session.recentAuthAt,
      revokedAt: session.revokedAt,
      revokedReason: session.revokedReason,
      deviceLabel: session.deviceLabel,
      current: session.id === activeCurrentId,
    }));
  }

  async revokeOwnSession(principal: Principal, targetSessionId: string): Promise<void> {
    const decision = await hasCapability(this.ctx.repositories, principal, 'session.revoke-own', {
      subjectId: principal.subjectId,
    });
    if (!decision.allowed) {
      throw new ForbiddenError(decision.safeExplanation);
    }

    const now = this.ctx.now();
    await this.ctx.runTransaction(async (tx) => {
      const target = await this.ctx.repositories.webSessions.findSessionById(targetSessionId, tx);
      if (!target || target.discordUserId !== principal.subjectId) {
        throw new NotFoundError('Session not found');
      }

      const result = await this.ctx.repositories.webSessions.revokeSessionWithBearers(
        targetSessionId,
        'user-revoked',
        now,
        tx
      );

      await this.ctx.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_SESSION_REVOKE',
          surface: this.ctx.getSurface(),
          operation: 'web.session.revoke-own',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'SESSION',
          targetId: targetSessionId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: {
            reason: 'user-revoked',
            revokedBearerCount: result.revokedBearerCount,
          },
        },
        tx
      );
    });
  }

  async cleanupExpired(): Promise<{ attempts: number; sessions: number }> {
    const now = this.ctx.now();
    return this.ctx.runTransaction(async (tx) => {
      const attempts = await this.ctx.repositories.webSessions.pruneExpiredAttempts(now, tx);
      const sessions = await this.ctx.repositories.webSessions.pruneExpiredSessions(now, tx);
      return { attempts, sessions };
    });
  }

  async findSessionByCookieSecret(
    config: WebAuthConfig,
    cookieSecret: string
  ): Promise<WebSession | null> {
    for (const candidate of computeRingCandidates(
      config.sessionDigestKeys,
      `session:${cookieSecret}`
    )) {
      const session = await this.ctx.repositories.webSessions.findSessionBySecretDigest(
        candidate.digest
      );
      if (session && session.digestKeyId === candidate.keyId) {
        return session;
      }
    }
    return null;
  }
}
