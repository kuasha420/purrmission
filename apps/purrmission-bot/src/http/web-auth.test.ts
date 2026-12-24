import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  DEV_OAUTH_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  loadWebAuthConfig,
  PROD_OAUTH_COOKIE_NAME,
  PROD_SESSION_COOKIE_NAME,
} from '../config/webAuth.js';
import { normalizeReturnTo } from '../domain/services/web-auth.service.js';
import {
  createWebAuthTestHarness,
  CSRF_KEY_HEX,
  extractCookieValue,
  findSetCookie,
  makeWebAuthConfig,
  OAUTH_KEY_HEX,
  REDIRECT_URI_HTTPS,
  SESSION_KEY_HEX,
  WEB_ORIGIN_HTTPS,
  type WebAuthTestHarness,
} from '../test/webAuthTestHelper.js';

describe('Web OAuth & Browser Session Backend (Real SQLite)', () => {
  let harness: WebAuthTestHarness;

  beforeEach(() => {
    harness = createWebAuthTestHarness('web-auth');
  });

  afterEach(async () => {
    await harness.cleanup();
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
        const res = await harness.server.inject({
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
      const result = await harness.performLogin({ returnTo: '/projects?view=all' });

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
      assert.equal(harness.exchangeCallCount, 1);
    });

    it('uses non-__Host- dev cookies on local HTTP localhost without Secure flag', async () => {
      await harness.rebuildServer(makeWebAuthConfig({ secureCookies: false }));

      const result = await harness.performLogin({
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
      const first = await harness.performLogin({ returnTo: '/projects' });
      assert.equal(first.callbackRes.statusCode, 302);
      assert.equal(harness.exchangeCallCount, 1);

      const replayRes = await harness.server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=replayed-code&state=${encodeURIComponent(first.state)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=${first.oauthSecret}`,
        },
      });
      assert.equal(replayRes.statusCode, 401);
      assert.equal(
        harness.exchangeCallCount,
        1,
        'Discord code exchange MUST NOT be called on replay'
      );

      // 2. Attempt cookie mismatch
      const login2 = await harness.server.inject({ method: 'GET', url: '/api/auth/discord/login' });
      const state2 = new URL(String(login2.headers.location)).searchParams.get('state');
      assert.ok(state2);
      const mismatchRes = await harness.server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=code-mismatch&state=${encodeURIComponent(state2)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=wrong-cookie-secret`,
        },
      });
      assert.equal(mismatchRes.statusCode, 401);
      assert.equal(
        harness.exchangeCallCount,
        1,
        'Discord code exchange MUST NOT be called on mismatch'
      );
      assert.ok(
        findSetCookie(mismatchRes.headers, PROD_OAUTH_COOKIE_NAME)?.includes(
          `${PROD_OAUTH_COOKIE_NAME}=;`
        )
      );

      // 3. Expired OAuth attempt (>10m)
      const login3 = await harness.server.inject({ method: 'GET', url: '/api/auth/discord/login' });
      const state3 = new URL(String(login3.headers.location)).searchParams.get('state');
      assert.ok(state3);
      const oauthCookie3Header = findSetCookie(login3.headers, PROD_OAUTH_COOKIE_NAME);
      assert.ok(oauthCookie3Header);
      const oauthCookie3 = extractCookieValue(oauthCookie3Header, PROD_OAUTH_COOKIE_NAME);
      harness.currentTimeMs += 11 * 60 * 1000;
      const expiredRes = await harness.server.inject({
        method: 'GET',
        url: `/api/auth/discord/callback?code=code-expired&state=${encodeURIComponent(state3)}`,
        headers: {
          cookie: `${PROD_OAUTH_COOKIE_NAME}=${oauthCookie3}`,
        },
      });
      assert.equal(expiredRes.statusCode, 401);
      assert.equal(
        harness.exchangeCallCount,
        1,
        'Discord code exchange MUST NOT be called on expiry'
      );

      // 4. Invalid non-snowflake ID from Discord /users/@me
      harness.nextProfile = {
        id: 'not-a-snowflake',
        username: 'bad',
        globalName: null,
        avatar: null,
      };
      const badSnowflake = await harness.performLogin();
      assert.equal(badSnowflake.callbackRes.statusCode, 401);
      assert.equal(badSnowflake.sessionSecret, undefined);

      // Verify audit trail contains replay & failure events and NEVER leaks secrets/codes/states
      const auditRows = await harness.db.prisma.auditLog.findMany();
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
      const login = await harness.performLogin();
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;

      const sessionRes1 = await harness.server.inject({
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
      const sessionRes2 = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(sessionRes2.statusCode, 200);
      assert.equal(sessionRes2.json().csrfToken, body1.csrfToken);

      // Unsafe POST without Origin -> 403
      const noOrigin = await harness.server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: { cookie: cookieHeader, 'x-csrf-token': body1.csrfToken },
      });
      assert.equal(noOrigin.statusCode, 403);

      // Unsafe POST with Origin: null -> 403
      const nullOrigin = await harness.server.inject({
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
      const wrongOrigin = await harness.server.inject({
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
      const noCsrf = await harness.server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
        },
      });
      assert.equal(noCsrf.statusCode, 403);

      // Unsafe POST with invalid CSRF -> 403
      const badCsrf = await harness.server.inject({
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
      const validMint = await harness.server.inject({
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
      const login = await harness.performLogin();
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;

      // Mint a valid Pawthy token too
      const flow = await harness.services.auth.initiateDeviceFlow();
      await harness.services.auth.approveSession(flow.userCode, '123456789012345678');
      const exchanged = await harness.services.auth.exchangeCodeForToken(flow.deviceCode);
      assert.ok(exchanged);

      const ambiguousRes = await harness.server.inject({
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
      const cookieOnly = await harness.server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { cookie: cookieHeader },
      });
      assert.equal(cookieOnly.statusCode, 200);

      const bearerOnly = await harness.server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${exchanged.token}` },
      });
      assert.equal(bearerOnly.statusCode, 200);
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
