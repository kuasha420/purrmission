import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';

import { loadWebAuthConfig, type WebAuthConfig } from '../../config/webAuth.js';
import { rateLimiter as defaultRateLimiter, type RateLimiter } from '../../infra/rateLimit.js';
import { correlationStorage } from '../../logging/correlationContext.js';
import { AuditService } from '../audit.js';
import {
  OAuthCallbackError,
  OAuthIdentityMismatchError,
  OAuthNotConfiguredError,
  RateLimitError,
  UnauthorizedError,
} from '../errors.js';
import type {
  Principal,
  WebOAuthAttempt,
  WebOAuthPurpose,
  WebSession,
  WebSessionMetadata,
} from '../models.js';
import type { Repositories } from '../repositories.js';
import {
  computeRingCandidates,
  DISCORD_AUTHORIZE_URL,
  DISCORD_SNOWFLAKE_REGEX,
  FetchDiscordOAuthClient,
  hmacHex,
  normalizeReturnTo,
  sanitizeClientIp,
  sanitizeDeviceLabel,
  type DiscordOAuthClient,
  type DiscordOAuthProfile,
  type HandleOAuthCallbackResult,
  type MintWebBearerResult,
  type StartOAuthLoginResult,
  type WebSessionInfoDTO,
} from './web-auth.helpers.js';
import { WebAuthSessionManager } from './web-auth-sessions.js';

export {
  FetchDiscordOAuthClient,
  normalizeReturnTo,
  type DiscordOAuthClient,
  type DiscordOAuthProfile,
  type HandleOAuthCallbackResult,
  type MintWebBearerResult,
  type StartOAuthLoginResult,
  type WebSessionInfoDTO,
};

export interface WebAuthServiceOptions {
  repositories: Repositories;
  audit: AuditService;
  rateLimiter?: RateLimiter;
  config?: WebAuthConfig | null;
  discordOAuthClient?: DiscordOAuthClient;
  now?: () => Date;
}

export class WebAuthService {
  private readonly repositories: Repositories;
  private readonly audit: AuditService;
  private readonly limiter: RateLimiter;
  private readonly explicitConfig?: WebAuthConfig | null;
  private readonly discordClient: DiscordOAuthClient;
  private readonly nowFn: () => Date;
  private readonly sessions: WebAuthSessionManager;

  constructor(options: WebAuthServiceOptions) {
    if (!options.audit) {
      throw new TypeError('WebAuthService requires an audit dependency.');
    }
    this.repositories = options.repositories;
    this.audit = options.audit;
    this.limiter = options.rateLimiter ?? defaultRateLimiter;
    this.explicitConfig = options.config;
    this.discordClient = options.discordOAuthClient ?? new FetchDiscordOAuthClient();
    this.nowFn = options.now ?? (() => new Date());
    this.sessions = new WebAuthSessionManager({
      repositories: this.repositories,
      audit: this.audit,
      limiter: this.limiter,
      getConfig: () => this.getConfig(),
      requireConfig: () => this.requireConfig(),
      now: () => this.nowFn(),
      getSurface: () => this.surface,
      runTransaction: (callback) => this.runTransaction(callback),
    });
  }

  private get surface() {
    return correlationStorage.getStore()?.surface ?? ('WEB' as const);
  }

  private runTransaction<T>(callback: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.repositories.transaction(callback);
  }

  getConfig(): WebAuthConfig | null {
    if (this.explicitConfig !== undefined) {
      return this.explicitConfig;
    }
    return loadWebAuthConfig();
  }

  isEnabled(): boolean {
    return this.getConfig() !== null;
  }

  requireConfig(): WebAuthConfig {
    const config = this.getConfig();
    if (!config) {
      throw new OAuthNotConfiguredError();
    }
    return config;
  }

  computeCsrfToken(session: Pick<WebSession, 'id' | 'csrfVersion'>): string {
    return this.sessions.computeCsrfToken(session);
  }

  verifyCsrfToken(session: Pick<WebSession, 'id' | 'csrfVersion'>, presented: string): boolean {
    return this.sessions.verifyCsrfToken(session, presented);
  }

  isRecentAuthValid(recentAuthAt: Date, now = this.nowFn()): boolean {
    return this.sessions.isRecentAuthValid(recentAuthAt, now);
  }

  async startOAuthLogin(input: {
    returnTo?: string;
    purpose?: WebOAuthPurpose;
    currentSession?: WebSession | null;
    clientIp?: string;
  }): Promise<StartOAuthLoginResult> {
    const config = this.requireConfig();
    if (input.clientIp && !this.limiter.check(`web-oauth-login:${input.clientIp}`)) {
      throw new RateLimitError('Rate limit exceeded for OAuth login initiation');
    }

    const purpose: WebOAuthPurpose = input.purpose ?? 'login';
    if (purpose === 'recent-auth' && !input.currentSession) {
      throw new UnauthorizedError('Recent authentication requires an active web session');
    }

    const safeReturnTo = normalizeReturnTo(input.returnTo);
    const state = randomBytes(32).toString('base64url');
    const attemptCookieSecret = randomBytes(32).toString('base64url');
    const now = this.nowFn();
    const expiresAt = new Date(now.getTime() + config.oauthAttemptTtlSeconds * 1000);

    const stateDigest = hmacHex(config.oauthAttemptKeys.activeKey, `state:${state}`);
    const attemptCookieDigest = hmacHex(
      config.oauthAttemptKeys.activeKey,
      `attempt:${attemptCookieSecret}`
    );

    await this.runTransaction(async (tx) => {
      const attempt = await this.repositories.webSessions.createAttempt(
        {
          stateDigest,
          attemptCookieDigest,
          digestKeyId: config.oauthAttemptKeys.activeKeyId,
          purpose,
          initiatingSessionId:
            purpose === 'recent-auth' ? (input.currentSession?.id ?? null) : null,
          initiatingUserId:
            purpose === 'recent-auth' ? (input.currentSession?.discordUserId ?? null) : null,
          returnTo: safeReturnTo,
          createdAt: now,
          expiresAt,
        },
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_OAUTH_START',
          surface: this.surface,
          operation: 'web.oauth.login',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: input.currentSession ? 'AUTHENTICATED_SUBJECT' : 'SERVICE',
          authoritySources: input.currentSession ? ['AUTHENTICATED_SUBJECT'] : [],
          targetType: 'SESSION',
          targetId: attempt.id,
          actorType: input.currentSession ? 'WEB_SESSION' : 'SERVICE',
          principalId: input.currentSession ? input.currentSession.id : 'anonymous:web-oauth',
          actorId: input.currentSession?.discordUserId ?? null,
          authKind: input.currentSession ? 'WEB_SESSION' : 'SERVICE',
          payload: { purpose },
        },
        tx
      );
    });

    const authorizeUrl = new URL(DISCORD_AUTHORIZE_URL);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', config.discordClientId);
    authorizeUrl.searchParams.set('redirect_uri', config.discordOAuthRedirectUri);
    authorizeUrl.searchParams.set('scope', 'identify');
    authorizeUrl.searchParams.set('state', state);

    return {
      authorizeUrl: authorizeUrl.toString(),
      attemptCookieSecret,
      attemptCookieMaxAgeSeconds: config.oauthAttemptTtlSeconds,
    };
  }

  async handleOAuthCallback(input: {
    code?: string;
    state?: string;
    oauthError?: string;
    attemptCookieSecret?: string;
    existingSessionCookie?: string;
    clientIp?: string;
    userAgent?: string;
  }): Promise<HandleOAuthCallbackResult> {
    const config = this.requireConfig();
    if (input.clientIp && !this.limiter.check(`web-oauth-callback:${input.clientIp}`)) {
      throw new RateLimitError('Rate limit exceeded for OAuth callback');
    }

    const now = this.nowFn();

    if (input.oauthError) {
      await this.auditOAuthFailure('login', 'provider_error');
      throw new OAuthCallbackError();
    }

    if (!input.code || !input.state || !input.attemptCookieSecret) {
      await this.auditOAuthFailure('login', 'missing_parameters');
      throw new OAuthCallbackError();
    }

    // Atomically verify and consume BOTH state + attempt cookie binding BEFORE calling Discord.
    const stateCandidates = computeRingCandidates(config.oauthAttemptKeys, `state:${input.state}`);
    const attemptCandidates = computeRingCandidates(
      config.oauthAttemptKeys,
      `attempt:${input.attemptCookieSecret}`
    );

    let consumedAttempt: WebOAuthAttempt | null = null;
    for (let i = 0; i < stateCandidates.length; i++) {
      const stateCandidate = stateCandidates[i];
      const attemptCandidate = attemptCandidates[i];
      consumedAttempt = await this.repositories.webSessions.consumeAttemptAtomically(
        stateCandidate.digest,
        attemptCandidate.digest,
        now
      );
      if (consumedAttempt) break;
    }

    if (!consumedAttempt) {
      // Inspect read-only by stateDigest to accurately classify replay vs expiry vs mismatch.
      let existingAttempt: WebOAuthAttempt | null = null;
      for (const stateCandidate of stateCandidates) {
        existingAttempt = await this.repositories.webSessions.findAttemptByStateDigest(
          stateCandidate.digest
        );
        if (existingAttempt) break;
      }

      if (existingAttempt?.consumedAt !== null && existingAttempt !== null) {
        await this.audit.log({
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_OAUTH_REPLAY',
          surface: this.surface,
          operation: 'web.oauth.callback',
          outcomeCode: 'DENIED',
          decisionCode: 'DENY',
          reasonCode: 'INVALID_AUTH',
          authoritySources: [],
          targetType: 'SESSION',
          targetId: existingAttempt.id,
          actorType: 'SERVICE',
          principalId: 'anonymous:web-oauth',
          authKind: 'SERVICE',
          payload: { purpose: existingAttempt.purpose, reason: 'state_replay' },
        });
      } else if (existingAttempt && existingAttempt.expiresAt <= now) {
        await this.auditOAuthFailure(
          existingAttempt.purpose,
          'attempt_expired',
          existingAttempt.id
        );
      } else if (existingAttempt) {
        await this.auditOAuthFailure(
          existingAttempt.purpose,
          'cookie_mismatch',
          existingAttempt.id
        );
      } else {
        await this.auditOAuthFailure('login', 'unknown_state');
      }

      throw new OAuthCallbackError();
    }

    // Exchange authorization code for validated Discord snowflake identity.
    let profile: DiscordOAuthProfile;
    try {
      profile = await this.discordClient.exchangeCodeForIdentity({
        code: input.code,
        clientId: config.discordClientId,
        clientSecret: config.discordClientSecret,
        redirectUri: config.discordOAuthRedirectUri,
      });
    } catch {
      await this.auditOAuthFailure(
        consumedAttempt.purpose,
        'code_exchange_failed',
        consumedAttempt.id
      );
      throw new OAuthCallbackError();
    }

    if (!DISCORD_SNOWFLAKE_REGEX.test(profile.id)) {
      await this.auditOAuthFailure(
        consumedAttempt.purpose,
        'invalid_snowflake',
        consumedAttempt.id
      );
      throw new OAuthCallbackError();
    }

    const deviceLabel = sanitizeDeviceLabel(input.userAgent);
    const lastUsedIp = sanitizeClientIp(input.clientIp);

    if (consumedAttempt.purpose === 'recent-auth') {
      if (!consumedAttempt.initiatingSessionId || !consumedAttempt.initiatingUserId) {
        await this.auditOAuthFailure(
          'recent-auth',
          'missing_initiating_session',
          consumedAttempt.id
        );
        throw new OAuthCallbackError();
      }

      const initiatingSession = await this.repositories.webSessions.findSessionById(
        consumedAttempt.initiatingSessionId
      );
      if (
        !initiatingSession ||
        initiatingSession.revokedAt !== null ||
        initiatingSession.idleExpiresAt <= now ||
        initiatingSession.absoluteExpiresAt <= now
      ) {
        await this.auditOAuthFailure(
          'recent-auth',
          'initiating_session_inactive',
          consumedAttempt.initiatingSessionId
        );
        throw new OAuthCallbackError();
      }

      if (profile.id !== consumedAttempt.initiatingUserId) {
        await this.audit.log({
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_OAUTH_FAILURE',
          surface: this.surface,
          operation: 'web.oauth.callback',
          outcomeCode: 'DENIED',
          decisionCode: 'DENY',
          reasonCode: 'AUTH_SUBJECT_MISMATCH',
          authoritySources: [],
          targetType: 'SESSION',
          targetId: initiatingSession.id,
          actorType: 'WEB_SESSION',
          principalId: initiatingSession.id,
          actorId: initiatingSession.discordUserId,
          authKind: 'WEB_SESSION',
          payload: { purpose: 'recent-auth', reason: 'identity_mismatch' },
        });
        throw new OAuthIdentityMismatchError();
      }

      const sessionSecret = randomBytes(32).toString('base64url');
      const secretDigest = hmacHex(config.sessionDigestKeys.activeKey, `session:${sessionSecret}`);
      // Preserve absolute deadline so recent-auth rotation never extends absolute expiry (KB §7.4)
      const absoluteExpiresAt = new Date(
        Math.min(
          initiatingSession.absoluteExpiresAt.getTime(),
          now.getTime() + config.sessionAbsoluteTtlSeconds * 1000
        )
      );
      const idleExpiresAt = new Date(
        Math.min(now.getTime() + config.sessionIdleTtlSeconds * 1000, absoluteExpiresAt.getTime())
      );

      let rotatedSession: WebSession;
      try {
        rotatedSession = await this.runTransaction(async (tx) => {
          const revoked = await this.repositories.webSessions.revokeSessionWithBearers(
            initiatingSession.id,
            'rotated-recent-auth',
            now,
            tx
          );
          if (!revoked.sessionRevoked) {
            throw new OAuthCallbackError();
          }

          const created = await this.repositories.webSessions.createSession(
            {
              discordUserId: profile.id,
              discordUsername: profile.username,
              discordGlobalName: profile.globalName,
              discordAvatar: profile.avatar,
              secretDigest,
              digestKeyId: config.sessionDigestKeys.activeKeyId,
              csrfVersion: initiatingSession.csrfVersion + 1,
              createdAt: now,
              lastSeenAt: now,
              idleExpiresAt,
              absoluteExpiresAt,
              recentAuthAt: now,
              deviceLabel: deviceLabel ?? initiatingSession.deviceLabel,
              lastUsedIp: lastUsedIp ?? initiatingSession.lastUsedIp,
            },
            tx
          );

          await this.audit.log(
            {
              eventFamily: 'AUTHENTICATION',
              eventType: 'WEB_SESSION_ROTATE',
              surface: this.surface,
              operation: 'web.session.rotate',
              outcomeCode: 'SUCCESS',
              decisionCode: 'ALLOW',
              reasonCode: 'AUTHENTICATED_SUBJECT',
              authoritySources: ['AUTHENTICATED_SUBJECT'],
              targetType: 'SESSION',
              targetId: created.id,
              actorType: 'WEB_SESSION',
              principalId: created.id,
              actorId: created.discordUserId,
              authKind: 'WEB_SESSION',
              payload: { purpose: 'recent-auth', rotatedFromSessionId: initiatingSession.id },
            },
            tx
          );

          await this.audit.log(
            {
              eventFamily: 'AUTHENTICATION',
              eventType: 'WEB_OAUTH_SUCCESS',
              surface: this.surface,
              operation: 'web.oauth.callback',
              outcomeCode: 'SUCCESS',
              decisionCode: 'ALLOW',
              reasonCode: 'AUTHENTICATED_SUBJECT',
              authoritySources: ['AUTHENTICATED_SUBJECT'],
              targetType: 'SESSION',
              targetId: created.id,
              actorType: 'WEB_SESSION',
              principalId: created.id,
              actorId: created.discordUserId,
              authKind: 'WEB_SESSION',
              payload: { purpose: 'recent-auth', rotatedFromSessionId: initiatingSession.id },
            },
            tx
          );

          return created;
        });
      } catch (err: unknown) {
        if (err instanceof OAuthCallbackError) {
          await this.auditOAuthFailure(
            'recent-auth',
            'initiating_session_inactive',
            initiatingSession.id
          );
        }
        throw err;
      }

      return {
        session: rotatedSession,
        sessionSecret,
        returnTo: consumedAttempt.returnTo,
        redirectUrl: new URL(consumedAttempt.returnTo, config.webOrigin).toString(),
      };
    }

    // Standard login: rotate any pre-auth session ID if present.
    let preAuthSession: WebSession | null = null;
    if (input.existingSessionCookie) {
      preAuthSession = await this.sessions.findSessionByCookieSecret(
        config,
        input.existingSessionCookie
      );
    }

    const sessionSecret = randomBytes(32).toString('base64url');
    const secretDigest = hmacHex(config.sessionDigestKeys.activeKey, `session:${sessionSecret}`);
    const absoluteExpiresAt = new Date(now.getTime() + config.sessionAbsoluteTtlSeconds * 1000);
    const idleExpiresAt = new Date(
      Math.min(now.getTime() + config.sessionIdleTtlSeconds * 1000, absoluteExpiresAt.getTime())
    );

    const newSession = await this.runTransaction(async (tx) => {
      if (preAuthSession && !preAuthSession.revokedAt) {
        await this.repositories.webSessions.revokeSessionWithBearers(
          preAuthSession.id,
          'rotated-login',
          now,
          tx
        );
      }

      const created = await this.repositories.webSessions.createSession(
        {
          discordUserId: profile.id,
          discordUsername: profile.username,
          discordGlobalName: profile.globalName,
          discordAvatar: profile.avatar,
          secretDigest,
          digestKeyId: config.sessionDigestKeys.activeKeyId,
          csrfVersion: preAuthSession ? preAuthSession.csrfVersion + 1 : 1,
          createdAt: now,
          lastSeenAt: now,
          idleExpiresAt,
          absoluteExpiresAt,
          recentAuthAt: now,
          deviceLabel,
          lastUsedIp,
        },
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: preAuthSession ? 'WEB_SESSION_ROTATE' : 'WEB_SESSION_CREATE',
          surface: this.surface,
          operation: preAuthSession ? 'web.session.rotate' : 'web.session.create',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'SESSION',
          targetId: created.id,
          actorType: 'WEB_SESSION',
          principalId: created.id,
          actorId: created.discordUserId,
          authKind: 'WEB_SESSION',
          payload: preAuthSession
            ? { purpose: 'login', rotatedFromSessionId: preAuthSession.id }
            : { purpose: 'login' },
        },
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_OAUTH_SUCCESS',
          surface: this.surface,
          operation: 'web.oauth.callback',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'SESSION',
          targetId: created.id,
          actorType: 'WEB_SESSION',
          principalId: created.id,
          actorId: created.discordUserId,
          authKind: 'WEB_SESSION',
          payload: preAuthSession
            ? { purpose: 'login', rotatedFromSessionId: preAuthSession.id }
            : { purpose: 'login' },
        },
        tx
      );

      return created;
    });

    return {
      session: newSession,
      sessionSecret,
      returnTo: consumedAttempt.returnTo,
      redirectUrl: new URL(consumedAttempt.returnTo, config.webOrigin).toString(),
    };
  }

  isPrincipalActive(principal: Principal, now = this.nowFn()): Promise<boolean> {
    return this.sessions.isPrincipalActive(principal, now);
  }

  authenticateSessionCookie(
    cookieSecret: string,
    clientIp?: string,
    correlationId?: string
  ): Promise<{ session: WebSession; principal: Principal } | null> {
    return this.sessions.authenticateSessionCookie(cookieSecret, clientIp, correlationId);
  }

  getSessionInfo(session: WebSession): WebSessionInfoDTO {
    return this.sessions.getSessionInfo(session);
  }

  mintWebBearer(principal: Principal, session: WebSession): Promise<MintWebBearerResult> {
    return this.sessions.mintWebBearer(principal, session);
  }

  validateWebBearer(
    token: string,
    clientIp?: string,
    correlationId?: string
  ): Promise<Principal | null> {
    return this.sessions.validateWebBearer(token, clientIp, correlationId);
  }

  logout(principal: Principal, sessionId: string): Promise<void> {
    return this.sessions.logout(principal, sessionId);
  }

  listOwnSessions(principal: Principal, currentSessionId?: string): Promise<WebSessionMetadata[]> {
    return this.sessions.listOwnSessions(principal, currentSessionId);
  }

  revokeOwnSession(principal: Principal, targetSessionId: string): Promise<void> {
    return this.sessions.revokeOwnSession(principal, targetSessionId);
  }

  cleanupExpired(): Promise<{ attempts: number; sessions: number }> {
    return this.sessions.cleanupExpired();
  }

  private async auditOAuthFailure(
    purpose: WebOAuthPurpose,
    reason: string,
    targetId?: string
  ): Promise<void> {
    await this.audit.log({
      eventFamily: 'AUTHENTICATION',
      eventType: 'WEB_OAUTH_FAILURE',
      surface: this.surface,
      operation: 'web.oauth.callback',
      outcomeCode: 'DENIED',
      decisionCode: 'DENY',
      reasonCode: 'INVALID_AUTH',
      authoritySources: [],
      targetType: 'SESSION',
      targetId: targetId ?? null,
      actorType: 'SERVICE',
      principalId: 'anonymous:web-oauth',
      authKind: 'SERVICE',
      payload: { purpose, reason },
    });
  }
}
