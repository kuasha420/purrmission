import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApiClient, isApiError } from './client.js';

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
});
