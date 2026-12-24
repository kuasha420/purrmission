import assert from 'node:assert/strict';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

import {
  DEV_OAUTH_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  PROD_OAUTH_COOKIE_NAME,
  PROD_SESSION_COOKIE_NAME,
  type WebAuthConfig,
} from '../config/webAuth.js';
import { createServices, type DiscordOAuthClient, type Services } from '../domain/services.js';
import type { DiscordOAuthProfile } from '../domain/services/web-auth.service.js';
import { createAuthenticateHook, createRequireRecentAuth } from '../http/auth.js';
import { createHttpServer } from '../http/server.js';
import { RateLimiter } from '../infra/rateLimit.js';
import { createSqliteTestDb, type SqliteTestDb } from './sqliteTestDb.js';

export const WEB_ORIGIN_HTTPS = 'https://app.purrmission.dev';
export const REDIRECT_URI_HTTPS = 'https://app.purrmission.dev/api/auth/discord/callback';

export const SESSION_KEY_HEX = '10'.repeat(32);
export const SESSION_KEY_OLD_HEX = '19'.repeat(32);
export const OAUTH_KEY_HEX = '20'.repeat(32);
export const CSRF_KEY_HEX = '30'.repeat(32);
export const CSRF_KEY_OLD_HEX = '39'.repeat(32);

export function makeWebAuthConfig(overrides: Partial<WebAuthConfig> = {}): WebAuthConfig {
  const secureCookies = overrides.secureCookies ?? true;
  return {
    discordClientId: '123456789012345678',
    discordClientSecret: 'discord-client-secret-test-value',
    discordOAuthRedirectUri: secureCookies
      ? REDIRECT_URI_HTTPS
      : 'http://localhost:3000/api/auth/discord/callback',
    webOrigin: secureCookies ? WEB_ORIGIN_HTTPS : 'http://localhost:5173',
    secureCookies,
    sessionCookieName: secureCookies ? PROD_SESSION_COOKIE_NAME : DEV_SESSION_COOKIE_NAME,
    oauthCookieName: secureCookies ? PROD_OAUTH_COOKIE_NAME : DEV_OAUTH_COOKIE_NAME,
    sessionIdleTtlSeconds: 1800,
    sessionAbsoluteTtlSeconds: 43200,
    oauthAttemptTtlSeconds: 600,
    webBearerMaxTtlSeconds: 300,
    recentAuthWindowSeconds: 300,
    sessionDigestKeys: {
      activeKeyId: 'web-session-v1',
      activeKey: Buffer.from(SESSION_KEY_HEX, 'hex'),
      keys: new Map([['web-session-v1', Buffer.from(SESSION_KEY_HEX, 'hex')]]),
    },
    oauthAttemptKeys: {
      activeKeyId: 'web-oauth-v1',
      activeKey: Buffer.from(OAUTH_KEY_HEX, 'hex'),
      keys: new Map([['web-oauth-v1', Buffer.from(OAUTH_KEY_HEX, 'hex')]]),
    },
    csrfHmacKeys: {
      activeKeyId: 'web-csrf-v1',
      activeKey: Buffer.from(CSRF_KEY_HEX, 'hex'),
      keys: new Map([['web-csrf-v1', Buffer.from(CSRF_KEY_HEX, 'hex')]]),
    },
    ...overrides,
  };
}

export function getSetCookies(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

export function findSetCookie(headers: Record<string, unknown>, name: string): string | undefined {
  return getSetCookies(headers).find((cookie) => cookie.startsWith(`${name}=`));
}

export function extractCookieValue(setCookieHeader: string, name: string): string {
  const prefix = `${name}=`;
  assert.ok(setCookieHeader.startsWith(prefix), `Expected cookie ${name} in ${setCookieHeader}`);
  const end = setCookieHeader.indexOf(';');
  return end === -1
    ? setCookieHeader.slice(prefix.length)
    : setCookieHeader.slice(prefix.length, end);
}

export interface WebAuthTestHarness {
  db: SqliteTestDb;
  server: FastifyInstance;
  services: Services;
  rateLimiter: RateLimiter;
  currentTimeMs: number;
  nextProfile: DiscordOAuthProfile;
  exchangeCallCount: number;
  rebuildServer: (config?: WebAuthConfig | null) => Promise<void>;
  performLogin: (options?: {
    returnTo?: string;
    purpose?: 'login' | 'recent-auth';
    existingSessionCookie?: string;
    cookieName?: string;
    oauthCookieName?: string;
    code?: string;
  }) => Promise<{
    loginRes: Awaited<ReturnType<FastifyInstance['inject']>>;
    authorizeUrl: URL;
    state: string;
    oauthCookieHeader: string;
    oauthSecret: string;
    callbackRes: Awaited<ReturnType<FastifyInstance['inject']>>;
    sessionCookieHeader: string | undefined;
    sessionSecret: string | undefined;
  }>;
  cleanup: () => Promise<void>;
}

export function createWebAuthTestHarness(dbPrefix = 'web-auth'): WebAuthTestHarness {
  const db = createSqliteTestDb(dbPrefix);
  const mockDiscordClient = { isReady: () => true } as unknown as Client;

  const harness: WebAuthTestHarness = {
    db,
    server: null as unknown as FastifyInstance,
    services: null as unknown as Services,
    rateLimiter: null as unknown as RateLimiter,
    currentTimeMs: Date.parse('2026-12-24T18:00:00.000Z'),
    nextProfile: {
      id: '123456789012345678',
      username: 'alice',
      globalName: 'Alice Vault',
      avatar: 'a_1234567890abcdef',
    },
    exchangeCallCount: 0,
    async rebuildServer(config: WebAuthConfig | null = makeWebAuthConfig()) {
      if (harness.server) {
        await harness.server.close();
      }
      if (harness.rateLimiter) {
        harness.rateLimiter.stop();
      }
      harness.server = buildServer(config);
    },
    async performLogin(options = {}) {
      const cookieName = options.cookieName ?? PROD_SESSION_COOKIE_NAME;
      const oauthCookieName = options.oauthCookieName ?? PROD_OAUTH_COOKIE_NAME;
      const params = new URLSearchParams();
      if (options.returnTo !== undefined) params.set('returnTo', options.returnTo);
      if (options.purpose !== undefined) params.set('purpose', options.purpose);
      const qs = params.toString() ? `?${params.toString()}` : '';

      const loginRes = await harness.server.inject({
        method: 'GET',
        url: `/api/auth/discord/login${qs}`,
        headers: options.existingSessionCookie
          ? { cookie: `${cookieName}=${options.existingSessionCookie}` }
          : undefined,
      });
      assert.equal(
        loginRes.statusCode,
        302,
        `Expected 302 from /login, got ${loginRes.statusCode}`
      );
      const authorizeUrl = new URL(String(loginRes.headers.location));
      const state = authorizeUrl.searchParams.get('state');
      assert.ok(state, 'Expected state query param');
      const oauthCookieHeader = findSetCookie(loginRes.headers, oauthCookieName);
      assert.ok(oauthCookieHeader, 'Expected attempt cookie');
      const oauthSecret = extractCookieValue(oauthCookieHeader, oauthCookieName);

      const cookiePairs = [`${oauthCookieName}=${oauthSecret}`];
      if (options.existingSessionCookie) {
        cookiePairs.push(`${cookieName}=${options.existingSessionCookie}`);
      }

      const callbackRes = await harness.server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=${encodeURIComponent(options.code ?? 'oauth-code-12345')}&state=${encodeURIComponent(state)}`,
        headers: {
          cookie: cookiePairs.join('; '),
          'user-agent': 'PurrmissionTestBrowser/1.0',
        },
      });

      const sessionCookieHeader = findSetCookie(callbackRes.headers, cookieName);
      const sessionSecret = sessionCookieHeader
        ? extractCookieValue(sessionCookieHeader, cookieName)
        : undefined;

      return {
        loginRes,
        authorizeUrl,
        state,
        oauthCookieHeader,
        oauthSecret,
        callbackRes,
        sessionCookieHeader,
        sessionSecret,
      };
    },
    async cleanup() {
      harness.rateLimiter.stop();
      await harness.server.close();
      await harness.db.cleanup();
    },
  };

  const discordOAuthClient: DiscordOAuthClient = {
    async exchangeCodeForIdentity() {
      harness.exchangeCallCount += 1;
      return harness.nextProfile;
    },
  };

  function buildServer(config: WebAuthConfig | null = makeWebAuthConfig()): FastifyInstance {
    harness.rateLimiter = new RateLimiter(60_000, 100);
    harness.services = createServices({
      repositories: db.repositories,
      rateLimiter: harness.rateLimiter,
      webAuthConfig: config,
      discordOAuthClient,
      now: () => new Date(harness.currentTimeMs),
    });
    const app = createHttpServer({
      services: harness.services,
      discordClient: mockDiscordClient,
    });
    const authenticate = createAuthenticateHook(harness.services);
    const requireRecent = createRequireRecentAuth(300_000, () => new Date(harness.currentTimeMs));
    app.post(
      '/api/test/recent-auth-check',
      { preHandler: [authenticate, requireRecent] },
      async (req, rep) => {
        return rep.send({ ok: true, userId: req.user.id });
      }
    );
    return app;
  }

  harness.server = buildServer();
  return harness;
}
