import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import fastify from 'fastify';

import { DEV_SESSION_COOKIE_NAME } from '../../config/webAuth.js';
import { ApprovalEventBroker } from '../../domain/events/approval-events.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { RateLimiter } from '../../infra/rateLimit.js';
import {
  collectSse,
  createStreamRouteTestHarness,
  EXPECTED_EVENT_KEYS,
  makeStreamTestWebAuthConfig,
  STREAM_TEST_ACTORS,
  waitForCondition,
  type StreamRouteTestHarness,
} from '../../test/streamTestHelper.js';
import { registerErrorHandler, registerValidatorCompiler } from '../errors.js';
import { registerStreamRoutes } from './stream.routes.js';

describe('SSE Stream Routes — Multiplexed Approvals (/api/approvals/stream)', () => {
  let harness: StreamRouteTestHarness;

  const {
    ownerId,
    guardianId,
    requesterId,
    outsiderId,
    ownerToken,
    guardianToken,
    requesterToken,
    noScopeToken,
  } = STREAM_TEST_ACTORS;

  beforeEach(async () => {
    harness = await createStreamRouteTestHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('rejects /api/approvals/stream with 403 when token lacks request viewing scopes', async () => {
    const res = await fetch(`${harness.baseUrl}/api/approvals/stream`, {
      headers: { Authorization: `Bearer ${noScopeToken}` },
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('multiplexes authorized events on GET /api/approvals/stream and immediately stops delivery when a Guardian is revoked', async () => {
    const ac = new AbortController();
    const res = await fetch(`${harness.baseUrl}/api/approvals/stream`, {
      headers: {
        Authorization: `Bearer ${guardianToken}`,
        Accept: 'text/event-stream',
      },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, {
      abortController: ac,
      timeoutMs: 3_000,
    });

    // 1. Event on Resource B (guardian does NOT guard Resource B) -> must NOT be delivered
    const reqB = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceBId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'OTHER_SECRET',
    });
    assert.ok(reqB.success && reqB.request);

    // 2. Event on Resource A (guardian guards Resource A) -> MUST be delivered
    const reqA1 = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(reqA1.success && reqA1.request);

    // Give live async capability check time to flush reqA1
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 3. Revoke Guardian from Resource A!
    await harness.repositories.guardians.remove(harness.resourceAId, guardianId);

    // 4. Subsequent transition on Resource A (owner approves reqA1) -> MUST NOT be delivered to revoked Guardian
    const ownerDecision = await harness.services.approval.recordDecision(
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
    assert.strictEqual(collected.events[0].resourceId, harness.resourceAId);
    assert.strictEqual(collected.events[0].eventType, 'REQUEST_CREATED');
    assert.strictEqual(collected.events[0].status, 'PENDING');
    assert.deepStrictEqual(Object.keys(collected.events[0]).sort(), EXPECTED_EVENT_KEYS);

    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
  });

  it('delivers only own requests to non-guardian requesters on GET /api/approvals/stream', async () => {
    const ac = new AbortController();
    const res = await fetch(`${harness.baseUrl}/api/approvals/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, { abortController: ac, timeoutMs: 2_000 });

    // Other user's request on Resource A -> requester must NOT see it
    const otherReq = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(outsiderId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(otherReq.success && otherReq.request);

    // Requester's own request on Resource A -> requester MUST see it
    const ownReq = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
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
    registerStreamRoutes(svcServer, harness.services, serviceAuth);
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
    const cred = await harness.seedToken(revocableToken, guardianId, [
      'resource.view',
      'request.queue.view',
      'request.decide',
    ]);

    const slowKeepAlive = await harness.createTestServer({ keepAliveIntervalMs: 60_000 });
    try {
      const res = await fetch(`${slowKeepAlive.url}/api/approvals/stream`, {
        headers: { Authorization: `Bearer ${revocableToken}` },
      });
      assert.strictEqual(res.status, 200);
      await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 1);

      const streamPromise = collectSse(res, { timeoutMs: 2_000 });

      // Revoke the PAWTHY_TOKEN before the next broker event fires
      await harness.repositories.credentials.revoke(cred.id, 'compromised');

      const req = await harness.services.approval.createApprovalRequest({
        resourceId: harness.resourceAId,
        principal: createDiscordPrincipal(requesterId),
        action: 'secret.value.read',
        targetKey: 'API_KEY',
      });
      assert.ok(req.success && req.request);

      // Stream must terminate immediately without delivering the post-revocation event
      const collected = await streamPromise;
      assert.strictEqual(collected.events.length, 0);
      await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
    } finally {
      await slowKeepAlive.instance.close();
    }
  });

  it('immediately terminates SSE stream on keepalive when a WebSession is revoked mid-stream', async () => {
    const webConfig = makeStreamTestWebAuthConfig();
    const sessionSecret = 'live-web-session-secret-for-sse-test';
    const secretDigest = createHmac('sha256', webConfig.sessionDigestKeys.activeKey)
      .update(`session:${sessionSecret}`)
      .digest('hex');
    const now = new Date();
    const session = await harness.repositories.webSessions.createSession({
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

    const res = await fetch(`${harness.baseUrl}/api/approvals/stream`, {
      headers: {
        Cookie: `${DEV_SESSION_COOKIE_NAME}=${sessionSecret}`,
      },
    });
    assert.strictEqual(res.status, 200);
    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 1);

    const streamPromise = collectSse(res, { timeoutMs: 2_000 });

    // Revoke the WebSession; the 40ms keepalive timer must detect revocation and close the stream
    await harness.repositories.webSessions.revokeSessionWithBearers(
      session.id,
      'logout',
      new Date()
    );

    const collected = await streamPromise;
    assert.ok(collected.comments.includes('connected'));
    assert.strictEqual(collected.events.length, 0);
    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
  });

  it('enforces per-actor SSE subscriber cap and SSE open rate limit with 429 and Retry-After', async () => {
    const perActorBroker = new ApprovalEventBroker({
      maxTotalSubscribers: 10,
      maxSubscribersPerRequest: 10,
      maxSubscribersPerActor: 1,
    });
    const perActorLimiter = new RateLimiter(60_000, 100);
    const capped = await harness.createTestServer({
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
    const rateLimited = await harness.createTestServer({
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
