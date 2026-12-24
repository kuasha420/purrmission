import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

import {
  DEV_OAUTH_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  loadWebAuthConfig,
  PROD_OAUTH_COOKIE_NAME,
  PROD_SESSION_COOKIE_NAME,
  type WebAuthConfig,
} from '../config/webAuth.js';
import { createServices, type DiscordOAuthClient, type Services } from '../domain/services.js';
import {
  normalizeReturnTo,
  type DiscordOAuthProfile,
} from '../domain/services/web-auth.service.js';
import { RateLimiter } from '../infra/rateLimit.js';
import { createSqliteTestDb, type SqliteTestDb } from '../test/sqliteTestDb.js';
import { createAuthenticateHook, createRequireRecentAuth } from './auth.js';
import { createHttpServer } from './server.js';

const WEB_ORIGIN_HTTPS = 'https://app.purrmission.dev';
const REDIRECT_URI_HTTPS = 'https://app.purrmission.dev/api/auth/discord/callback';

const SESSION_KEY_HEX = '10'.repeat(32);
const SESSION_KEY_OLD_HEX = '19'.repeat(32);
const OAUTH_KEY_HEX = '20'.repeat(32);
const CSRF_KEY_HEX = '30'.repeat(32);
const CSRF_KEY_OLD_HEX = '39'.repeat(32);

function makeWebAuthConfig(overrides: Partial<WebAuthConfig> = {}): WebAuthConfig {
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

function getSetCookies(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function findSetCookie(headers: Record<string, unknown>, name: string): string | undefined {
  return getSetCookies(headers).find((cookie) => cookie.startsWith(`${name}=`));
}

function extractCookieValue(setCookieHeader: string, name: string): string {
  const prefix = `${name}=`;
  assert.ok(setCookieHeader.startsWith(prefix), `Expected cookie ${name} in ${setCookieHeader}`);
  const end = setCookieHeader.indexOf(';');
  return end === -1
    ? setCookieHeader.slice(prefix.length)
    : setCookieHeader.slice(prefix.length, end);
}

describe('Web OAuth & Browser Session Backend (Real SQLite)', () => {
  let db: SqliteTestDb;
  let server: FastifyInstance;
  let services: Services;
  let rateLimiter: RateLimiter;
  let currentTimeMs: number;
  let nextProfile: DiscordOAuthProfile;
  let exchangeCallCount: number;
  let discordOAuthClient: DiscordOAuthClient;
  const mockDiscordClient = { isReady: () => true } as unknown as Client;

  function buildTestServer(config: WebAuthConfig | null = makeWebAuthConfig()) {
    rateLimiter = new RateLimiter(60_000, 100);
    services = createServices({
      repositories: db.repositories,
      rateLimiter,
      webAuthConfig: config,
      discordOAuthClient,
      now: () => new Date(currentTimeMs),
    });
    const app = createHttpServer({
      services,
      discordClient: mockDiscordClient,
    });
    const authenticate = createAuthenticateHook(services);
    const requireRecent = createRequireRecentAuth(300_000, () => new Date(currentTimeMs));
    app.post(
      '/api/test/recent-auth-check',
      { preHandler: [authenticate, requireRecent] },
      async (req, rep) => {
        return rep.send({ ok: true, userId: req.user.id });
      }
    );
    return app;
  }

  async function performLogin(
    app: FastifyInstance,
    options: {
      returnTo?: string;
      purpose?: 'login' | 'recent-auth';
      existingSessionCookie?: string;
      cookieName?: string;
      oauthCookieName?: string;
      code?: string;
    } = {}
  ) {
    const cookieName = options.cookieName ?? PROD_SESSION_COOKIE_NAME;
    const oauthCookieName = options.oauthCookieName ?? PROD_OAUTH_COOKIE_NAME;
    const params = new URLSearchParams();
    if (options.returnTo !== undefined) params.set('returnTo', options.returnTo);
    if (options.purpose !== undefined) params.set('purpose', options.purpose);
    const qs = params.toString() ? `?${params.toString()}` : '';

    const loginRes = await app.inject({
      method: 'GET',
      url: `/api/auth/discord/login${qs}`,
      headers: options.existingSessionCookie
        ? { cookie: `${cookieName}=${options.existingSessionCookie}` }
        : undefined,
    });
    assert.equal(loginRes.statusCode, 302, `Expected 302 from /login, got ${loginRes.statusCode}`);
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

    const callbackRes = await app.inject({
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
  }

  beforeEach(() => {
    db = createSqliteTestDb('web-auth');
    currentTimeMs = Date.parse('2026-12-24T18:00:00.000Z');
    exchangeCallCount = 0;
    nextProfile = {
      id: '123456789012345678',
      username: 'alice',
      globalName: 'Alice Vault',
      avatar: 'a_1234567890abcdef',
    };
    discordOAuthClient = {
      async exchangeCodeForIdentity() {
        exchangeCallCount += 1;
        return nextProfile;
      },
    };
    server = buildTestServer();
  });

  afterEach(async () => {
    rateLimiter.stop();
    await server.close();
    await db.cleanup();
  });

  describe('returnTo normalization & open-redirect rejection', () => {
    it('accepts allowlisted local dashboard routes and defaults empty to /', () => {
      assert.equal(normalizeReturnTo(undefined), '/');
      assert.equal(normalizeReturnTo(''), '/');
      assert.equal(normalizeReturnTo('/'), '/');
      assert.equal(normalizeReturnTo('/projects'), '/projects');
      assert.equal(normalizeReturnTo('/projects/123?tab=secrets'), '/projects/123?tab=secrets');
      assert.equal(normalizeReturnTo('/account/sessions'), '/account/sessions');
      assert.equal(normalizeReturnTo('/approvals'), '/approvals');
    });

    it('rejects protocol-relative, backslash, scheme, traversal, control-char, and non-allowlisted paths', async () => {
      const badReturnTos = [
        '//evil.com/projects',
        '/\\evil.com',
        'https://evil.com/projects',
        'http://evil.com',
        'javascript:alert(1)',
        '/projects/../../etc/passwd',
        '/projects/..',
        '/projects\\evil',
        '/projects%5cevil',
        '/projects%0d%0aSet-Cookie:evil=1',
        '/unknown-route',
        'relative/path',
      ];

      for (const bad of badReturnTos) {
        assert.throws(() => normalizeReturnTo(bad), `Expected normalizeReturnTo to reject: ${bad}`);
        const res = await server.inject({
          method: 'GET',
          url: `/api/auth/discord/login?returnTo=${encodeURIComponent(bad)}`,
        });
        assert.equal(
          res.statusCode,
          400,
          `Expected 400 for returnTo=${bad}, got ${res.statusCode}`
        );
      }
    });
  });

  describe('OAuth login, callback, cookie flags, and security headers', () => {
    it('sets __Host- cookies with Secure/HttpOnly/SameSite=Lax/Path=/ and no Domain, requests identify-only scope, and redirects safely', async () => {
      const result = await performLogin(server, { returnTo: '/projects?view=all' });

      assert.equal(result.authorizeUrl.origin, 'https://discord.com');
      assert.equal(result.authorizeUrl.pathname, '/oauth2/authorize');
      assert.equal(result.authorizeUrl.searchParams.get('response_type'), 'code');
      assert.equal(result.authorizeUrl.searchParams.get('scope'), 'identify');
      assert.equal(result.authorizeUrl.searchParams.get('redirect_uri'), REDIRECT_URI_HTTPS);
      assert.ok(result.state.length >= 43, 'State must contain at least 256 bits of entropy');

      // OAuth attempt cookie flags
      assert.ok(result.oauthCookieHeader.includes('Path=/'));
      assert.ok(result.oauthCookieHeader.includes('HttpOnly'));
      assert.ok(result.oauthCookieHeader.includes('Secure'));
      assert.ok(result.oauthCookieHeader.includes('SameSite=Lax'));
      assert.ok(!result.oauthCookieHeader.includes('Domain='));
      assert.ok(result.oauthCookieHeader.includes('Max-Age=600'));

      // Callback response
      assert.equal(result.callbackRes.statusCode, 302);
      assert.equal(result.callbackRes.headers.location, `${WEB_ORIGIN_HTTPS}/projects?view=all`);
      assert.equal(result.callbackRes.headers['cache-control'], 'no-store');
      assert.equal(result.callbackRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(result.callbackRes.headers['referrer-policy'], 'no-referrer');
      assert.ok(
        String(result.callbackRes.headers['content-security-policy']).includes(
          "frame-ancestors 'none'"
        )
      );
      const vary = String(result.callbackRes.headers['vary']);
      assert.ok(vary.includes('Cookie') && vary.includes('Authorization'));

      // Session cookie flags
      assert.ok(result.sessionCookieHeader);
      assert.ok(result.sessionCookieHeader.includes('Path=/'));
      assert.ok(result.sessionCookieHeader.includes('HttpOnly'));
      assert.ok(result.sessionCookieHeader.includes('Secure'));
      assert.ok(result.sessionCookieHeader.includes('SameSite=Lax'));
      assert.ok(!result.sessionCookieHeader.includes('Domain='));

      // Attempt cookie cleared on callback
      const clearedAttempt = findSetCookie(result.callbackRes.headers, PROD_OAUTH_COOKIE_NAME);
      assert.ok(clearedAttempt);
      assert.ok(clearedAttempt.includes(`${PROD_OAUTH_COOKIE_NAME}=;`));
      assert.ok(clearedAttempt.includes('Path=/'));
      assert.ok(clearedAttempt.includes('Secure'));
      assert.ok(clearedAttempt.includes('HttpOnly'));
      assert.ok(clearedAttempt.includes('SameSite=Lax'));
      assert.equal(exchangeCallCount, 1);
    });

    it('uses non-__Host- dev cookies on local HTTP localhost without Secure flag', async () => {
      await server.close();
      rateLimiter.stop();
      server = buildTestServer(makeWebAuthConfig({ secureCookies: false }));

      const result = await performLogin(server, {
        returnTo: '/approvals',
        cookieName: DEV_SESSION_COOKIE_NAME,
        oauthCookieName: DEV_OAUTH_COOKIE_NAME,
      });

      assert.equal(result.callbackRes.statusCode, 302);
      assert.equal(result.callbackRes.headers.location, 'http://localhost:5173/approvals');
      assert.ok(result.oauthCookieHeader.startsWith(`${DEV_OAUTH_COOKIE_NAME}=`));
      assert.ok(!result.oauthCookieHeader.includes('Secure'));
      assert.ok(result.oauthCookieHeader.includes('HttpOnly'));
      assert.ok(result.sessionCookieHeader?.startsWith(`${DEV_SESSION_COOKIE_NAME}=`));
      assert.ok(!result.sessionCookieHeader?.includes('Secure'));
      assert.ok(result.sessionCookieHeader?.includes('HttpOnly'));
    });

    it('rejects state replay, attempt cookie mismatch, expiry, and non-snowflake IDs BEFORE code exchange', async () => {
      // 1. State replay
      const first = await performLogin(server, { returnTo: '/projects' });
      assert.equal(first.callbackRes.statusCode, 302);
      assert.equal(exchangeCallCount, 1);

      const replayRes = await server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=replayed-code&state=${encodeURIComponent(first.state)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=${first.oauthSecret}`,
        },
      });
      assert.equal(replayRes.statusCode, 401);
      assert.equal(exchangeCallCount, 1, 'Discord code exchange MUST NOT be called on replay');

      // 2. Attempt cookie mismatch
      const login2 = await server.inject({ method: 'GET', url: '/api/auth/discord/login' });
      const state2 = new URL(String(login2.headers.location)).searchParams.get('state');
      assert.ok(state2);
      const mismatchRes = await server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=code-mismatch&state=${encodeURIComponent(state2)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=wrong-cookie-secret`,
        },
      });
      assert.equal(mismatchRes.statusCode, 401);
      assert.equal(exchangeCallCount, 1, 'Discord code exchange MUST NOT be called on mismatch');
      assert.ok(
        findSetCookie(mismatchRes.headers, PROD_OAUTH_COOKIE_NAME)?.includes(
          `${PROD_OAUTH_COOKIE_NAME}=;`
        )
      );

      // 3. Expired OAuth attempt (>10m)
      const login3 = await server.inject({ method: 'GET', url: '/api/auth/discord/login' });
      const state3 = new URL(String(login3.headers.location)).searchParams.get('state');
      assert.ok(state3);
      const oauthCookie3Header = findSetCookie(login3.headers, PROD_OAUTH_COOKIE_NAME);
      assert.ok(oauthCookie3Header);
      const oauthCookie3 = extractCookieValue(oauthCookie3Header, PROD_OAUTH_COOKIE_NAME);
      currentTimeMs += 11 * 60 * 1000;
      const expiredRes = await server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=code-expired&state=${encodeURIComponent(state3)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=${oauthCookie3}`,
        },
      });
      assert.equal(expiredRes.statusCode, 401);
      assert.equal(exchangeCallCount, 1, 'Discord code exchange MUST NOT be called on expiry');

      // 4. Invalid non-snowflake ID from Discord /users/@me
      nextProfile = {
        id: 'not-a-snowflake',
        username: 'bad',
        globalName: null,
        avatar: null,
      };
      const badSnowflake = await performLogin(server);
      assert.equal(badSnowflake.callbackRes.statusCode, 401);
      assert.equal(badSnowflake.sessionSecret, undefined);

      // Verify audit trail contains replay & failure events and NEVER leaks secrets/codes/states
      const auditRows = await db.prisma.auditLog.findMany();
      const eventTypes = new Set(auditRows.map((row) => row.eventType));
      assert.ok(eventTypes.has('WEB_OAUTH_START'));
      assert.ok(eventTypes.has('WEB_OAUTH_SUCCESS'));
      assert.ok(eventTypes.has('WEB_OAUTH_REPLAY'));
      assert.ok(eventTypes.has('WEB_OAUTH_FAILURE'));

      const serializedAudit = JSON.stringify(auditRows);
      assert.ok(!serializedAudit.includes(first.state));
      assert.ok(!serializedAudit.includes(first.oauthSecret));
      assert.ok(first.sessionSecret);
      assert.ok(!serializedAudit.includes(first.sessionSecret));
      assert.ok(!serializedAudit.includes('oauth-code-12345'));
      assert.ok(!serializedAudit.includes('discord-client-secret-test-value'));
    });
  });

  describe('session bootstrap, CSRF/Origin enforcement, and AMBIGUOUS_AUTHENTICATION', () => {
    it('returns reproducible CSRF token on GET /api/auth/session and enforces exact Origin + CSRF on unsafe methods', async () => {
      const login = await performLogin(server);
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;

      const sessionRes1 = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(sessionRes1.statusCode, 200);
      assert.equal(sessionRes1.headers['cache-control'], 'no-store');
      const body1 = sessionRes1.json();
      assert.equal(body1.authenticated, true);
      assert.equal(body1.user.id, '123456789012345678');
      assert.equal(body1.recentAuthValid, true);
      assert.ok(typeof body1.csrfToken === 'string' && body1.csrfToken.length > 20);

      // Reproducible CSRF token without rotating on read
      const sessionRes2 = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(sessionRes2.statusCode, 200);
      assert.equal(sessionRes2.json().csrfToken, body1.csrfToken);

      // Unsafe POST without Origin -> 403
      const noOrigin = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: { cookie: cookieHeader, 'x-csrf-token': body1.csrfToken },
      });
      assert.equal(noOrigin.statusCode, 403);

      // Unsafe POST with Origin: null -> 403
      const nullOrigin = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: 'null',
          'x-csrf-token': body1.csrfToken,
        },
      });
      assert.equal(nullOrigin.statusCode, 403);

      // Unsafe POST with wrong Origin -> 403
      const wrongOrigin = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: 'https://evil.purrmission.dev',
          'x-csrf-token': body1.csrfToken,
        },
      });
      assert.equal(wrongOrigin.statusCode, 403);

      // Unsafe POST with missing CSRF -> 403
      const noCsrf = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
        },
      });
      assert.equal(noCsrf.statusCode, 403);

      // Unsafe POST with invalid CSRF -> 403
      const badCsrf = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': 'invalid-csrf-token',
        },
      });
      assert.equal(badCsrf.statusCode, 403);

      // Unsafe POST with exact Origin + valid CSRF -> 201
      const validMint = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': body1.csrfToken,
        },
      });
      assert.equal(validMint.statusCode, 201);
      assert.equal(validMint.headers['cache-control'], 'no-store');
      const tokenBody = validMint.json();
      assert.equal(tokenBody.token_type, 'Bearer');
      assert.equal(tokenBody.audience, 'purrmission-web');
      assert.ok(tokenBody.expires_in <= 300);
      assert.ok(String(tokenBody.access_token).startsWith('pwb_'));
    });

    it('rejects simultaneous session cookie and Authorization header with 401 AMBIGUOUS_AUTHENTICATION', async () => {
      const login = await performLogin(server);
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;

      // Mint a valid Pawthy token too
      const flow = await services.auth.initiateDeviceFlow();
      await services.auth.approveSession(flow.userCode, '123456789012345678');
      const exchanged = await services.auth.exchangeCodeForToken(flow.deviceCode);
      assert.ok(exchanged);

      const ambiguousRes = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: {
          cookie: cookieHeader,
          authorization: `Bearer ${exchanged.token}`,
        },
      });
      assert.equal(ambiguousRes.statusCode, 401);
      assert.equal(ambiguousRes.json().error, 'AMBIGUOUS_AUTHENTICATION');

      // Either credential alone succeeds
      const cookieOnly = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { cookie: cookieHeader },
      });
      assert.equal(cookieOnly.statusCode, 200);

      const bearerOnly = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${exchanged.token}` },
      });
      assert.equal(bearerOnly.statusCode, 200);
    });
  });

  describe('recent-auth same-user check, rotation, and requireRecentAuth', () => {
    it('enforces 5-minute recent-auth window, rejects cross-user recent-auth without switching accounts, and rotates session on same-user match', async () => {
      const initial = await performLogin(server);
      const initialCookie = `${PROD_SESSION_COOKIE_NAME}=${initial.sessionSecret}`;

      const session1 = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: initialCookie },
        })
      ).json();

      // Within 5m: recent-auth protected route succeeds
      const recentOk = await server.inject({
        method: 'POST',
        url: '/api/test/recent-auth-check',
        headers: {
          cookie: initialCookie,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': session1.csrfToken,
        },
      });
      assert.equal(recentOk.statusCode, 200);

      // Advance clock 6 minutes -> recent-auth expired, session still active (idle is 30m)
      currentTimeMs += 6 * 60 * 1000;
      const recentExpired = await server.inject({
        method: 'POST',
        url: '/api/test/recent-auth-check',
        headers: {
          cookie: initialCookie,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': session1.csrfToken,
        },
      });
      assert.equal(recentExpired.statusCode, 403);
      assert.equal(recentExpired.json().error, 'RECENT_AUTH_REQUIRED');

      // Recent-auth without session cookie -> 401
      const noSessionRecent = await server.inject({
        method: 'GET',
        url: '/api/auth/discord/login?purpose=recent-auth',
      });
      assert.equal(noSessionRecent.statusCode, 401);

      // Mint a web bearer on the initial session before attempting rotation
      const minted = (
        await server.inject({
          method: 'POST',
          url: '/api/auth/discord/token',
          headers: {
            cookie: initialCookie,
            origin: WEB_ORIGIN_HTTPS,
            'x-csrf-token': session1.csrfToken,
          },
        })
      ).json();
      assert.ok(minted.access_token);

      // Attempt recent-auth where Discord returns a DIFFERENT user -> 403, original session intact
      nextProfile = {
        id: '999999999999999999',
        username: 'mallory',
        globalName: 'Mallory',
        avatar: null,
      };
      const mismatchRecent = await performLogin(server, {
        purpose: 'recent-auth',
        returnTo: '/projects',
        existingSessionCookie: initial.sessionSecret,
      });
      assert.equal(mismatchRecent.callbackRes.statusCode, 403);
      assert.equal(mismatchRecent.callbackRes.json().error, 'oauth_identity_mismatch');
      assert.equal(mismatchRecent.sessionSecret, undefined);

      // Original session must still belong to Alice (not switched to Mallory)
      const stillAlice = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: initialCookie },
      });
      assert.equal(stillAlice.statusCode, 200);
      assert.equal(stillAlice.json().user.id, '123456789012345678');

      // Now perform recent-auth with the SAME user (Alice) -> rotates session ID, secret, CSRF
      nextProfile = {
        id: '123456789012345678',
        username: 'alice',
        globalName: 'Alice Vault',
        avatar: 'a_1234567890abcdef',
      };
      const rotated = await performLogin(server, {
        purpose: 'recent-auth',
        returnTo: '/projects',
        existingSessionCookie: initial.sessionSecret,
      });
      assert.equal(rotated.callbackRes.statusCode, 302);
      assert.ok(rotated.sessionSecret && rotated.sessionSecret !== initial.sessionSecret);
      assert.ok(
        rotated.sessionCookieHeader?.includes('Max-Age=42840'),
        `Expected remaining Max-Age=42840 after 6 minutes elapsed, got: ${rotated.sessionCookieHeader}`
      );

      // Old session cookie & old child web bearer are revoked immediately
      const oldSessionRes = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: initialCookie },
      });
      assert.equal(oldSessionRes.statusCode, 401);

      const oldBearerRes = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(oldBearerRes.statusCode, 401);

      // New rotated session has new ID, new CSRF, preserved absolute deadline, and fresh recentAuthAt
      const newCookie = `${PROD_SESSION_COOKIE_NAME}=${rotated.sessionSecret}`;
      const session2 = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: newCookie },
        })
      ).json();
      assert.notEqual(session2.sessionId, session1.sessionId);
      assert.notEqual(session2.csrfToken, session1.csrfToken);
      assert.equal(session2.absoluteExpiresAt, session1.absoluteExpiresAt);
      assert.equal(session2.recentAuthValid, true);
      const rotatedDbRow = await db.prisma.webSession.findUnique({
        where: { id: session2.sessionId },
      });
      assert.equal(rotatedDbRow?.csrfVersion, 2);

      const recentOkAgain = await server.inject({
        method: 'POST',
        url: '/api/test/recent-auth-check',
        headers: {
          cookie: newCookie,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': session2.csrfToken,
        },
      });
      assert.equal(recentOkAgain.statusCode, 200);
    });

    it('rejects recent-auth callback and never resurrects a concurrently revoked initiating session (TOCTOU)', async () => {
      const initial = await performLogin(server);
      assert.ok(initial.sessionSecret);
      const initialCookie = `${PROD_SESSION_COOKIE_NAME}=${initial.sessionSecret}`;

      const initialSessionInfo = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: initialCookie },
        })
      ).json();
      const initiatingSessionId = String(initialSessionInfo.sessionId);

      // Start recent-auth OAuth flow while session is active
      const loginRes = await server.inject({
        method: 'GET',
        url: '/api/auth/discord/login?purpose=recent-auth&returnTo=/projects',
        headers: { cookie: initialCookie },
      });
      assert.equal(loginRes.statusCode, 302);
      const state = new URL(String(loginRes.headers.location)).searchParams.get('state');
      assert.ok(state);
      const oauthCookieHeader = findSetCookie(loginRes.headers, PROD_OAUTH_COOKIE_NAME);
      assert.ok(oauthCookieHeader);
      const oauthSecret = extractCookieValue(oauthCookieHeader, PROD_OAUTH_COOKIE_NAME);

      const sessionsBefore = await db.prisma.webSession.count();

      // Simulate exact TOCTOU race: initiating session is active when findSessionById returns,
      // then concurrently revoked before runTransaction executes revokeSessionWithBearers.
      const originalFindSessionById = db.repositories.webSessions.findSessionById.bind(
        db.repositories.webSessions
      );
      let injectedConcurrentRevoke = false;
      db.repositories.webSessions.findSessionById = async (id, tx) => {
        const snapshot = await originalFindSessionById(id, tx);
        if (!injectedConcurrentRevoke && id === initiatingSessionId && snapshot) {
          injectedConcurrentRevoke = true;
          await db.repositories.webSessions.revokeSessionWithBearers(
            initiatingSessionId,
            'concurrent-logout',
            new Date(currentTimeMs)
          );
        }
        return snapshot;
      };

      try {
        const callbackRes = await server.inject({
          method: 'GET',
          url: `/api/auth/discord/callback?code=oauth-race-code&state=${encodeURIComponent(state)}`,
          headers: {
            cookie: `${PROD_OAUTH_COOKIE_NAME}=${oauthSecret}; ${initialCookie}`,
          },
        });
        assert.equal(callbackRes.statusCode, 401);
        assert.equal(findSetCookie(callbackRes.headers, PROD_SESSION_COOKIE_NAME), undefined);
      } finally {
        db.repositories.webSessions.findSessionById = originalFindSessionById;
      }

      assert.equal(injectedConcurrentRevoke, true);
      const sessionsAfter = await db.prisma.webSession.count();
      assert.equal(
        sessionsAfter,
        sessionsBefore,
        'Transaction MUST abort without creating a replacement session when initiating session was concurrently revoked'
      );
    });
  });

  describe('logout, session inventory, and atomic cascade bearer revocation', () => {
    it('revokes session and child web bearers on POST /api/auth/logout and clears session cookie', async () => {
      const login = await performLogin(server);
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;
      const sessionInfo = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: cookieHeader },
        })
      ).json();

      const minted = (
        await server.inject({
          method: 'POST',
          url: '/api/auth/discord/token',
          headers: {
            cookie: cookieHeader,
            origin: WEB_ORIGIN_HTTPS,
            'x-csrf-token': sessionInfo.csrfToken,
          },
        })
      ).json();

      // Web bearer works before logout
      const beforeLogout = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(beforeLogout.statusCode, 200);

      // Logout requires Origin + CSRF
      const logoutRes = await server.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': sessionInfo.csrfToken,
        },
      });
      assert.equal(logoutRes.statusCode, 204);
      const cleared = findSetCookie(logoutRes.headers, PROD_SESSION_COOKIE_NAME);
      assert.ok(cleared && cleared.includes(`${PROD_SESSION_COOKIE_NAME}=;`));

      // Both session cookie and child web bearer are immediately rejected
      const afterSession = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(afterSession.statusCode, 401);

      const afterBearer = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(afterBearer.statusCode, 401);
    });

    it('lists and revokes only own sessions (session.view-own / session.revoke-own) and denies Pawthy tokens', async () => {
      const alice1 = await performLogin(server);
      const alice2 = await performLogin(server);

      nextProfile = {
        id: '222222222222222222',
        username: 'bob',
        globalName: 'Bob',
        avatar: null,
      };
      const bob = await performLogin(server);

      const alice1Cookie = `${PROD_SESSION_COOKIE_NAME}=${alice1.sessionSecret}`;
      const alice2Cookie = `${PROD_SESSION_COOKIE_NAME}=${alice2.sessionSecret}`;
      const bobCookie = `${PROD_SESSION_COOKIE_NAME}=${bob.sessionSecret}`;

      const alice1Info = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: alice1Cookie },
        })
      ).json();
      const alice2Info = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: alice2Cookie },
        })
      ).json();
      const bobInfo = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: bobCookie },
        })
      ).json();

      // Mint a web bearer on alice2 to verify cascade revocation via DELETE /api/auth/sessions/:id
      const alice2Bearer = (
        await server.inject({
          method: 'POST',
          url: '/api/auth/discord/token',
          headers: {
            cookie: alice2Cookie,
            origin: WEB_ORIGIN_HTTPS,
            'x-csrf-token': alice2Info.csrfToken,
          },
        })
      ).json();

      // Alice lists only her own sessions, without secret digests
      const listRes = await server.inject({
        method: 'GET',
        url: '/api/auth/sessions',
        headers: { cookie: alice1Cookie },
      });
      assert.equal(listRes.statusCode, 200);
      const sessions = listRes.json() as Array<Record<string, unknown>>;
      assert.equal(sessions.length, 2);
      assert.ok(sessions.every((s) => s.discordUserId === '123456789012345678'));
      assert.ok(sessions.every((s) => !('secretDigest' in s) && !('digestKeyId' in s)));
      assert.equal(sessions.filter((s) => s.current === true).length, 1);

      // Alice cannot revoke Bob's session (404 anti-enumeration)
      const revokeBob = await server.inject({
        method: 'DELETE',
        url: `/api/auth/sessions/${bobInfo.sessionId}`,
        headers: {
          cookie: alice1Cookie,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': alice1Info.csrfToken,
        },
      });
      assert.equal(revokeBob.statusCode, 404);

      // Bob's session remains active
      const bobCheck = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: bobCookie },
      });
      assert.equal(bobCheck.statusCode, 200);

      // Alice revokes alice2 -> revokes alice2 and its child bearer while alice1 stays active
      const revokeAlice2 = await server.inject({
        method: 'DELETE',
        url: `/api/auth/sessions/${alice2Info.sessionId}`,
        headers: {
          cookie: alice1Cookie,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': alice1Info.csrfToken,
        },
      });
      assert.equal(revokeAlice2.statusCode, 204);

      assert.equal(
        (
          await server.inject({
            method: 'GET',
            url: '/api/auth/session',
            headers: { cookie: alice2Cookie },
          })
        ).statusCode,
        401
      );
      assert.equal(
        (
          await server.inject({
            method: 'GET',
            url: '/api/projects',
            headers: { authorization: `Bearer ${alice2Bearer.access_token}` },
          })
        ).statusCode,
        401
      );
      assert.equal(
        (
          await server.inject({
            method: 'GET',
            url: '/api/auth/session',
            headers: { cookie: alice1Cookie },
          })
        ).statusCode,
        200
      );

      // Pawthy CLI token lacks session.view-own and session.revoke-own
      const flow = await services.auth.initiateDeviceFlow();
      await services.auth.approveSession(flow.userCode, '123456789012345678');
      const pawthy = await services.auth.exchangeCodeForToken(flow.deviceCode);
      assert.ok(pawthy);

      const pawthySessions = await server.inject({
        method: 'GET',
        url: '/api/auth/sessions',
        headers: { authorization: `Bearer ${pawthy.token}` },
      });
      assert.equal(pawthySessions.statusCode, 403);
    });
  });

  describe('idle/absolute expiry and key-ring rotation', () => {
    it('enforces idle expiry and absolute deadline cap, and re-keys sessions across digest key rotation', async () => {
      // Boot with historical key active
      await server.close();
      rateLimiter.stop();
      server = buildTestServer(
        makeWebAuthConfig({
          sessionDigestKeys: {
            activeKeyId: 'web-session-v0',
            activeKey: Buffer.from(SESSION_KEY_OLD_HEX, 'hex'),
            keys: new Map([['web-session-v0', Buffer.from(SESSION_KEY_OLD_HEX, 'hex')]]),
          },
          csrfHmacKeys: {
            activeKeyId: 'web-csrf-v0',
            activeKey: Buffer.from(CSRF_KEY_OLD_HEX, 'hex'),
            keys: new Map([['web-csrf-v0', Buffer.from(CSRF_KEY_OLD_HEX, 'hex')]]),
          },
        })
      );

      const login = await performLogin(server);
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;
      const oldSessionInfo = (
        await server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: cookieHeader },
        })
      ).json();

      // Rotate to v1 active keys while retaining v0 in historical ring
      await server.close();
      rateLimiter.stop();
      server = buildTestServer(
        makeWebAuthConfig({
          sessionDigestKeys: {
            activeKeyId: 'web-session-v1',
            activeKey: Buffer.from(SESSION_KEY_HEX, 'hex'),
            keys: new Map([
              ['web-session-v1', Buffer.from(SESSION_KEY_HEX, 'hex')],
              ['web-session-v0', Buffer.from(SESSION_KEY_OLD_HEX, 'hex')],
            ]),
          },
          csrfHmacKeys: {
            activeKeyId: 'web-csrf-v1',
            activeKey: Buffer.from(CSRF_KEY_HEX, 'hex'),
            keys: new Map([
              ['web-csrf-v1', Buffer.from(CSRF_KEY_HEX, 'hex')],
              ['web-csrf-v0', Buffer.from(CSRF_KEY_OLD_HEX, 'hex')],
            ]),
          },
        })
      );

      // Existing cookie + old CSRF still validate and transparently re-key the session digest to v1
      const rotatedUse = await server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': oldSessionInfo.csrfToken,
        },
      });
      assert.equal(rotatedUse.statusCode, 201);

      const dbSession = await db.prisma.webSession.findUnique({
        where: { id: oldSessionInfo.sessionId },
      });
      assert.equal(dbSession?.digestKeyId, 'web-session-v1');

      // Advance clock 31 minutes without activity -> idle expiry triggers
      currentTimeMs += 31 * 60 * 1000;
      const expiredRes = await server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(expiredRes.statusCode, 401);
    });
  });

  describe('loadWebAuthConfig fail-closed validation', () => {
    it('returns null when unset, fails closed on partial/insecure/reused config, and loads valid config', () => {
      assert.equal(loadWebAuthConfig({ NODE_ENV: 'production', DISCORD_CLIENT_ID: '123' }), null);

      assert.throws(
        () =>
          loadWebAuthConfig({
            NODE_ENV: 'production',
            DISCORD_CLIENT_ID: '123',
            DISCORD_CLIENT_SECRET: 'secret',
          }),
        /DISCORD_OAUTH_REDIRECT_URI is required/
      );

      assert.throws(
        () =>
          loadWebAuthConfig({
            NODE_ENV: 'production',
            DISCORD_CLIENT_ID: '123',
            DISCORD_CLIENT_SECRET: 'secret',
            DISCORD_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/auth/discord/callback',
            PURRMISSION_WEB_ORIGIN: 'http://localhost:5173',
            WEB_SESSION_DIGEST_KEY: SESSION_KEY_HEX,
            WEB_OAUTH_ATTEMPT_KEY: OAUTH_KEY_HEX,
            WEB_CSRF_HMAC_KEY: CSRF_KEY_HEX,
          }),
        /must use https: in production/
      );

      assert.throws(
        () =>
          loadWebAuthConfig({
            NODE_ENV: 'production',
            DISCORD_CLIENT_ID: '123',
            DISCORD_CLIENT_SECRET: 'secret',
            DISCORD_OAUTH_REDIRECT_URI: REDIRECT_URI_HTTPS,
            PURRMISSION_WEB_ORIGIN: WEB_ORIGIN_HTTPS,
            WEB_SESSION_DIGEST_KEY: SESSION_KEY_HEX,
            WEB_OAUTH_ATTEMPT_KEY: SESSION_KEY_HEX,
            WEB_CSRF_HMAC_KEY: CSRF_KEY_HEX,
          }),
        /purpose-separated/
      );

      const loaded = loadWebAuthConfig({
        NODE_ENV: 'production',
        DISCORD_CLIENT_ID: '123',
        DISCORD_CLIENT_SECRET: 'secret',
        DISCORD_OAUTH_REDIRECT_URI: REDIRECT_URI_HTTPS,
        PURRMISSION_WEB_ORIGIN: WEB_ORIGIN_HTTPS,
        WEB_SESSION_DIGEST_KEY: SESSION_KEY_HEX,
        WEB_OAUTH_ATTEMPT_KEY: OAUTH_KEY_HEX,
        WEB_CSRF_HMAC_KEY: CSRF_KEY_HEX,
      });
      assert.ok(loaded);
      assert.equal(loaded.secureCookies, true);
      assert.equal(loaded.sessionCookieName, PROD_SESSION_COOKIE_NAME);
      assert.equal(loaded.oauthCookieName, PROD_OAUTH_COOKIE_NAME);
    });
  });
});
