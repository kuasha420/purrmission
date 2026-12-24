import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApiClient, isApiError, normalizeWebSessionResponse } from './client.js';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const headers = new Headers({
    'content-type': 'application/json',
    ...init.headers,
  });
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

describe('ApiClient zero-trust CSRF and 401 cache purge', () => {
  it('hydrates CSRF token in memory from GET /api/auth/session and sends X-CSRF-Token on unsafe methods', async () => {
    const calls: Array<{
      url: string;
      method: string;
      credentials?: RequestCredentials;
      headers: Headers;
    }> = [];

    const client = createApiClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          credentials: init?.credentials,
          headers,
        });

        if (url === '/api/auth/session') {
          return jsonResponse({
            sessionId: 'sess-1',
            discordUserId: '123456789012345678',
            user: {
              id: '123456789012345678',
              username: 'operator',
              globalName: 'Vault Operator',
              avatarUrl: null,
            },
            csrfToken: 'csrf-hmac-token-abc',
            createdAt: '2026-12-24T18:00:00.000Z',
            expiresAt: '2026-12-25T06:00:00.000Z',
            recentAuthAt: '2026-12-24T18:00:00.000Z',
          });
        }

        if (url === '/api/projects' && init?.method === 'POST') {
          return jsonResponse({ id: 'proj-1', name: 'Prod Vault' }, { status: 201 });
        }

        return jsonResponse({ items: [] });
      },
    });

    const session = await client.hydrateSession();
    assert.ok(session);
    assert.equal(session.discordUserId, '123456789012345678');
    assert.equal(client.hasCsrfToken(), true);

    await client.get('/api/projects', { cacheKey: 'projects:list' });
    await client.post(
      '/api/projects',
      { name: 'Prod Vault' },
      { headers: { Authorization: 'Bearer should-be-stripped' } }
    );

    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.credentials, 'include');
    assert.equal(calls[1]?.headers.get('x-csrf-token'), null);
    assert.equal(calls[2]?.credentials, 'include');
    assert.equal(calls[2]?.headers.get('x-csrf-token'), 'csrf-hmac-token-abc');
    assert.equal(calls[2]?.headers.get('authorization'), null);
  });

  it('wipes CSRF token, query cache, ephemeral secret cache, and external invalidators on 401', async () => {
    const client = createApiClient({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/auth/session') {
          return jsonResponse({
            sessionId: 'sess-2',
            discordUserId: '999999999999999999',
            csrfToken: 'csrf-live-token',
          });
        }
        return jsonResponse(
          { code: 'SESSION_REVOKED', message: 'Session revoked' },
          { status: 401, headers: { 'x-correlation-id': 'corr-401' } }
        );
      },
    });

    await client.hydrateSession();
    client.setCachedQuery('projects:list', [{ id: 'p1' }]);
    client.setEphemeralSecret('secret:db_url', 'postgres://ephemeral');

    let externalPurged = false;
    let unauthorizedError: ApiError | null = null;
    client.registerCacheInvalidator(() => {
      externalPurged = true;
    });
    client.onUnauthorized((err) => {
      unauthorizedError = err;
    });

    await assert.rejects(
      () => client.post('/api/projects/p1/environments/e1/secrets/reveal', { keys: ['DB_URL'] }),
      (error: unknown) => {
        assert.ok(isApiError(error));
        assert.equal(error.status, 401);
        assert.equal(error.isUnauthorized, true);
        assert.equal(error.code, 'SESSION_REVOKED');
        assert.equal(error.correlationId, 'corr-401');
        return true;
      }
    );

    assert.equal(client.hasCsrfToken(), false);
    assert.equal(client.getCachedQuery('projects:list'), undefined);
    assert.equal(client.getEphemeralSecret('secret:db_url'), undefined);
    assert.equal(externalPurged, true);
    assert.ok(unauthorizedError);
  });

  it('preserves session state on 403, 404, 409, and 429 and parses Retry-After', async () => {
    const responses = [
      jsonResponse({ code: 'FORBIDDEN', message: 'Denied' }, { status: 403 }),
      jsonResponse({ code: 'NOT_FOUND', message: 'Hidden' }, { status: 404 }),
      jsonResponse({ code: 'STALE_VERSION', message: 'Conflict' }, { status: 409 }),
      jsonResponse(
        { code: 'RATE_LIMITED', message: 'Slow down' },
        { status: 429, headers: { 'retry-after': '42' } }
      ),
    ];
    let index = 0;

    const client = createApiClient({
      fetchImpl: async () => {
        const next = responses[index];
        index += 1;
        return next ?? jsonResponse({}, { status: 500 });
      },
    });

    client.setCsrfToken('csrf-keep-alive');
    client.setCachedQuery('keep:me', { ok: true });

    let unauthorizedFired = false;
    client.onUnauthorized(() => {
      unauthorizedFired = true;
    });

    for (const expectedStatus of [403, 404, 409, 429]) {
      await assert.rejects(
        () => client.get('/api/protected'),
        (error: unknown) => {
          assert.ok(isApiError(error));
          assert.equal(error.status, expectedStatus);
          if (expectedStatus === 429) {
            assert.equal(error.isRateLimited, true);
            assert.equal(error.retryAfterSeconds, 42);
          }
          return true;
        }
      );
    }

    assert.equal(unauthorizedFired, false);
    assert.equal(client.hasCsrfToken(), true);
    assert.deepEqual(client.getCachedQuery('keep:me'), { ok: true });
  });

  it('fails closed when CSRF token cannot be hydrated before an unsafe request', async () => {
    const client = createApiClient({
      fetchImpl: async () => jsonResponse({ authenticated: false }, { status: 401 }),
    });

    await assert.rejects(
      () => client.delete('/api/auth/sessions/sess-1'),
      (error: unknown) => {
        assert.ok(isApiError(error));
        assert.equal(error.status, 401);
        assert.equal(error.code, 'CSRF_TOKEN_MISSING');
        return true;
      }
    );
  });

  it('always purges in-memory caches on logout even when network fails', async () => {
    const client = createApiClient({
      fetchImpl: async () => {
        throw new Error('Network unreachable');
      },
    });

    client.setCsrfToken('csrf-logout-token');
    client.setCachedQuery('approvals', [{ id: 'req-1' }]);
    client.setEphemeralSecret('totp:1', '123456');

    await assert.rejects(() => client.logout(), /Network unreachable/);

    assert.equal(client.hasCsrfToken(), false);
    assert.equal(client.getCachedQuery('approvals'), undefined);
    assert.equal(client.getEphemeralSecret('totp:1'), undefined);
  });

  it('preserves top-level approvalAvailable on 403 errors and parses NDJSON export text', async () => {
    const client = createApiClient({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/secrets/reveal')) {
          return jsonResponse(
            {
              error: 'INSUFFICIENT_PERMISSIONS',
              approvalAvailable: true,
              message: 'Direct secret read denied.',
            },
            { status: 403 }
          );
        }
        return new Response('{"id":"evt-1"}\n{"id":"evt-2"}\n', {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
        });
      },
    });
    client.setCsrfToken('csrf-test-token');

    await assert.rejects(
      () => client.post('/api/projects/p1/environments/e1/secrets/reveal', { keys: ['DB_URL'] }),
      (error: unknown) => {
        assert.ok(isApiError(error));
        assert.equal(error.status, 403);
        assert.equal(error.details?.approvalAvailable, true);
        return true;
      }
    );

    const ndjson = await client.post<string>('/api/audit/export', {
      scopeType: 'PROJECT',
      scopeId: 'p1',
      format: 'ndjson',
    });
    assert.equal(ndjson, '{"id":"evt-1"}\n{"id":"evt-2"}\n');
  });

  it('enforces LRU capacity eviction and TTL expiration on #queryCache', () => {
    let nowMs = 1_000;
    const client = createApiClient({
      maxQueryCacheEntries: 2,
      queryCacheTtlMs: 500,
      now: () => nowMs,
    });

    client.setCachedQuery('k1', 'v1');
    client.setCachedQuery('k2', 'v2');
    // Touch k1 so k2 becomes least-recently-used
    assert.equal(client.getCachedQuery('k1'), 'v1');

    // Adding k3 evicts k2, preserving k1
    client.setCachedQuery('k3', 'v3');
    assert.equal(client.getCachedQuery('k2'), undefined);
    assert.equal(client.getCachedQuery('k1'), 'v1');
    assert.equal(client.getCachedQuery('k3'), 'v3');

    // Advance past TTL -> entries expire
    nowMs += 500;
    assert.equal(client.getCachedQuery('k1'), undefined);
    assert.equal(client.getCachedQuery('k3'), undefined);
  });

  it('enforces bounded LRU capacity, mandatory auto-expiry timer, and clearCaches() on #secretCache', async () => {
    const client = createApiClient({
      maxSecretCacheEntries: 2,
      secretCacheTtlMs: 35,
    });

    client.setEphemeralSecret('s1', 'val-1');
    client.setEphemeralSecret('s2', 'val-2');
    // Touch s1 so s2 is evicted when s3 is added
    assert.equal(client.getEphemeralSecret('s1'), 'val-1');
    client.setEphemeralSecret('s3', 'val-3');
    assert.equal(client.getEphemeralSecret('s2'), undefined);
    assert.equal(client.getEphemeralSecret('s1'), 'val-1');
    assert.equal(client.getEphemeralSecret('s3'), 'val-3');

    // Auto-expiry timer deletes secrets automatically without manual polling
    await new Promise((resolve) => setTimeout(resolve, 55));
    assert.equal(client.getEphemeralSecret('s1'), undefined);
    assert.equal(client.getEphemeralSecret('s3'), undefined);

    // clearCaches() cancels pending timers and wipes both query and secret caches
    client.setCachedQuery('q1', { ok: true });
    client.setEphemeralSecret('s4', 'val-4', 30_000);
    client.clearCaches();
    assert.equal(client.getCachedQuery('q1'), undefined);
    assert.equal(client.getEphemeralSecret('s4'), undefined);
  });

  it('builds safe Discord CDN avatarUrl from user.avatar hash and rejects unsafe values', () => {
    const safeSession = normalizeWebSessionResponse({
      authenticated: true,
      sessionId: 'sess-avatar',
      csrfToken: 'csrf-123',
      user: {
        id: '123456789012345678',
        username: 'alice',
        globalName: 'Alice',
        avatar: 'a_0123456789abcdef',
      },
    });
    assert.ok(safeSession);
    assert.equal(
      safeSession.user.avatarUrl,
      'https://cdn.discordapp.com/avatars/123456789012345678/a_0123456789abcdef.png'
    );

    const unsafeSession = normalizeWebSessionResponse({
      authenticated: true,
      sessionId: 'sess-bad-avatar',
      csrfToken: 'csrf-123',
      user: {
        id: '123456789012345678',
        username: 'mallory',
        globalName: null,
        avatar: '../../evil?x=1',
      },
    });
    assert.ok(unsafeSession);
    assert.equal(unsafeSession.user.avatarUrl, null);
  });
});
