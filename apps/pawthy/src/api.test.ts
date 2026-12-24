import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  apiClient,
  apiRequest,
  buildApiUrl,
  DEFAULT_REQUEST_TIMEOUT_MS,
  isPawthyApiError,
  PawthyApiError,
} from './api.js';
import { createPawthyCorrelationContext } from './correlation.js';

function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  return new Headers(headers).get(name) ?? undefined;
}

describe('API Client (native fetch)', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  describe('buildApiUrl', () => {
    it('strips trailing slashes and URI-encodes every segment', () => {
      const url = buildApiUrl('https://api.example.com///', [
        'api',
        'projects',
        'proj/with spaces?x=1',
        'environments',
        'env#hash',
      ]);
      assert.strictEqual(
        url,
        'https://api.example.com/api/projects/proj%2Fwith%20spaces%3Fx%3D1/environments/env%23hash'
      );
    });
  });

  it('propagates Authorization, JSON Content-Type, correlation headers, and timeout signal', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const correlation = createPawthyCorrelationContext();

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': 'server-corr-id',
        },
      });
    });

    const res = await apiClient.post<{ ok: boolean }>(
      'https://api.example.com/api/test',
      { hello: 'world' },
      { token: 'tok-abc', correlation }
    );

    assert.strictEqual(capturedUrl, 'https://api.example.com/api/test');
    assert.strictEqual(capturedInit?.method, 'POST');
    assert.strictEqual(capturedInit?.body, JSON.stringify({ hello: 'world' }));
    assert.strictEqual(getHeader(capturedInit?.headers, 'authorization'), 'Bearer tok-abc');
    assert.strictEqual(getHeader(capturedInit?.headers, 'content-type'), 'application/json');
    assert.strictEqual(getHeader(capturedInit?.headers, 'x-causation-id'), correlation.commandId);
    assert.match(getHeader(capturedInit?.headers, 'x-correlation-id') || '', /^[0-9a-f-]{36}$/);
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.data, { ok: true });
    assert.strictEqual(res.correlationId, 'server-corr-id');
    assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 0);
  });

  it('handles 204 No Content without attempting JSON parse', async () => {
    mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));

    const res = await apiClient.delete('https://api.example.com/api/auth/credentials/cred-1');
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.data, undefined);
  });

  it('handles plain-text non-JSON 200 responses safely', async () => {
    mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response('plain-ok', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
    );

    const res = await apiClient.get<string>('https://api.example.com/health');
    assert.strictEqual(res.data, 'plain-ok');
  });

  it('throws typed PawthyApiError on HTTP errors with status, code, data, retryAfter, and correlationId', async () => {
    mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(JSON.stringify({ error: 'slow_down', message: 'Too many requests' }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '2',
            'x-correlation-id': 'corr-429',
          },
        })
    );

    await assert.rejects(
      () => apiClient.get('https://api.example.com/api/requests/req-1'),
      (error: unknown) => {
        assert.ok(error instanceof PawthyApiError);
        assert.ok(isPawthyApiError(error));
        assert.strictEqual(error.status, 429);
        assert.strictEqual(error.code, 'slow_down');
        assert.strictEqual(error.message, 'Too many requests');
        assert.strictEqual(error.retryAfter, '2');
        assert.strictEqual(error.correlationId, 'corr-429');
        assert.strictEqual(error.isTimeout, false);
        assert.strictEqual(error.isNetworkError, false);
        return true;
      }
    );
  });

  it('maps TimeoutError into PawthyApiError with isTimeout: true', async () => {
    mock.method(globalThis, 'fetch', async () => {
      const err = new Error('The operation timed out.');
      err.name = 'TimeoutError';
      throw err;
    });

    await assert.rejects(
      () => apiRequest('https://api.example.com/slow', { timeoutMs: 25 }),
      (error: unknown) => {
        assert.ok(isPawthyApiError(error));
        assert.strictEqual(error.isTimeout, true);
        assert.strictEqual(error.isNetworkError, false);
        assert.strictEqual(error.status, undefined);
        assert.match(error.message, /timed out after 25ms/);
        return true;
      }
    );
  });

  it('maps network errors into PawthyApiError with isNetworkError: true', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed');
    });

    await assert.rejects(
      () => apiClient.get('https://api.example.com/offline'),
      (error: unknown) => {
        assert.ok(isPawthyApiError(error));
        assert.strictEqual(error.isTimeout, false);
        assert.strictEqual(error.isNetworkError, true);
        assert.strictEqual(error.status, undefined);
        assert.strictEqual(error.message, 'fetch failed');
        return true;
      }
    );
  });
});
