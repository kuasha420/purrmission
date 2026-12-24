import { z } from 'zod';

const hex64Regex = /^[0-9a-fA-F]{64}$/;
const keyIdRegex = /^[A-Za-z0-9._:-]{1,64}$/;

const keySchema = z.string().regex(hex64Regex, 'Must be a 64-character hexadecimal string');
const keyIdSchema = z.string().regex(keyIdRegex, 'Invalid key ID format');

export const PROD_SESSION_COOKIE_NAME = '__Host-purrmission_session';
export const DEV_SESSION_COOKIE_NAME = 'purrmission_dev_session';
export const PROD_OAUTH_COOKIE_NAME = '__Host-purrmission_oauth';
export const DEV_OAUTH_COOKIE_NAME = 'purrmission_dev_oauth';

export const DEFAULT_WEB_SESSION_IDLE_TTL_SECONDS = 30 * 60; // 30 minutes
export const DEFAULT_WEB_SESSION_ABSOLUTE_TTL_SECONDS = 12 * 60 * 60; // 12 hours
export const DEFAULT_WEB_OAUTH_ATTEMPT_TTL_SECONDS = 10 * 60; // 10 minutes
export const MAX_WEB_BEARER_TTL_SECONDS = 5 * 60; // 5 minutes
export const RECENT_AUTH_WINDOW_SECONDS = 5 * 60; // 5 minutes

export interface PurposeKeyRing {
  activeKeyId: string;
  activeKey: Buffer;
  /** All verification keys keyed by ID; always includes activeKeyId. */
  keys: ReadonlyMap<string, Buffer>;
}

export interface WebAuthConfig {
  discordClientId: string;
  discordClientSecret: string;
  discordOAuthRedirectUri: string;
  webOrigin: string;
  secureCookies: boolean;
  sessionCookieName: string;
  oauthCookieName: string;
  sessionIdleTtlSeconds: number;
  sessionAbsoluteTtlSeconds: number;
  oauthAttemptTtlSeconds: number;
  webBearerMaxTtlSeconds: number;
  recentAuthWindowSeconds: number;
  sessionDigestKeys: PurposeKeyRing;
  oauthAttemptKeys: PurposeKeyRing;
  csrfHmacKeys: PurposeKeyRing;
}

const WEB_AUTH_TRIGGER_KEYS = [
  'DISCORD_CLIENT_SECRET',
  'DISCORD_OAUTH_REDIRECT_URI',
  'PURRMISSION_WEB_ORIGIN',
  'WEB_SESSION_DIGEST_KEY',
  'WEB_SESSION_DIGEST_KEYS_JSON',
  'WEB_OAUTH_ATTEMPT_KEY',
  'WEB_OAUTH_ATTEMPT_KEYS_JSON',
  'WEB_CSRF_HMAC_KEY',
  'WEB_CSRF_HMAC_KEYS_JSON',
  'WEB_SESSION_IDLE_TTL_SECONDS',
  'WEB_SESSION_ABSOLUTE_TTL_SECONDS',
  'WEB_OAUTH_ATTEMPT_TTL_SECONDS',
] as const;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]';
}

function readOptionalTrimmed(sourceEnv: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = sourceEnv[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseKeyRing(
  sourceEnv: NodeJS.ProcessEnv,
  primaryEnvName: string,
  keyIdEnvName: string,
  ringEnvName: string,
  defaultKeyId: string
): { ring: PurposeKeyRing; rawHexEntries: Array<{ source: string; hex: string }> } {
  const rawPrimary = readOptionalTrimmed(sourceEnv, primaryEnvName);
  if (!rawPrimary) {
    throw new Error(`${primaryEnvName} is required when web OAuth is enabled`);
  }
  const primaryResult = keySchema.safeParse(rawPrimary);
  if (!primaryResult.success) {
    throw new Error(`${primaryEnvName} must be a 64-character hexadecimal string`);
  }

  const rawKeyId = readOptionalTrimmed(sourceEnv, keyIdEnvName);
  const activeKeyId = rawKeyId ? keyIdSchema.parse(rawKeyId) : defaultKeyId;
  const activeKey = Buffer.from(primaryResult.data, 'hex');
  const keys = new Map<string, Buffer>([[activeKeyId, activeKey]]);
  const rawHexEntries: Array<{ source: string; hex: string }> = [
    { source: primaryEnvName, hex: primaryResult.data.toLowerCase() },
  ];

  const rawRing = readOptionalTrimmed(sourceEnv, ringEnvName);
  if (rawRing) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawRing);
    } catch {
      throw new Error(`${ringEnvName} must be valid JSON`);
    }
    const parsedRing = z.record(keyIdSchema, keySchema).parse(parsedJson);
    for (const [id, hex] of Object.entries(parsedRing)) {
      if (id === activeKeyId && hex.toLowerCase() !== primaryResult.data.toLowerCase()) {
        throw new Error(`${ringEnvName}["${id}"] conflicts with ${primaryEnvName}`);
      }
      keys.set(id, Buffer.from(hex, 'hex'));
      rawHexEntries.push({ source: `${ringEnvName}["${id}"]`, hex: hex.toLowerCase() });
    }
  }

  return {
    ring: { activeKeyId, activeKey, keys },
    rawHexEntries,
  };
}

function parseBoundedInt(
  raw: string | undefined,
  envName: string,
  min: number,
  max: number,
  fallback: number
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${envName} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseWebOrigin(raw: string, isProduction: boolean): { origin: string; protocol: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('PURRMISSION_WEB_ORIGIN must be a valid URL origin');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('PURRMISSION_WEB_ORIGIN must use https: or http: protocol');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('PURRMISSION_WEB_ORIGIN must not include credentials, query, or fragment');
  }
  if (parsed.pathname !== '/' || raw.endsWith('/')) {
    throw new Error(
      'PURRMISSION_WEB_ORIGIN must be an exact origin without a path or trailing slash'
    );
  }
  if (isProduction && parsed.protocol !== 'https:') {
    throw new Error('PURRMISSION_WEB_ORIGIN must use https: in production');
  }
  if (!isProduction && parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error('HTTP PURRMISSION_WEB_ORIGIN is only permitted for loopback development hosts');
  }
  return { origin: parsed.origin, protocol: parsed.protocol };
}

function parseRedirectUri(raw: string, isProduction: boolean): { uri: string; protocol: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('DISCORD_OAUTH_REDIRECT_URI must be a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('DISCORD_OAUTH_REDIRECT_URI must use https: or http: protocol');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('DISCORD_OAUTH_REDIRECT_URI must not include credentials or fragment');
  }
  if (isProduction && parsed.protocol !== 'https:') {
    throw new Error('DISCORD_OAUTH_REDIRECT_URI must use https: in production');
  }
  if (!isProduction && parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      'HTTP DISCORD_OAUTH_REDIRECT_URI is only permitted for loopback development hosts'
    );
  }
  return { uri: parsed.toString(), protocol: parsed.protocol };
}

/**
 * Loads and validates web OAuth/session configuration.
 *
 * Returns `null` when no web OAuth env vars are configured so CLI/Discord-only
 * deployments and existing test suites remain cleanly unaffected.
 * Fails closed when partially or invalidly configured.
 */
export function loadWebAuthConfig(
  sourceEnv: NodeJS.ProcessEnv = process.env
): WebAuthConfig | null {
  const anyConfigured = WEB_AUTH_TRIGGER_KEYS.some(
    (key) => readOptionalTrimmed(sourceEnv, key) !== undefined
  );
  if (!anyConfigured) {
    return null;
  }

  const isProduction = sourceEnv.NODE_ENV === 'production';

  const discordClientId = readOptionalTrimmed(sourceEnv, 'DISCORD_CLIENT_ID');
  if (!discordClientId) {
    throw new Error('DISCORD_CLIENT_ID is required when web OAuth is enabled');
  }

  const discordClientSecret = readOptionalTrimmed(sourceEnv, 'DISCORD_CLIENT_SECRET');
  if (!discordClientSecret) {
    throw new Error('DISCORD_CLIENT_SECRET is required when web OAuth is enabled');
  }

  const rawRedirectUri = readOptionalTrimmed(sourceEnv, 'DISCORD_OAUTH_REDIRECT_URI');
  if (!rawRedirectUri) {
    throw new Error('DISCORD_OAUTH_REDIRECT_URI is required when web OAuth is enabled');
  }
  const redirect = parseRedirectUri(rawRedirectUri, isProduction);

  const rawWebOrigin = readOptionalTrimmed(sourceEnv, 'PURRMISSION_WEB_ORIGIN');
  if (!rawWebOrigin) {
    throw new Error('PURRMISSION_WEB_ORIGIN is required when web OAuth is enabled');
  }
  const webOrigin = parseWebOrigin(rawWebOrigin, isProduction);

  if (redirect.protocol !== webOrigin.protocol) {
    throw new Error(
      'DISCORD_OAUTH_REDIRECT_URI and PURRMISSION_WEB_ORIGIN must use the same URL scheme'
    );
  }

  const secureCookies = webOrigin.protocol === 'https:';
  if (isProduction && !secureCookies) {
    throw new Error('Production web auth requires HTTPS secure cookies');
  }

  const sessionIdleTtlSeconds = parseBoundedInt(
    readOptionalTrimmed(sourceEnv, 'WEB_SESSION_IDLE_TTL_SECONDS'),
    'WEB_SESSION_IDLE_TTL_SECONDS',
    1,
    DEFAULT_WEB_SESSION_IDLE_TTL_SECONDS,
    DEFAULT_WEB_SESSION_IDLE_TTL_SECONDS
  );
  const sessionAbsoluteTtlSeconds = parseBoundedInt(
    readOptionalTrimmed(sourceEnv, 'WEB_SESSION_ABSOLUTE_TTL_SECONDS'),
    'WEB_SESSION_ABSOLUTE_TTL_SECONDS',
    1,
    DEFAULT_WEB_SESSION_ABSOLUTE_TTL_SECONDS,
    DEFAULT_WEB_SESSION_ABSOLUTE_TTL_SECONDS
  );
  if (sessionIdleTtlSeconds > sessionAbsoluteTtlSeconds) {
    throw new Error(
      'WEB_SESSION_IDLE_TTL_SECONDS must not exceed WEB_SESSION_ABSOLUTE_TTL_SECONDS'
    );
  }
  const oauthAttemptTtlSeconds = parseBoundedInt(
    readOptionalTrimmed(sourceEnv, 'WEB_OAUTH_ATTEMPT_TTL_SECONDS'),
    'WEB_OAUTH_ATTEMPT_TTL_SECONDS',
    1,
    DEFAULT_WEB_OAUTH_ATTEMPT_TTL_SECONDS,
    DEFAULT_WEB_OAUTH_ATTEMPT_TTL_SECONDS
  );

  const sessionDigestParsed = parseKeyRing(
    sourceEnv,
    'WEB_SESSION_DIGEST_KEY',
    'WEB_SESSION_DIGEST_KEY_ID',
    'WEB_SESSION_DIGEST_KEYS_JSON',
    'web-session-v1'
  );
  const oauthAttemptParsed = parseKeyRing(
    sourceEnv,
    'WEB_OAUTH_ATTEMPT_KEY',
    'WEB_OAUTH_ATTEMPT_KEY_ID',
    'WEB_OAUTH_ATTEMPT_KEYS_JSON',
    'web-oauth-v1'
  );
  const csrfHmacParsed = parseKeyRing(
    sourceEnv,
    'WEB_CSRF_HMAC_KEY',
    'WEB_CSRF_HMAC_KEY_ID',
    'WEB_CSRF_HMAC_KEYS_JSON',
    'web-csrf-v1'
  );

  // Enforce strict cryptographic purpose separation across web rings and existing app keys.
  const seenKeys = new Map<string, string>();
  const registerExternalKey = (label: string, value: string | undefined) => {
    if (value && hex64Regex.test(value)) {
      seenKeys.set(value.toLowerCase(), label);
    }
  };
  registerExternalKey('ENCRYPTION_KEY', readOptionalTrimmed(sourceEnv, 'ENCRYPTION_KEY'));
  registerExternalKey('ENCRYPTION_KEY_OLD', readOptionalTrimmed(sourceEnv, 'ENCRYPTION_KEY_OLD'));
  registerExternalKey('ENCRYPTION_KEY_NEW', readOptionalTrimmed(sourceEnv, 'ENCRYPTION_KEY_NEW'));
  registerExternalKey('AUDIT_INTEGRITY_KEY', readOptionalTrimmed(sourceEnv, 'AUDIT_INTEGRITY_KEY'));
  registerExternalKey(
    'OUTBOX_INTEGRITY_KEY',
    readOptionalTrimmed(sourceEnv, 'OUTBOX_INTEGRITY_KEY')
  );

  const checkPurposeGroup = (
    purposeLabel: string,
    entries: Array<{ source: string; hex: string }>
  ) => {
    const groupHexes = new Set<string>();
    for (const entry of entries) {
      const existing = seenKeys.get(entry.hex);
      if (existing) {
        throw new Error(`${entry.source} must be purpose-separated and must not reuse ${existing}`);
      }
      groupHexes.add(entry.hex);
    }
    for (const hex of groupHexes) {
      seenKeys.set(hex, purposeLabel);
    }
  };

  checkPurposeGroup('WEB_SESSION_DIGEST_KEY', sessionDigestParsed.rawHexEntries);
  checkPurposeGroup('WEB_OAUTH_ATTEMPT_KEY', oauthAttemptParsed.rawHexEntries);
  checkPurposeGroup('WEB_CSRF_HMAC_KEY', csrfHmacParsed.rawHexEntries);

  return {
    discordClientId,
    discordClientSecret,
    discordOAuthRedirectUri: redirect.uri,
    webOrigin: webOrigin.origin,
    secureCookies,
    sessionCookieName: secureCookies ? PROD_SESSION_COOKIE_NAME : DEV_SESSION_COOKIE_NAME,
    oauthCookieName: secureCookies ? PROD_OAUTH_COOKIE_NAME : DEV_OAUTH_COOKIE_NAME,
    sessionIdleTtlSeconds,
    sessionAbsoluteTtlSeconds,
    oauthAttemptTtlSeconds,
    webBearerMaxTtlSeconds: MAX_WEB_BEARER_TTL_SECONDS,
    recentAuthWindowSeconds: RECENT_AUTH_WINDOW_SECONDS,
    sessionDigestKeys: sessionDigestParsed.ring,
    oauthAttemptKeys: oauthAttemptParsed.ring,
    csrfHmacKeys: csrfHmacParsed.ring,
  };
}
