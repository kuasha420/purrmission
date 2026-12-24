import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import {
  loadWebAuthConfig,
  type PurposeKeyRing,
  type WebAuthConfig,
} from '../../config/webAuth.js';
import { rateLimiter as defaultRateLimiter, type RateLimiter } from '../../infra/rateLimit.js';
import { correlationStorage } from '../../logging/correlationContext.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import {
  ForbiddenError,
  NotFoundError,
  OAuthCallbackError,
  OAuthIdentityMismatchError,
  OAuthNotConfiguredError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from '../errors.js';
import type {
  Principal,
  WebOAuthAttempt,
  WebOAuthPurpose,
  WebSession,
  WebSessionMetadata,
} from '../models.js';
import { hasCapability } from '../policy.js';
import {
  createWebBearerPrincipal,
  createWebSessionPrincipal,
  WEB_BEARER_AUDIENCE,
} from '../principal.js';
import type { Repositories } from '../repositories.js';

const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token';
const DISCORD_ME_URL = 'https://discord.com/api/v10/users/@me';
const DISCORD_OAUTH_FETCH_TIMEOUT_MS = 10_000;

const DISCORD_SNOWFLAKE_REGEX = /^[0-9]{17,20}$/;
const ENCODED_FORBIDDEN_REGEX = /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

const ALLOWED_RETURN_TO_PREFIXES = [
  '/projects',
  '/resources',
  '/totp',
  '/approvals',
  '/requests',
  '/audit',
  '/account',
  '/dashboard',
] as const;

export interface DiscordOAuthProfile {
  id: string;
  username: string | null;
  globalName: string | null;
  avatar: string | null;
}

export interface DiscordOAuthClient {
  exchangeCodeForIdentity(input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<DiscordOAuthProfile>;
}

const DiscordTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1).optional(),
  scope: z.string().optional(),
});

const DiscordUserResponseSchema = z.object({
  id: z.string().regex(DISCORD_SNOWFLAKE_REGEX, 'Invalid Discord snowflake'),
  username: z.string().max(128).optional(),
  global_name: z.string().max(128).nullable().optional(),
  avatar: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,128}$/)
    .nullable()
    .optional(),
});

/**
 * Default Discord OAuth2 confidential-client implementation.
 * Exchanges authorization code via application/x-www-form-urlencoded,
 * resolves `/users/@me`, validates the decimal snowflake, and immediately
 * discards Discord access/refresh tokens without storing or logging them.
 */
export class FetchDiscordOAuthClient implements DiscordOAuthClient {
  async exchangeCodeForIdentity(input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<DiscordOAuthProfile> {
    const body = new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
    });

    const tokenResponse = await fetch(DISCORD_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(DISCORD_OAUTH_FETCH_TIMEOUT_MS),
    });

    if (!tokenResponse.ok) {
      logger.warn('Discord OAuth token exchange rejected', {
        statusCode: tokenResponse.status,
      });
      throw new OAuthCallbackError();
    }

    let tokenJson: unknown;
    try {
      tokenJson = await tokenResponse.json();
    } catch {
      throw new OAuthCallbackError();
    }

    const parsedToken = DiscordTokenResponseSchema.safeParse(tokenJson);
    if (!parsedToken.success) {
      throw new OAuthCallbackError();
    }

    // Use the access token strictly in-memory for identity resolution, then discard it.
    const accessToken = parsedToken.data.access_token;

    const userResponse = await fetch(DISCORD_ME_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(DISCORD_OAUTH_FETCH_TIMEOUT_MS),
    });

    if (!userResponse.ok) {
      logger.warn('Discord OAuth identity fetch rejected', {
        statusCode: userResponse.status,
      });
      throw new OAuthCallbackError();
    }

    let userJson: unknown;
    try {
      userJson = await userResponse.json();
    } catch {
      throw new OAuthCallbackError();
    }

    const parsedUser = DiscordUserResponseSchema.safeParse(userJson);
    if (!parsedUser.success) {
      logger.warn('Discord OAuth identity payload failed snowflake validation');
      throw new OAuthCallbackError();
    }

    return {
      id: parsedUser.data.id,
      username: parsedUser.data.username ? parsedUser.data.username.slice(0, 64) : null,
      globalName: parsedUser.data.global_name ? parsedUser.data.global_name.slice(0, 64) : null,
      avatar: parsedUser.data.avatar ?? null,
    };
  }
}

/**
 * Normalizes and validates a local `returnTo` path once (KB §7.3).
 *
 * Rejects protocol-relative (`//`), backslashes (`\`), schemes, control chars,
 * dot segments, and non-allowlisted paths to prevent open redirects.
 */
export function normalizeReturnTo(raw?: string): string {
  if (raw === undefined || raw === '') {
    return '/';
  }
  if (raw.length > 512) {
    throw new ValidationError('Invalid returnTo path');
  }
  if (hasControlChar(raw) || raw.includes('\\') || ENCODED_FORBIDDEN_REGEX.test(raw)) {
    throw new ValidationError('Invalid returnTo path');
  }
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    throw new ValidationError('returnTo must be a single-slash local path');
  }

  // Reject scheme injection or host-like syntax before path normalization
  const pathBeforeQuery = raw.split(/[?#]/, 1)[0];
  if (pathBeforeQuery.includes(':')) {
    throw new ValidationError('returnTo must not contain a URL scheme');
  }
  const rawSegments = pathBeforeQuery.split('/');
  if (rawSegments.some((segment) => segment === '..' || segment === '.')) {
    throw new ValidationError('returnTo must not contain dot segments');
  }

  let parsed: URL;
  try {
    parsed = new URL(raw, 'https://purrmission.invalid');
  } catch {
    throw new ValidationError('Invalid returnTo URL');
  }

  if (
    parsed.origin !== 'https://purrmission.invalid' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    throw new ValidationError('returnTo must resolve to a local dashboard route');
  }

  const normalizedPath = parsed.pathname;
  if (!normalizedPath.startsWith('/') || normalizedPath.startsWith('//')) {
    throw new ValidationError('returnTo must begin with a single slash');
  }

  // Decode pathname to reject encoded slashes/backslashes/control chars
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(normalizedPath);
  } catch {
    throw new ValidationError('returnTo contains invalid URL encoding');
  }
  if (
    hasControlChar(decodedPath) ||
    decodedPath.includes('\\') ||
    decodedPath.startsWith('//') ||
    decodedPath.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new ValidationError('Invalid returnTo path');
  }

  const isAllowed =
    normalizedPath === '/' ||
    ALLOWED_RETURN_TO_PREFIXES.some(
      (prefix) => normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)
    );
  if (!isAllowed) {
    throw new ValidationError('returnTo must target an allowlisted dashboard route');
  }

  return `${normalizedPath}${parsed.search}`;
}

function hmacHex(key: Buffer, domainInput: string): string {
  return createHmac('sha256', key).update(domainInput).digest('hex');
}

function hmacBase64Url(key: Buffer, domainInput: string): string {
  return createHmac('sha256', key).update(domainInput).digest('base64url');
}

function computeRingCandidates(
  ring: PurposeKeyRing,
  domainInput: string
): Array<{ keyId: string; digest: string }> {
  const candidates: Array<{ keyId: string; digest: string }> = [
    { keyId: ring.activeKeyId, digest: hmacHex(ring.activeKey, domainInput) },
  ];
  for (const [keyId, key] of ring.keys.entries()) {
    if (keyId === ring.activeKeyId) continue;
    candidates.push({ keyId, digest: hmacHex(key, domainInput) });
  }
  return candidates;
}

function sanitizeDeviceLabel(userAgent?: string): string | null {
  if (!userAgent) return null;
  const cleaned = stripControlChars(userAgent).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

function sanitizeClientIp(ip?: string): string | null {
  if (!ip) return null;
  const cleaned = stripControlChars(ip).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 64);
}

export interface WebSessionInfoDTO {
  authenticated: true;
  sessionId: string;
  user: {
    id: string;
    username: string | null;
    globalName: string | null;
    avatar: string | null;
  };
  createdAt: string;
  lastSeenAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  recentAuthAt: string;
  recentAuthValid: boolean;
  csrfToken: string;
}

export interface StartOAuthLoginResult {
  authorizeUrl: string;
  attemptCookieSecret: string;
  attemptCookieMaxAgeSeconds: number;
}

export interface HandleOAuthCallbackResult {
  session: WebSession;
  sessionSecret: string;
  returnTo: string;
  redirectUrl: string;
}

export interface MintWebBearerResult {
  token: string;
  tokenType: 'Bearer';
  audience: typeof WEB_BEARER_AUDIENCE;
  expiresAt: Date;
  expiresIn: number;
}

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

  /**
   * Computes a reproducible, session-bound CSRF token without rotating on reads.
   */
  computeCsrfToken(session: Pick<WebSession, 'id' | 'csrfVersion'>): string {
    const config = this.requireConfig();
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
    const config = this.requireConfig();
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

  isRecentAuthValid(recentAuthAt: Date, now = this.nowFn()): boolean {
    const config = this.getConfig();
    const windowMs = (config?.recentAuthWindowSeconds ?? 300) * 1000;
    const elapsedMs = now.getTime() - recentAuthAt.getTime();
    return elapsedMs >= 0 && elapsedMs <= windowMs;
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
      preAuthSession = await this.findSessionByCookieSecret(config, input.existingSessionCookie);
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

  /**
   * Lightweight read-only liveness check for long-lived streams (e.g. SSE).
   * Verifies that a WEB_SESSION or WEB_BEARER (and its parent session) is still
   * unrevoked and unexpired without mutating lastSeenAt or emitting audit writes.
   */
  async isPrincipalActive(principal: Principal, now = this.nowFn()): Promise<boolean> {
    if (principal.type === 'WEB_SESSION') {
      const session = await this.repositories.webSessions.findSessionById(principal.id);
      return (
        session !== null &&
        session.revokedAt === null &&
        session.idleExpiresAt > now &&
        session.absoluteExpiresAt > now
      );
    }

    if (principal.type === 'WEB_BEARER') {
      const bearer = await this.repositories.webSessions.findBearerById(principal.id);
      if (!bearer || bearer.revokedAt !== null || bearer.expiresAt <= now) {
        return false;
      }
      const parentSession = await this.repositories.webSessions.findSessionById(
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
    const config = this.getConfig();
    if (!config || !cookieSecret) return null;

    if (clientIp && this.limiter.isLimited(`web-session-validation-failure:${clientIp}`)) {
      return null;
    }

    const candidates = computeRingCandidates(config.sessionDigestKeys, `session:${cookieSecret}`);
    let session: WebSession | null = null;
    let matchedKeyId: string | null = null;
    for (const candidate of candidates) {
      session = await this.repositories.webSessions.findSessionBySecretDigest(candidate.digest);
      if (session) {
        matchedKeyId = candidate.keyId;
        break;
      }
    }

    if (!session || session.digestKeyId !== matchedKeyId || session.revokedAt !== null) {
      if (clientIp) {
        this.limiter.check(`web-session-validation-failure:${clientIp}`);
      }
      return null;
    }

    const now = this.nowFn();
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
      const expireReason = session.absoluteExpiresAt <= now ? 'absolute-expired' : 'idle-expired';
      await this.runTransaction(async (tx) => {
        const result = await this.repositories.webSessions.revokeSessionWithBearers(
          session.id,
          expireReason,
          now,
          tx
        );
        if (result.sessionRevoked) {
          await this.audit.log(
            {
              eventFamily: 'AUTHENTICATION',
              eventType: 'WEB_SESSION_EXPIRE',
              surface: this.surface,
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

    await this.runTransaction(async (tx) => {
      if (matchedKeyId !== config.sessionDigestKeys.activeKeyId) {
        const activeDigest = hmacHex(config.sessionDigestKeys.activeKey, `session:${cookieSecret}`);
        await this.repositories.webSessions.updateSessionDigest(
          session.id,
          activeDigest,
          config.sessionDigestKeys.activeKeyId,
          tx
        );
      }
      await this.repositories.webSessions.touchSession(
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
    const now = this.nowFn();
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
    const config = this.requireConfig();
    if (principal.type !== 'WEB_SESSION' || principal.id !== session.id) {
      throw new ForbiddenError(
        'Short-lived web bearer tokens may only be minted from a web session'
      );
    }
    if (!this.limiter.check(`web-bearer-mint:${principal.subjectId}`)) {
      throw new RateLimitError('Rate limit exceeded for web bearer minting');
    }

    const now = this.nowFn();
    const liveSession = await this.repositories.webSessions.findSessionById(session.id);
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

    await this.runTransaction(async (tx) => {
      const created = await this.repositories.webSessions.createBearerToken(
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

      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_BEARER_MINT',
          surface: this.surface,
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
    const config = this.getConfig();
    if (!config || !token) return null;

    if (clientIp && this.limiter.isLimited(`web-bearer-validation-failure:${clientIp}`)) {
      await this.audit.log({
        eventFamily: 'AUTHENTICATION',
        eventType: 'WEB_BEARER_USE',
        surface: this.surface,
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
      bearer = await this.repositories.webSessions.findBearerBySecretDigest(candidate.digest);
      if (bearer) {
        matchedKeyId = candidate.keyId;
        break;
      }
    }

    const now = this.nowFn();
    if (
      !bearer ||
      bearer.digestKeyId !== matchedKeyId ||
      bearer.revokedAt !== null ||
      bearer.expiresAt <= now ||
      bearer.audience !== WEB_BEARER_AUDIENCE
    ) {
      if (clientIp) {
        this.limiter.check(`web-bearer-validation-failure:${clientIp}`);
      }
      return null;
    }

    const parentSession = await this.repositories.webSessions.findSessionById(
      bearer.parentSessionId
    );
    if (
      !parentSession ||
      parentSession.revokedAt !== null ||
      parentSession.idleExpiresAt <= now ||
      parentSession.absoluteExpiresAt <= now
    ) {
      if (clientIp) {
        this.limiter.check(`web-bearer-validation-failure:${clientIp}`);
      }
      return null;
    }

    const acceptedBearer = bearer;
    await this.runTransaction(async (tx) => {
      if (matchedKeyId !== config.sessionDigestKeys.activeKeyId) {
        const activeDigest = hmacHex(config.sessionDigestKeys.activeKey, `web-bearer:${token}`);
        await this.repositories.webSessions.updateBearerDigest(
          acceptedBearer.id,
          activeDigest,
          config.sessionDigestKeys.activeKeyId,
          tx
        );
      }
      await this.repositories.webSessions.updateBearerLastUsed(acceptedBearer.id, now, tx);
      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_BEARER_USE',
          surface: this.surface,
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
    const now = this.nowFn();
    await this.runTransaction(async (tx) => {
      const result = await this.repositories.webSessions.revokeSessionWithBearers(
        sessionId,
        'logout',
        now,
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_SESSION_LOGOUT',
          surface: this.surface,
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
    const decision = await hasCapability(this.repositories, principal, 'session.view-own', {
      subjectId: principal.subjectId,
    });
    if (!decision.allowed) {
      throw new ForbiddenError(decision.safeExplanation);
    }

    const sessions = await this.repositories.webSessions.listSessionsByUserId(principal.subjectId);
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
    const decision = await hasCapability(this.repositories, principal, 'session.revoke-own', {
      subjectId: principal.subjectId,
    });
    if (!decision.allowed) {
      throw new ForbiddenError(decision.safeExplanation);
    }

    const now = this.nowFn();
    await this.runTransaction(async (tx) => {
      const target = await this.repositories.webSessions.findSessionById(targetSessionId, tx);
      if (!target || target.discordUserId !== principal.subjectId) {
        throw new NotFoundError('Session not found');
      }

      const result = await this.repositories.webSessions.revokeSessionWithBearers(
        targetSessionId,
        'user-revoked',
        now,
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'AUTHENTICATION',
          eventType: 'WEB_SESSION_REVOKE',
          surface: this.surface,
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
    const now = this.nowFn();
    return this.runTransaction(async (tx) => {
      const attempts = await this.repositories.webSessions.pruneExpiredAttempts(now, tx);
      const sessions = await this.repositories.webSessions.pruneExpiredSessions(now, tx);
      return { attempts, sessions };
    });
  }

  private async findSessionByCookieSecret(
    config: WebAuthConfig,
    cookieSecret: string
  ): Promise<WebSession | null> {
    for (const candidate of computeRingCandidates(
      config.sessionDigestKeys,
      `session:${cookieSecret}`
    )) {
      const session = await this.repositories.webSessions.findSessionBySecretDigest(
        candidate.digest
      );
      if (session && session.digestKeyId === candidate.keyId) {
        return session;
      }
    }
    return null;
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
