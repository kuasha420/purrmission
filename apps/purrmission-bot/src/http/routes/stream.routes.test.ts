import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import cookie from '@fastify/cookie';
import fastify, { type FastifyInstance } from 'fastify';
import {
  DEV_OAUTH_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  type WebAuthConfig,
} from '../../config/webAuth.js';
import { createInMemoryRepositories } from '../../domain/repositories.mock.js';
import type { Repositories } from '../../domain/repositories.js';
import { createServices, type Services } from '../../domain/services.js';
import { computeKeyedDigestRecord } from '../../domain/crypto.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { ApprovalEventBroker, type ApprovalEvent } from '../../domain/events/approval-events.js';
import { RateLimiter } from '../../infra/rateLimit.js';
import { createAuthenticateHook } from '../auth.js';
import { registerErrorHandler, registerValidatorCompiler } from '../errors.js';
import { registerRequestRoutes } from './requests.routes.js';
import { registerStreamRoutes } from './stream.routes.js';

const EXPECTED_EVENT_KEYS = [
  'action',
  'eventType',
  'requestId',
  'requesterId',
  'resourceId',
  'status',
  'updatedAt',
];

interface ParsedSseStream {
  events: ApprovalEvent[];
  comments: string[];
}

/**
 * Helper that reads an SSE Response stream until either EOF or a predicate returns true.
 */
async function collectSse(
  response: Response,
  options: {
    stopWhen?: (state: ParsedSseStream) => boolean;
    timeoutMs?: number;
    abortController?: AbortController;
  } = {}
): Promise<ParsedSseStream> {
  const result: ParsedSseStream = { events: [], comments: [] };
  const body = response.body;
  if (!body) {
    return result;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const timeoutMs = options.timeoutMs ?? 3_000;
  const timer = setTimeout(() => {
    options.abortController?.abort();
    void reader.cancel().catch(() => {});
  }, timeoutMs);

  const flushData = (): void => {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join('\n');
    dataLines = [];
    result.events.push(JSON.parse(payload) as ApprovalEvent);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          flushData();
        } else if (line.startsWith(':')) {
          result.comments.push(line.slice(1).trim());
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
        idx = buffer.indexOf('\n');
      }
      if (options.stopWhen && options.stopWhen(result)) {
        break;
      }
    }
    flushData();
  } catch {
    // Expected when aborted by caller or timeout
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return result;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  intervalMs = 10
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe('SSE Stream Routes (/api/requests/:id/stream & /api/approvals/stream)', () => {
  let server: FastifyInstance;
  let baseUrl: string;
  let repositories: Repositories;
  let services: Services;
  let streamLimiter: RateLimiter;
  let resourceAId: string;
  let resourceBId: string;

  const ownerId = 'user-owner-sse';
  const guardianId = 'user-guardian-sse';
  const requesterId = 'user-requester-sse';
  const outsiderId = 'user-outsider-sse';
  const noScopeUserId = 'user-noscope-sse';

  const ownerToken = 'pawthy-owner-sse-token';
  const guardianToken = 'pawthy-guardian-sse-token';
  const requesterToken = 'pawthy-requester-sse-token';
  const outsiderToken = 'pawthy-outsider-sse-token';
  const noScopeToken = 'pawthy-noscope-sse-token';

  async function seedToken(token: string, userId: string, scopes: string[]) {
    const digest = computeKeyedDigestRecord(token, 'PAWTHY_TOKEN');
    return repositories.credentials.create({
      type: 'PAWTHY_TOKEN',
      subjectId: userId,
      name: `SSE token ${userId}`,
      digest: digest.digest,
      digestKeyId: digest.keyId,
      prefix: token.slice(0, 8),
      scopes,
      audience: 'cli',
      targetType: 'ACCOUNT',
      targetId: userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      revokedAt: null,
      revokedReason: null,
    });
  }

  function makeTestWebAuthConfig(): WebAuthConfig {
    const sessionKey = Buffer.from('41'.repeat(32), 'hex');
    const oauthKey = Buffer.from('42'.repeat(32), 'hex');
    const csrfKey = Buffer.from('43'.repeat(32), 'hex');
    return {
      discordClientId: '123456789012345678',
      discordClientSecret: 'test-secret',
      discordOAuthRedirectUri: 'http://localhost:3000/api/auth/discord/callback',
      webOrigin: 'http://localhost:5173',
      secureCookies: false,
      sessionCookieName: DEV_SESSION_COOKIE_NAME,
      oauthCookieName: DEV_OAUTH_COOKIE_NAME,
      sessionIdleTtlSeconds: 1800,
      sessionAbsoluteTtlSeconds: 43200,
      oauthAttemptTtlSeconds: 600,
      webBearerMaxTtlSeconds: 300,
      recentAuthWindowSeconds: 300,
      sessionDigestKeys: {
        activeKeyId: 'ws-v1',
        activeKey: sessionKey,
        keys: new Map([['ws-v1', sessionKey]]),
      },
      oauthAttemptKeys: {
        activeKeyId: 'wo-v1',
        activeKey: oauthKey,
        keys: new Map([['wo-v1', oauthKey]]),
      },
      csrfHmacKeys: {
        activeKeyId: 'wc-v1',
        activeKey: csrfKey,
        keys: new Map([['wc-v1', csrfKey]]),
      },
    };
  }

  async function createTestServer(opts?: {
    broker?: ApprovalEventBroker;
    keepAliveIntervalMs?: number;
    rateLimiter?: RateLimiter;
  }): Promise<{ instance: FastifyInstance; url: string }> {
    const instance = fastify({ logger: false, forceCloseConnections: true });
    await instance.register(cookie);
    registerValidatorCompiler(instance);
    registerErrorHandler(instance);
    const authenticate = createAuthenticateHook(services);
    registerRequestRoutes(instance, services, authenticate);
    registerStreamRoutes(instance, services, authenticate, {
      rateLimiter: streamLimiter,
      ...opts,
    });
    const address = await instance.listen({ port: 0, host: '127.0.0.1' });
    return { instance, url: address };
  }

  beforeEach(async () => {
    repositories = createInMemoryRepositories();
    streamLimiter = new RateLimiter(60_000, 100);
    services = createServices({
      repositories,
      rateLimiter: streamLimiter,
      webAuthConfig: makeTestWebAuthConfig(),
    });

    await seedToken(ownerToken, ownerId, [
      'resource.view',
      'request.create',
      'request.view-own',
      'request.queue.view',
      'request.decide',
      'request.cancel-own',
    ]);
    await seedToken(guardianToken, guardianId, [
      'resource.view',
      'request.queue.view',
      'request.decide',
    ]);
    await seedToken(requesterToken, requesterId, [
      'resource.view',
      'request.create',
      'request.view-own',
      'request.cancel-own',
    ]);
    await seedToken(outsiderToken, outsiderId, [
      'resource.view',
      'request.view-own',
      'request.queue.view',
    ]);
    await seedToken(noScopeToken, noScopeUserId, ['resource.view']);

    const ownerPrincipal = createDiscordPrincipal(ownerId);
    const resA = await services.resource.createResource('Resource A', ownerPrincipal);
    resourceAId = resA.resource.id;
    await repositories.guardians.add({
      resourceId: resourceAId,
      discordUserId: guardianId,
      role: 'GUARDIAN',
    });
    await repositories.resourceFields.create({
      resourceId: resourceAId,
      name: 'API_KEY',
      value: 'super-secret-api-key-a',
    });

    const resB = await services.resource.createResource('Resource B', ownerPrincipal);
    resourceBId = resB.resource.id;
    await repositories.resourceFields.create({
      resourceId: resourceBId,
      name: 'OTHER_SECRET',
      value: 'super-secret-b',
    });

    const started = await createTestServer({ keepAliveIntervalMs: 40 });
    server = started.instance;
    baseUrl = started.url;
  });

  afterEach(async () => {
    streamLimiter.stop();
    await server.close();
  });

  it('rejects unauthenticated stream requests with 401', async () => {
    const res1 = await fetch(`${baseUrl}/api/requests/nonexistent/stream`);
    assert.strictEqual(res1.status, 401);

    const res2 = await fetch(`${baseUrl}/api/approvals/stream`);
    assert.strictEqual(res2.status, 401);
  });

  it('enforces 404 anti-enumeration on GET /api/requests/:id/stream for unauthorized or missing IDs', async () => {
    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);

    const unauthRes = await fetch(`${baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.strictEqual(unauthRes.status, 404);
    assert.strictEqual(unauthRes.headers.get('cache-control'), 'no-store');
    const unauthBody = (await unauthRes.json()) as Record<string, unknown>;

    const missingRes = await fetch(`${baseUrl}/api/requests/does-not-exist/stream`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.strictEqual(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as Record<string, unknown>;

    assert.deepStrictEqual(unauthBody, missingBody);
  });

  it('streams initial snapshot, keepalive comments, metadata-only approval update, and closes cleanly on terminal status', async () => {
    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    const requestId = created.request.id;

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/requests/${requestId}/stream`, {
      headers: {
        Authorization: `Bearer ${requesterToken}`,
        Accept: 'text/event-stream',
      },
      signal: ac.signal,
    });

    assert.strictEqual(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    assert.strictEqual(res.headers.get('connection'), 'keep-alive');
    assert.strictEqual(res.headers.get('x-accel-buffering'), 'no');
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(
      res.headers.get('content-security-policy'),
      "default-src 'none'; frame-ancestors 'none'"
    );
    const varyHeader = res.headers.get('vary') || '';
    assert.ok(varyHeader.includes('Cookie') && varyHeader.includes('Authorization'));

    const streamPromise = collectSse(res, { abortController: ac, timeoutMs: 3_000 });

    // Wait briefly so at least one 40ms keepalive comment is emitted
    await new Promise((resolve) => setTimeout(resolve, 90));

    // Approve via HTTP /decide endpoint
    const decideRes = await fetch(`${baseUrl}/api/requests/${requestId}/decide`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${guardianToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    assert.strictEqual(decideRes.status, 200);

    // Server should close the stream automatically after terminal APPROVED event
    const collected = await streamPromise;

    assert.ok(collected.comments.includes('keepalive'), 'Expected keepalive comment');
    assert.strictEqual(collected.events.length, 2);

    const [snapshot, approved] = collected.events;
    assert.strictEqual(snapshot.eventType, 'REQUEST_SNAPSHOT');
    assert.strictEqual(snapshot.status, 'PENDING');
    assert.strictEqual(snapshot.requestId, requestId);

    assert.strictEqual(approved.eventType, 'REQUEST_APPROVED');
    assert.strictEqual(approved.status, 'APPROVED');
    assert.strictEqual(approved.requestId, requestId);
    assert.strictEqual(approved.resourceId, resourceAId);
    assert.deepStrictEqual(Object.keys(approved).sort(), EXPECTED_EVENT_KEYS);

    // Ensure zero secret/grant/token leakage
    const serialized = JSON.stringify(collected.events);
    assert.strictEqual(serialized.includes('super-secret-api-key-a'), false);
    assert.strictEqual(serialized.includes('grantId'), false);
    assert.strictEqual(serialized.includes(guardianToken), false);

    await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
  });

  it('closes immediately after sending snapshot for an already-terminal request', async () => {
    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    await services.approval.recordDecision(
      created.request.id,
      'DENY',
      createDiscordPrincipal(guardianId)
    );

    const res = await fetch(`${baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    assert.strictEqual(res.status, 200);
    const collected = await collectSse(res);
    assert.strictEqual(collected.events.length, 1);
    assert.strictEqual(collected.events[0].status, 'DENIED');
    assert.strictEqual(services.approval.events.getSubscriberCount(), 0);
  });

  it('cleans up subscriber on client disconnect and returns 429 when subscriber limit is reached', async () => {
    const boundedBroker = new ApprovalEventBroker({
      maxTotalSubscribers: 1,
      maxSubscribersPerRequest: 1,
    });
    const boundedServices = createServices({ repositories });
    const boundedServer = fastify({ logger: false, forceCloseConnections: true });
    registerValidatorCompiler(boundedServer);
    registerErrorHandler(boundedServer);
    const auth = createAuthenticateHook(boundedServices);
    registerStreamRoutes(boundedServer, boundedServices, auth, {
      broker: boundedBroker,
      keepAliveIntervalMs: 5_000,
      rateLimiter: streamLimiter,
    });
    const boundedUrl = await boundedServer.listen({ port: 0, host: '127.0.0.1' });

    try {
      const created = await boundedServices.approval.createApprovalRequest({
        resourceId: resourceAId,
        principal: createDiscordPrincipal(requesterId),
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(created.success && created.request);

      const ac1 = new AbortController();
      const first = await fetch(`${boundedUrl}/api/requests/${created.request.id}/stream`, {
        headers: { Authorization: `Bearer ${requesterToken}` },
        signal: ac1.signal,
      });
      assert.strictEqual(first.status, 200);
      await waitForCondition(() => boundedBroker.getSubscriberCount() === 1);

      // Second concurrent subscriber must receive 429
      const second = await fetch(`${boundedUrl}/api/requests/${created.request.id}/stream`, {
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(second.status, 429);
      assert.strictEqual(second.headers.get('cache-control'), 'no-store');
      assert.ok(second.headers.get('retry-after'));
      await second.text();

      // Abort first client and verify cleanup frees capacity
      ac1.abort();
      await first.body?.cancel().catch(() => {});
      await waitForCondition(() => boundedBroker.getSubscriberCount() === 0);
    } finally {
      await boundedServer.close();
    }
  });

  it('rejects /api/approvals/stream with 403 when token lacks request viewing scopes', async () => {
    const res = await fetch(`${baseUrl}/api/approvals/stream`, {
      headers: { Authorization: `Bearer ${noScopeToken}` },
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('multiplexes authorized events on GET /api/approvals/stream and immediately stops delivery when a Guardian is revoked', async () => {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/approvals/stream`, {
      headers: {
        Authorization: `Bearer ${guardianToken}`,
        Accept: 'text/event-stream',
      },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    await waitForCondition(() => services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, {
      abortController: ac,
      timeoutMs: 3_000,
    });

    // 1. Event on Resource B (guardian does NOT guard Resource B) -> must NOT be delivered
    const reqB = await services.approval.createApprovalRequest({
      resourceId: resourceBId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'OTHER_SECRET',
    });
    assert.ok(reqB.success && reqB.request);

    // 2. Event on Resource A (guardian guards Resource A) -> MUST be delivered
    const reqA1 = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(reqA1.success && reqA1.request);

    // Give live async capability check time to flush reqA1
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 3. Revoke Guardian from Resource A!
    await repositories.guardians.remove(resourceAId, guardianId);

    // 4. Subsequent transition on Resource A (owner approves reqA1) -> MUST NOT be delivered to revoked Guardian
    const ownerDecision = await services.approval.recordDecision(
      reqA1.request.id,
      'APPROVE',
      createDiscordPrincipal(ownerId)
    );
    assert.strictEqual(ownerDecision.success, true);

    await new Promise((resolve) => setTimeout(resolve, 80));
    ac.abort();

    const collected = await streamPromise;
    assert.ok(collected.comments.includes('connected'));
    assert.strictEqual(collected.events.length, 1);
    assert.strictEqual(collected.events[0].requestId, reqA1.request.id);
    assert.strictEqual(collected.events[0].resourceId, resourceAId);
    assert.strictEqual(collected.events[0].eventType, 'REQUEST_CREATED');
    assert.strictEqual(collected.events[0].status, 'PENDING');
    assert.deepStrictEqual(Object.keys(collected.events[0]).sort(), EXPECTED_EVENT_KEYS);

    await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
  });

  it('streams cancellation event to watching Guardian on GET /api/requests/:id/stream', async () => {
    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    const requestId = created.request.id;

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/requests/${requestId}/stream`, {
      headers: { Authorization: `Bearer ${guardianToken}` },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    const streamPromise = collectSse(res, { abortController: ac, timeoutMs: 2_000 });

    await new Promise((resolve) => setTimeout(resolve, 30));

    const cancelRes = await fetch(`${baseUrl}/api/requests/${requestId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    assert.strictEqual(cancelRes.status, 200);

    const collected = await streamPromise;
    assert.strictEqual(collected.events.length, 2);
    assert.strictEqual(collected.events[0].status, 'PENDING');
    assert.strictEqual(collected.events[1].status, 'CANCELLED');
    assert.strictEqual(collected.events[1].eventType, 'REQUEST_CANCELLED');
  });

  it('delivers only own requests to non-guardian requesters on GET /api/approvals/stream', async () => {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/approvals/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    await waitForCondition(() => services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, { abortController: ac, timeoutMs: 2_000 });

    // Other user's request on Resource A -> requester must NOT see it
    const otherReq = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(outsiderId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(otherReq.success && otherReq.request);

    // Requester's own request on Resource A -> requester MUST see it
    const ownReq = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(ownReq.success && ownReq.request);

    await new Promise((resolve) => setTimeout(resolve, 60));
    ac.abort();

    const collected = await streamPromise;
    assert.strictEqual(collected.events.length, 1);
    assert.strictEqual(collected.events[0].requestId, ownReq.request.id);
    assert.strictEqual(collected.events[0].requesterId, requesterId);
  });

  it('emits REQUEST_EXPIRED and closes cleanly when a pending request expires mid-stream', async () => {
    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
      expiresInMs: 60,
    });
    assert.ok(created.success && created.request);

    const res = await fetch(`${baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    assert.strictEqual(res.status, 200);

    const collected = await collectSse(res, { timeoutMs: 1_500 });
    assert.strictEqual(collected.events.length, 2);
    assert.strictEqual(collected.events[0].status, 'PENDING');
    assert.strictEqual(collected.events[1].status, 'EXPIRED');
    assert.strictEqual(collected.events[1].eventType, 'REQUEST_EXPIRED');
    await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
  });

  it('rejects non-human principals on GET /api/approvals/stream with 403', async () => {
    const svcServer = fastify({ logger: false, forceCloseConnections: true });
    registerValidatorCompiler(svcServer);
    registerErrorHandler(svcServer);
    const serviceAuth = async (req: import('fastify').FastifyRequest) => {
      req.user = { id: 'svc-worker' };
      req.principal = {
        type: 'SERVICE',
        id: 'service:worker',
        subjectId: 'svc-worker',
        authKind: 'SERVICE',
        scopes: ['request.view-own', 'request.queue.view'],
      };
    };
    registerStreamRoutes(svcServer, services, serviceAuth);
    const svcUrl = await svcServer.listen({ port: 0, host: '127.0.0.1' });

    try {
      const res = await fetch(`${svcUrl}/api/approvals/stream`);
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    } finally {
      await svcServer.close();
    }
  });

  it('immediately terminates SSE stream on next broker event when a PAWTHY_TOKEN is revoked mid-stream', async () => {
    const revocableToken = 'pawthy-revocable-event-token';
    const cred = await seedToken(revocableToken, guardianId, [
      'resource.view',
      'request.queue.view',
      'request.decide',
    ]);

    const slowKeepAlive = await createTestServer({ keepAliveIntervalMs: 60_000 });
    try {
      const res = await fetch(`${slowKeepAlive.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${revocableToken}` },
      });
      assert.strictEqual(res.status, 200);
      await waitForCondition(() => services.approval.events.getSubscriberCount() === 1);

      const streamPromise = collectSse(res, { timeoutMs: 2_000 });

      // Revoke the PAWTHY_TOKEN before the next broker event fires
      await repositories.credentials.revoke(cred.id, 'compromised');

      const req = await services.approval.createApprovalRequest({
        resourceId: resourceAId,
        principal: createDiscordPrincipal(requesterId),
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(req.success && req.request);

      // Stream must terminate immediately without delivering the post-revocation event
      const collected = await streamPromise;
      assert.strictEqual(collected.events.length, 0);
      await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
    } finally {
      await slowKeepAlive.instance.close();
    }
  });

  it('immediately terminates SSE stream on keepalive when a WebSession is revoked mid-stream', async () => {
    const webConfig = makeTestWebAuthConfig();
    const sessionSecret = 'live-web-session-secret-for-sse-test';
    const secretDigest = createHmac('sha256', webConfig.sessionDigestKeys.activeKey)
      .update(`session:${sessionSecret}`)
      .digest('hex');
    const now = new Date();
    const session = await repositories.webSessions.createSession({
      discordUserId: guardianId,
      discordUsername: 'guardian',
      discordGlobalName: 'Guardian',
      discordAvatar: null,
      secretDigest,
      digestKeyId: webConfig.sessionDigestKeys.activeKeyId,
      csrfVersion: 1,
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt: new Date(now.getTime() + 1_800_000),
      absoluteExpiresAt: new Date(now.getTime() + 43_200_000),
      recentAuthAt: now,
      deviceLabel: 'test-browser',
      lastUsedIp: '127.0.0.1',
    });

    const res = await fetch(`${baseUrl}/api/approvals/stream`, {
      headers: {
        Cookie: `${DEV_SESSION_COOKIE_NAME}=${sessionSecret}`,
      },
    });
    assert.strictEqual(res.status, 200);
    await waitForCondition(() => services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, { timeoutMs: 2_000 });

    // Revoke the WebSession; the 40ms keepalive timer must detect revocation and close the stream
    await repositories.webSessions.revokeSessionWithBearers(session.id, 'logout', new Date());

    const collected = await streamPromise;
    assert.ok(collected.comments.includes('connected'));
    assert.strictEqual(collected.events.length, 0);
    await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
  });

  it('immediately terminates single-request SSE stream when a WebSession is revoked before next broker event', async () => {
    const webConfig = makeTestWebAuthConfig();
    const sessionSecret = 'single-req-web-session-secret';
    const secretDigest = createHmac('sha256', webConfig.sessionDigestKeys.activeKey)
      .update(`session:${sessionSecret}`)
      .digest('hex');
    const now = new Date();
    const session = await repositories.webSessions.createSession({
      discordUserId: requesterId,
      discordUsername: 'requester',
      discordGlobalName: 'Requester',
      discordAvatar: null,
      secretDigest,
      digestKeyId: webConfig.sessionDigestKeys.activeKeyId,
      csrfVersion: 1,
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt: new Date(now.getTime() + 1_800_000),
      absoluteExpiresAt: new Date(now.getTime() + 43_200_000),
      recentAuthAt: now,
      deviceLabel: 'test-browser',
      lastUsedIp: '127.0.0.1',
    });

    const created = await services.approval.createApprovalRequest({
      resourceId: resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);

    const slowKeepAlive = await createTestServer({ keepAliveIntervalMs: 60_000 });
    try {
      const res = await fetch(`${slowKeepAlive.url}/api/requests/${created.request.id}/stream`, {
        headers: {
          Cookie: `${DEV_SESSION_COOKIE_NAME}=${sessionSecret}`,
        },
      });
      assert.strictEqual(res.status, 200);
      await waitForCondition(() => services.approval.events.getSubscriberCount() === 1);

      const streamPromise = collectSse(res, { timeoutMs: 2_000 });
      // Allow initial snapshot to flush
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Revoke WebSession, then approve request -> must NOT deliver APPROVED event and must close
      await repositories.webSessions.revokeSessionWithBearers(session.id, 'logout', new Date());
      await services.approval.recordDecision(
        created.request.id,
        'APPROVE',
        createDiscordPrincipal(guardianId)
      );

      const collected = await streamPromise;
      assert.strictEqual(collected.events.length, 1);
      assert.strictEqual(collected.events[0].eventType, 'REQUEST_SNAPSHOT');
      await waitForCondition(() => services.approval.events.getSubscriberCount() === 0);
    } finally {
      await slowKeepAlive.instance.close();
    }
  });

  it('enforces per-actor SSE subscriber cap and SSE open rate limit with 429 and Retry-After', async () => {
    const perActorBroker = new ApprovalEventBroker({
      maxTotalSubscribers: 10,
      maxSubscribersPerRequest: 10,
      maxSubscribersPerActor: 1,
    });
    const perActorLimiter = new RateLimiter(60_000, 100);
    const capped = await createTestServer({
      broker: perActorBroker,
      keepAliveIntervalMs: 60_000,
      rateLimiter: perActorLimiter,
    });

    try {
      const ac1 = new AbortController();
      const first = await fetch(`${capped.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${guardianToken}` },
        signal: ac1.signal,
      });
      assert.strictEqual(first.status, 200);
      await waitForCondition(() => perActorBroker.getActorSubscriberCount(guardianId) === 1);

      // Same actor opening a second stream hits per-actor limit -> 429
      const secondSameActor = await fetch(`${capped.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(secondSameActor.status, 429);
      assert.strictEqual(secondSameActor.headers.get('cache-control'), 'no-store');
      assert.ok(secondSameActor.headers.get('retry-after'));
      await secondSameActor.text();

      // Different actor is unaffected -> 200
      const acOther = new AbortController();
      const otherActor = await fetch(`${capped.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
        signal: acOther.signal,
      });
      assert.strictEqual(otherActor.status, 200);

      ac1.abort();
      acOther.abort();
      await first.body?.cancel().catch(() => {});
      await otherActor.body?.cancel().catch(() => {});
      await waitForCondition(() => perActorBroker.getSubscriberCount() === 0);
    } finally {
      perActorLimiter.stop();
      await capped.instance.close();
    }

    // SSE open rate limiter check (`sse:open:<actor>`)
    const strictOpenLimiter = new RateLimiter(60_000, 2);
    const rateLimited = await createTestServer({
      keepAliveIntervalMs: 60_000,
      rateLimiter: strictOpenLimiter,
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const ac = new AbortController();
        const res = await fetch(`${rateLimited.url}/api/approvals/stream`, {
          headers: { Authorization: `Bearer ${requesterToken}` },
          signal: ac.signal,
        });
        assert.strictEqual(res.status, 200);
        ac.abort();
        await res.body?.cancel().catch(() => {});
      }

      const third = await fetch(`${rateLimited.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${requesterToken}` },
      });
      assert.strictEqual(third.status, 429);
      assert.strictEqual(third.headers.get('cache-control'), 'no-store');
      assert.ok(third.headers.get('retry-after'));
      await third.text();
    } finally {
      strictOpenLimiter.stop();
      await rateLimited.instance.close();
    }
  });
});
