import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { PROD_OAUTH_COOKIE_NAME, PROD_SESSION_COOKIE_NAME } from '../config/webAuth.js';
import {
  createWebAuthTestHarness,
  CSRF_KEY_HEX,
  CSRF_KEY_OLD_HEX,
  extractCookieValue,
  findSetCookie,
  makeWebAuthConfig,
  SESSION_KEY_HEX,
  SESSION_KEY_OLD_HEX,
  WEB_ORIGIN_HTTPS,
  type WebAuthTestHarness,
} from '../test/webAuthTestHelper.js';

describe('Web Auth Sessions, Recent-Auth Rotation & Key-Ring Lifecycle (Real SQLite)', () => {
  let harness: WebAuthTestHarness;

  beforeEach(() => {
    harness = createWebAuthTestHarness('web-auth-sessions');
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  describe('recent-auth same-user check, rotation, and requireRecentAuth', () => {
    it('enforces 5-minute recent-auth window, rejects cross-user recent-auth without switching accounts, and rotates session on same-user match', async () => {
      const initial = await harness.performLogin();
      const initialCookie = `${PROD_SESSION_COOKIE_NAME}=${initial.sessionSecret}`;

      const session1 = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: initialCookie },
        })
      ).json();

      // Within 5m: recent-auth protected route succeeds
      const recentOk = await harness.server.inject({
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
      harness.currentTimeMs += 6 * 60 * 1000;
      const recentExpired = await harness.server.inject({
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
      const noSessionRecent = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/discord/login?purpose=recent-auth',
      });
      assert.equal(noSessionRecent.statusCode, 401);

      // Mint a web bearer on the initial session before attempting rotation
      const minted = (
        await harness.server.inject({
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
      harness.nextProfile = {
        id: '999999999999999999',
        username: 'mallory',
        globalName: 'Mallory',
        avatar: null,
      };
      const mismatchRecent = await harness.performLogin({
        purpose: 'recent-auth',
        returnTo: '/projects',
        existingSessionCookie: initial.sessionSecret,
      });
      assert.equal(mismatchRecent.callbackRes.statusCode, 403);
      assert.equal(mismatchRecent.callbackRes.json().error, 'oauth_identity_mismatch');
      assert.equal(mismatchRecent.sessionSecret, undefined);

      // Original session must still belong to Alice (not switched to Mallory)
      const stillAlice = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: initialCookie },
      });
      assert.equal(stillAlice.statusCode, 200);
      assert.equal(stillAlice.json().user.id, '123456789012345678');

      // Now perform recent-auth with the SAME user (Alice) -> rotates session ID, secret, CSRF
      harness.nextProfile = {
        id: '123456789012345678',
        username: 'alice',
        globalName: 'Alice Vault',
        avatar: 'a_1234567890abcdef',
      };
      const rotated = await harness.performLogin({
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
      const oldSessionRes = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: initialCookie },
      });
      assert.equal(oldSessionRes.statusCode, 401);

      const oldBearerRes = await harness.server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(oldBearerRes.statusCode, 401);

      // New rotated session has new ID, new CSRF, preserved absolute deadline, and fresh recentAuthAt
      const newCookie = `${PROD_SESSION_COOKIE_NAME}=${rotated.sessionSecret}`;
      const session2 = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: newCookie },
        })
      ).json();
      assert.notEqual(session2.sessionId, session1.sessionId);
      assert.notEqual(session2.csrfToken, session1.csrfToken);
      assert.equal(session2.absoluteExpiresAt, session1.absoluteExpiresAt);
      assert.equal(session2.recentAuthValid, true);
      const rotatedDbRow = await harness.db.prisma.webSession.findUnique({
        where: { id: session2.sessionId },
      });
      assert.equal(rotatedDbRow?.csrfVersion, 2);

      const recentOkAgain = await harness.server.inject({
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
      const initial = await harness.performLogin();
      assert.ok(initial.sessionSecret);
      const initialCookie = `${PROD_SESSION_COOKIE_NAME}=${initial.sessionSecret}`;

      const initialSessionInfo = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: initialCookie },
        })
      ).json();
      const initiatingSessionId = String(initialSessionInfo.sessionId);

      // Start recent-auth OAuth flow while session is active
      const loginRes = await harness.server.inject({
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

      const sessionsBefore = await harness.db.prisma.webSession.count();

      // Simulate exact TOCTOU race: initiating session is active when findSessionById returns,
      // then concurrently revoked before runTransaction executes revokeSessionWithBearers.
      const originalFindSessionById = harness.db.repositories.webSessions.findSessionById.bind(
        harness.db.repositories.webSessions
      );
      let injectedConcurrentRevoke = false;
      harness.db.repositories.webSessions.findSessionById = async (id, tx) => {
        const snapshot = await originalFindSessionById(id, tx);
        if (!injectedConcurrentRevoke && id === initiatingSessionId && snapshot) {
          injectedConcurrentRevoke = true;
          await harness.db.repositories.webSessions.revokeSessionWithBearers(
            initiatingSessionId,
            'concurrent-logout',
            new Date(harness.currentTimeMs)
          );
        }
        return snapshot;
      };

      try {
        const callbackRes = await harness.server.inject({
          method: 'GET',
          url: `/api/auth/discord/callback?code=oauth-race-code&state=${encodeURIComponent(state)}`,
          headers: {
            cookie: `${PROD_OAUTH_COOKIE_NAME}=${oauthSecret}; ${initialCookie}`,
          },
        });
        assert.equal(callbackRes.statusCode, 401);
        assert.equal(findSetCookie(callbackRes.headers, PROD_SESSION_COOKIE_NAME), undefined);
      } finally {
        harness.db.repositories.webSessions.findSessionById = originalFindSessionById;
      }

      assert.equal(injectedConcurrentRevoke, true);
      const sessionsAfter = await harness.db.prisma.webSession.count();
      assert.equal(
        sessionsAfter,
        sessionsBefore,
        'Transaction MUST abort without creating a replacement session when initiating session was concurrently revoked'
      );
    });
  });

  describe('logout, session inventory, and atomic cascade bearer revocation', () => {
    it('revokes session and child web bearers on POST /api/auth/logout and clears session cookie', async () => {
      const login = await harness.performLogin();
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;
      const sessionInfo = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: cookieHeader },
        })
      ).json();

      const minted = (
        await harness.server.inject({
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
      const beforeLogout = await harness.server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(beforeLogout.statusCode, 200);

      // Logout requires Origin + CSRF
      const logoutRes = await harness.server.inject({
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
      const afterSession = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(afterSession.statusCode, 401);

      const afterBearer = await harness.server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { authorization: `Bearer ${minted.access_token}` },
      });
      assert.equal(afterBearer.statusCode, 401);
    });

    it('lists and revokes only own sessions (session.view-own / session.revoke-own) and denies Pawthy tokens', async () => {
      const alice1 = await harness.performLogin();
      const alice2 = await harness.performLogin();

      harness.nextProfile = {
        id: '222222222222222222',
        username: 'bob',
        globalName: 'Bob',
        avatar: null,
      };
      const bob = await harness.performLogin();

      const alice1Cookie = `${PROD_SESSION_COOKIE_NAME}=${alice1.sessionSecret}`;
      const alice2Cookie = `${PROD_SESSION_COOKIE_NAME}=${alice2.sessionSecret}`;
      const bobCookie = `${PROD_SESSION_COOKIE_NAME}=${bob.sessionSecret}`;

      const alice1Info = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: alice1Cookie },
        })
      ).json();
      const alice2Info = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: alice2Cookie },
        })
      ).json();
      const bobInfo = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: bobCookie },
        })
      ).json();

      // Mint a web bearer on alice2 to verify cascade revocation via DELETE /api/auth/sessions/:id
      const alice2Bearer = (
        await harness.server.inject({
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
      const listRes = await harness.server.inject({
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
      const revokeBob = await harness.server.inject({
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
      const bobCheck = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: bobCookie },
      });
      assert.equal(bobCheck.statusCode, 200);

      // Alice revokes alice2 -> revokes alice2 and its child bearer while alice1 stays active
      const revokeAlice2 = await harness.server.inject({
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
          await harness.server.inject({
            method: 'GET',
            url: '/api/auth/session',
            headers: { cookie: alice2Cookie },
          })
        ).statusCode,
        401
      );
      assert.equal(
        (
          await harness.server.inject({
            method: 'GET',
            url: '/api/projects',
            headers: { authorization: `Bearer ${alice2Bearer.access_token}` },
          })
        ).statusCode,
        401
      );
      assert.equal(
        (
          await harness.server.inject({
            method: 'GET',
            url: '/api/auth/session',
            headers: { cookie: alice1Cookie },
          })
        ).statusCode,
        200
      );

      // Pawthy CLI token lacks session.view-own and session.revoke-own
      const flow = await harness.services.auth.initiateDeviceFlow();
      await harness.services.auth.approveSession(flow.userCode, '123456789012345678');
      const pawthy = await harness.services.auth.exchangeCodeForToken(flow.deviceCode);
      assert.ok(pawthy);

      const pawthySessions = await harness.server.inject({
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
      await harness.rebuildServer(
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

      const login = await harness.performLogin();
      const cookieHeader = `${PROD_SESSION_COOKIE_NAME}=${login.sessionSecret}`;
      const oldSessionInfo = (
        await harness.server.inject({
          method: 'GET',
          url: '/api/auth/session',
          headers: { cookie: cookieHeader },
        })
      ).json();

      // Rotate to v1 active keys while retaining v0 in historical ring
      await harness.rebuildServer(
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
      const rotatedUse = await harness.server.inject({
        method: 'POST',
        url: '/api/auth/discord/token',
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN_HTTPS,
          'x-csrf-token': oldSessionInfo.csrfToken,
        },
      });
      assert.equal(rotatedUse.statusCode, 201);

      const dbSession = await harness.db.prisma.webSession.findUnique({
        where: { id: oldSessionInfo.sessionId },
      });
      assert.equal(dbSession?.digestKeyId, 'web-session-v1');

      // Advance clock 31 minutes without activity -> idle expiry triggers
      harness.currentTimeMs += 31 * 60 * 1000;
      const expiredRes = await harness.server.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: cookieHeader },
      });
      assert.equal(expiredRes.statusCode, 401);
    });
  });
});
