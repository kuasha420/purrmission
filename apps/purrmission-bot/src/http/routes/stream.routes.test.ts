import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import fastify from 'fastify';

import { DEV_SESSION_COOKIE_NAME } from '../../config/webAuth.js';
import { ApprovalEventBroker } from '../../domain/events/approval-events.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { createServices } from '../../domain/services.js';
import {
  collectSse,
  createStreamRouteTestHarness,
  EXPECTED_EVENT_KEYS,
  makeStreamTestWebAuthConfig,
  STREAM_TEST_ACTORS,
  waitForCondition,
  type StreamRouteTestHarness,
} from '../../test/streamTestHelper.js';
import { createAuthenticateHook } from '../auth.js';
import { registerErrorHandler, registerValidatorCompiler } from '../errors.js';
import { registerStreamRoutes } from './stream.routes.js';

describe('SSE Stream Routes — Single Request (/api/requests/:id/stream)', () => {
  let harness: StreamRouteTestHarness;

  const { guardianId, requesterId, guardianToken, requesterToken, outsiderToken } =
    STREAM_TEST_ACTORS;

  beforeEach(async () => {
    harness = await createStreamRouteTestHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('rejects unauthenticated stream requests with 401', async () => {
    const res1 = await fetch(`${harness.baseUrl}/api/requests/nonexistent/stream`);
    assert.strictEqual(res1.status, 401);

    const res2 = await fetch(`${harness.baseUrl}/api/approvals/stream`);
    assert.strictEqual(res2.status, 401);
  });

  it('enforces 404 anti-enumeration on GET /api/requests/:id/stream for unauthorized or missing IDs', async () => {
    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);

    const unauthRes = await fetch(`${harness.baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.strictEqual(unauthRes.status, 404);
    assert.strictEqual(unauthRes.headers.get('cache-control'), 'no-store');
    const unauthBody = (await unauthRes.json()) as Record<string, unknown>;

    const missingRes = await fetch(`${harness.baseUrl}/api/requests/does-not-exist/stream`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.strictEqual(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as Record<string, unknown>;

    assert.deepStrictEqual(unauthBody, missingBody);
  });

  it('streams initial snapshot, keepalive comments, metadata-only approval update, and closes cleanly on terminal status', async () => {
    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    const requestId = created.request.id;

    const ac = new AbortController();
    const res = await fetch(`${harness.baseUrl}/api/requests/${requestId}/stream`, {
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
    const decideRes = await fetch(`${harness.baseUrl}/api/requests/${requestId}/decide`, {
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
    assert.strictEqual(approved.resourceId, harness.resourceAId);
    assert.deepStrictEqual(Object.keys(approved).sort(), EXPECTED_EVENT_KEYS);

    // Ensure zero secret/grant/token leakage
    const serialized = JSON.stringify(collected.events);
    assert.strictEqual(serialized.includes('super-secret-api-key-a'), false);
    assert.strictEqual(serialized.includes('grantId'), false);
    assert.strictEqual(serialized.includes(guardianToken), false);

    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
  });

  it('closes immediately after sending snapshot for an already-terminal request', async () => {
    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    await harness.services.approval.recordDecision(
      created.request.id,
      'DENY',
      createDiscordPrincipal(guardianId)
    );

    const res = await fetch(`${harness.baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    assert.strictEqual(res.status, 200);
    const collected = await collectSse(res);
    assert.strictEqual(collected.events.length, 1);
    assert.strictEqual(collected.events[0].status, 'DENIED');
    assert.strictEqual(harness.services.approval.events.getSubscriberCount(), 0);
  });

  it('cleans up subscriber on client disconnect and returns 429 when subscriber limit is reached', async () => {
    const boundedBroker = new ApprovalEventBroker({
      maxTotalSubscribers: 1,
      maxSubscribersPerRequest: 1,
    });
    const boundedServices = createServices({ repositories: harness.repositories });
    const boundedServer = fastify({ logger: false, forceCloseConnections: true });
    registerValidatorCompiler(boundedServer);
    registerErrorHandler(boundedServer);
    const auth = createAuthenticateHook(boundedServices);
    registerStreamRoutes(boundedServer, boundedServices, auth, {
      broker: boundedBroker,
      keepAliveIntervalMs: 5_000,
      rateLimiter: harness.streamLimiter,
    });
    const boundedUrl = await boundedServer.listen({ port: 0, host: '127.0.0.1' });

    try {
      const created = await boundedServices.approval.createApprovalRequest({
        resourceId: harness.resourceAId,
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

  it('streams cancellation event to watching Guardian on GET /api/requests/:id/stream', async () => {
    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);
    const requestId = created.request.id;

    const ac = new AbortController();
    const res = await fetch(`${harness.baseUrl}/api/requests/${requestId}/stream`, {
      headers: { Authorization: `Bearer ${guardianToken}` },
      signal: ac.signal,
    });
    assert.strictEqual(res.status, 200);
    const streamPromise = collectSse(res, { abortController: ac, timeoutMs: 2_000 });

    await new Promise((resolve) => setTimeout(resolve, 30));

    const cancelRes = await fetch(`${harness.baseUrl}/api/requests/${requestId}/cancel`, {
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

  it('emits REQUEST_EXPIRED and closes cleanly when a pending request expires mid-stream', async () => {
    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
      expiresInMs: 60,
    });
    assert.ok(created.success && created.request);

    const res = await fetch(`${harness.baseUrl}/api/requests/${created.request.id}/stream`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    assert.strictEqual(res.status, 200);

    const collected = await collectSse(res, { timeoutMs: 1_500 });
    assert.strictEqual(collected.events.length, 2);
    assert.strictEqual(collected.events[0].status, 'PENDING');
    assert.strictEqual(collected.events[1].status, 'EXPIRED');
    assert.strictEqual(collected.events[1].eventType, 'REQUEST_EXPIRED');
    await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
  });

  it('immediately terminates single-request SSE stream when a WebSession is revoked before next broker event', async () => {
    const webConfig = makeStreamTestWebAuthConfig();
    const sessionSecret = 'single-req-web-session-secret';
    const secretDigest = createHmac('sha256', webConfig.sessionDigestKeys.activeKey)
      .update(`session:${sessionSecret}`)
      .digest('hex');
    const now = new Date();
    const session = await harness.repositories.webSessions.createSession({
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

    const created = await harness.services.approval.createApprovalRequest({
      resourceId: harness.resourceAId,
      principal: createDiscordPrincipal(requesterId),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
    });
    assert.ok(created.success && created.request);

    const slowKeepAlive = await harness.createTestServer({ keepAliveIntervalMs: 60_000 });
    try {
      const res = await fetch(`${slowKeepAlive.url}/api/requests/${created.request.id}/stream`, {
        headers: {
          Cookie: `${DEV_SESSION_COOKIE_NAME}=${sessionSecret}`,
        },
      });
      assert.strictEqual(res.status, 200);
      await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 1);

      const streamPromise = collectSse(res, { timeoutMs: 2_000 });
      // Allow initial snapshot to flush
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Revoke WebSession, then approve request -> must NOT deliver APPROVED event and must close
      await harness.repositories.webSessions.revokeSessionWithBearers(
        session.id,
        'logout',
        new Date()
      );
      await harness.services.approval.recordDecision(
        created.request.id,
        'APPROVE',
        createDiscordPrincipal(guardianId)
      );

      const collected = await streamPromise;
      assert.strictEqual(collected.events.length, 1);
      assert.strictEqual(collected.events[0].eventType, 'REQUEST_SNAPSHOT');
      await waitForCondition(() => harness.services.approval.events.getSubscriberCount() === 0);
    } finally {
      await slowKeepAlive.instance.close();
    }
  });
});
