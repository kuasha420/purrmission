import { createHmac } from 'node:crypto';
import { z } from 'zod';

import type { PurposeKeyRing } from '../../config/webAuth.js';
import { logger } from '../../logging/logger.js';
import { OAuthCallbackError, ValidationError } from '../errors.js';
import type { WebSession } from '../models.js';
import type { WEB_BEARER_AUDIENCE } from '../principal.js';

export const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
export const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token';
export const DISCORD_ME_URL = 'https://discord.com/api/v10/users/@me';
export const DISCORD_OAUTH_FETCH_TIMEOUT_MS = 10_000;

export const DISCORD_SNOWFLAKE_REGEX = /^[0-9]{17,20}$/;
const ENCODED_FORBIDDEN_REGEX = /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i;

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

export function hmacHex(key: Buffer, domainInput: string): string {
  return createHmac('sha256', key).update(domainInput).digest('hex');
}

export function hmacBase64Url(key: Buffer, domainInput: string): string {
  return createHmac('sha256', key).update(domainInput).digest('base64url');
}

export function computeRingCandidates(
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

export function sanitizeDeviceLabel(userAgent?: string): string | null {
  if (!userAgent) return null;
  const cleaned = stripControlChars(userAgent).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

export function sanitizeClientIp(ip?: string): string | null {
  if (!ip) return null;
  const cleaned = stripControlChars(ip).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 64);
}
