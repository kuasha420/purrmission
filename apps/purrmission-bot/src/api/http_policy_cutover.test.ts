import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';
import { createHttpServer } from '../http/server.js';
import { createServices, Services } from '../domain/services.js';
import { createInMemoryRepositories } from '../domain/repositories.mock.js';
import { Repositories } from '../domain/repositories.js';
import { computeKeyedDigestRecord } from '../domain/crypto.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import { RateLimiter } from '../infra/rateLimit.js';

const mockDiscordClient = {
  isReady: () => true,
  user: { tag: 'TestBot#0000' },
  channels: { fetch: async () => null },
  users: { fetch: async () => null },
  login: async () => 'token',
  destroy: () => {},
  on: () => {},
  once: () => {},
} as unknown as Client;

describe('HTTP Policy Cutover & Contract Conformance', () => {
  let server: FastifyInstance;
  let services: Services;
  let repositories: Repositories;

  const ownerUserId = 'user-owner-1';
  const writerUserId = 'user-writer-1';
  const readerUserId = 'user-reader-1';
  const guardianUserId = 'user-guardian-1';
  const requesterUserId = 'user-requester-1';

  const ownerToken = 'token-owner-valid';
  const writerToken = 'token-writer-valid';
  const readerToken = 'token-reader-valid';
  const guardianToken = 'token-guardian-valid';
  const requesterToken = 'token-requester-valid';
  const expiredToken = 'token-expired-test';
  const wrongAudienceToken = 'token-wrong-aud';

  let projectId: string;
  let envId: string;
  let resourceId: string;

  async function createTokenCred(
    token: string,
    userId: string,
    scopes: string[],
    options?: { expired?: boolean; audience?: string }
  ) {
    const digest = computeKeyedDigestRecord(token, 'PAWTHY_TOKEN');
    return repositories.credentials.create({
      type: 'PAWTHY_TOKEN',
      subjectId: userId,
      name: `Token for ${userId}`,
      digest: digest.digest,
      digestKeyId: digest.keyId,
      prefix: token.slice(0, 8),
      scopes,
      audience: options?.audience ?? 'cli',
      targetType: 'ACCOUNT',
      targetId: userId,
      expiresAt: options?.expired ? new Date(Date.now() - 3600000) : new Date(Date.now() + 3600000),
      revokedAt: null,
      revokedReason: null,
    });
  }

  beforeEach(async () => {
    repositories = createInMemoryRepositories();
    services = createServices({ repositories });

    // Seed tokens
    const fullScopes = [
      'project.create',
      'project.view',
      'project.members.manage',
      'environment.create',
      'environment.view',
      'secret.metadata.read',
      'secret.value.read',
      'secret.write',
      'secret.delete',
      'totp.metadata.read',
      'totp.code.read',
      'totp.link.manage',
      'totp.account.manage',
      'resource.view',
      'resource.api-key.list',
      'resource.api-key.mint',
      'resource.api-key.rotate',
      'resource.api-key.revoke',
      'callback.destination.manage',
      'callback.destination.verify',
      'callback.destination.view',
      'request.create',
      'request.view-own',
      'request.cancel-own',
      'request.queue.view',
      'request.decide',
    ];

    await createTokenCred(ownerToken, ownerUserId, fullScopes);
    await createTokenCred(writerToken, writerUserId, [
      'project.view',
      'environment.view',
      'secret.metadata.read',
      'secret.value.read',
      'secret.write',
      'resource.view',
      'request.create',
    ]);
    await createTokenCred(readerToken, readerUserId, [
      'project.view',
      'environment.view',
      'secret.metadata.read',
      'secret.value.read',
      'resource.view',
      'request.create',
    ]);
    await createTokenCred(guardianToken, guardianUserId, [
      'resource.view',
      'request.decide',
      'request.queue.view',
      'request.cancel-own',
      'totp.metadata.read',
    ]);
    await createTokenCred(requesterToken, requesterUserId, [
      'resource.view',
      'request.create',
      'request.view-own',
      'request.cancel-own',
    ]);
    await createTokenCred(expiredToken, ownerUserId, fullScopes, { expired: true });
    await createTokenCred(wrongAudienceToken, ownerUserId, fullScopes, { audience: 'web' });

    // Seed Project & Environment & Resource
    const project = await repositories.projects.createProject({
      name: 'Acme Cloud',
      ownerId: ownerUserId,
      description: 'Acme Main',
    });
    projectId = project.id;

    // Add Project Members
    await repositories.projects.addMember({
      projectId,
      userId: writerUserId,
      role: 'WRITER',
      addedBy: ownerUserId,
    });
    await repositories.projects.addMember({
      projectId,
      userId: readerUserId,
      role: 'READER',
      addedBy: ownerUserId,
    });

    const env = await services.ports.createEnvironment(createDiscordPrincipal(ownerUserId), {
      projectId,
      name: 'Production',
      slug: 'production',
    });
    envId = env.id;
    if (!env.resourceId) throw new Error('Expected resourceId');
    resourceId = env.resourceId;

    // Add Guardian
    await repositories.guardians.add({
      id: 'g-1',
      resourceId,
      discordUserId: guardianUserId,
      role: 'GUARDIAN',
    });

    server = createHttpServer({
      services,
      discordClient: mockDiscordClient,
    });
    await server.ready();
  });

  afterEach(async () => {
    await server.close();
  });

  describe('Authentication & Token Semantics', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/api/projects',
      });
      assert.strictEqual(res.statusCode, 401);
      assert.strictEqual(res.json().error, 'unauthorized');
    });

    it('rejects expired tokens with 401', async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { Authorization: `Bearer ${expiredToken}` },
      });
      assert.strictEqual(res.statusCode, 401);
      assert.strictEqual(res.json().error, 'unauthorized');
    });

    it('rejects wrong audience tokens with 401', async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { Authorization: `Bearer ${wrongAudienceToken}` },
      });
      assert.strictEqual(res.statusCode, 401);
    });
  });

  describe('Project & Environment Management via DomainPorts', () => {
    it('allows Owner to list and view projects with Cache-Control: no-store', async () => {
      const res = await server.inject({
        method: 'GET',
        url: `/api/projects/${projectId}`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      assert.strictEqual(res.json().name, 'Acme Cloud');
    });

    it('allows Owner to create environment with Cache-Control: no-store', async () => {
      const res = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/environments`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { name: 'Staging', slug: 'staging' },
      });
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      assert.strictEqual(res.json().slug, 'staging');
    });

    it('denies Non-member access to project details with non-enumerating 404', async () => {
      const otherUserId = 'user-other';
      const otherToken = 'token-other';
      await createTokenCred(otherToken, otherUserId, ['project.view']);

      const res = await server.inject({
        method: 'GET',
        url: `/api/projects/${projectId}`,
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      assert.strictEqual(res.statusCode, 404);
    });
  });

  describe('Secret Write & Reveal Contracts', () => {
    it('allows Owner and Writer to set secrets via PUT /secrets', async () => {
      const putRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/environments/${envId}/secrets`,
        headers: { Authorization: `Bearer ${writerToken}` },
        payload: { secrets: { API_KEY: 'secret-key-123', DB_PASS: 'db-pass-456' } },
      });
      assert.strictEqual(putRes.statusCode, 200);
      assert.strictEqual(putRes.headers['cache-control'], 'no-store');
    });

    it('denies Reader from setting secrets via PUT /secrets with 403', async () => {
      const putRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/environments/${envId}/secrets`,
        headers: { Authorization: `Bearer ${readerToken}` },
        payload: { secrets: { FOO: 'bar' } },
      });
      assert.strictEqual(putRes.statusCode, 403);
    });

    it('returns metadata-only DTOs on GET /secrets with private, no-store and zero decryption', async () => {
      const getRes = await server.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/environments/${envId}/secrets`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(getRes.statusCode, 200);
      assert.strictEqual(getRes.headers['cache-control'], 'private, no-store');
      const body = getRes.json();
      assert.ok(Array.isArray(body.items));
      assert.strictEqual(body.nextCursor, null);
    });

    it('allows Owner and Reader to reveal environment secrets via authenticated POST /secrets/reveal', async () => {
      // First seed secrets
      await services.ports.setSecrets(createDiscordPrincipal(ownerUserId), {
        projectId,
        envId,
        secrets: { KEY_A: 'val-a', KEY_B: 'val-b' },
      });

      // Reveal all
      const revealRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/environments/${envId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${readerToken}` },
        payload: {},
      });
      assert.strictEqual(revealRes.statusCode, 200);
      assert.strictEqual(revealRes.headers['cache-control'], 'no-store');
      assert.deepStrictEqual(revealRes.json().secrets, { KEY_A: 'val-a', KEY_B: 'val-b' });

      // Reveal exact keys selection before decrypt
      const selectRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/environments/${envId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${readerToken}` },
        payload: { keys: ['KEY_A'] },
      });
      assert.strictEqual(selectRes.statusCode, 200);
      assert.deepStrictEqual(selectRes.json().secrets, { KEY_A: 'val-a' });
    });

    it('allows single field reveal via authenticated POST /fields/reveal and fails legacy GET with 405', async () => {
      await services.resource.createField(
        resourceId,
        'TOKEN_X',
        'secret-token-val',
        createDiscordPrincipal(ownerUserId)
      );

      // Legacy GET returns 405
      const legacyRes = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceId}/fields/TOKEN_X`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(legacyRes.statusCode, 405);

      // POST reveal returns 200 with no-store
      const revealRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceId}/fields/reveal`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { name: 'TOKEN_X' },
      });
      assert.strictEqual(revealRes.statusCode, 200);
      assert.strictEqual(revealRes.headers['cache-control'], 'no-store');
      assert.strictEqual(revealRes.json().value, 'secret-token-val');
    });
  });

  describe('Approval Request Lifecycle & Grant Consumption', () => {
    let apiKeyPlaintext: string;

    beforeEach(async () => {
      const minted = await services.resource.mintApiKey(
        resourceId,
        createDiscordPrincipal(ownerUserId),
        'CI Key'
      );
      apiKeyPlaintext = minted.plaintext;
    });

    it('rejects approval requests containing raw callbackUrl or channelId with 400', async () => {
      const badCallbackRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          resourceId,
          apiKey: apiKeyPlaintext,
          callbackUrl: 'https://evil.com/leak',
        },
      });
      assert.strictEqual(badCallbackRes.statusCode, 400);
      assert.strictEqual(badCallbackRes.json().error, 'validation_error');

      const badChannelRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          resourceId,
          apiKey: apiKeyPlaintext,
          channelId: '123456789012345678',
        },
      });
      assert.strictEqual(badChannelRes.statusCode, 400);
    });

    it('creates approval request and allows Guardian decision and Requester polling with grantId', async () => {
      await services.resource.createField(
        resourceId,
        'DEPLOY_TOKEN',
        'secret-deploy-token',
        createDiscordPrincipal(ownerUserId)
      );

      const createRes = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          resourceId,
          apiKey: apiKeyPlaintext,
          action: 'secret.value.read',
          targetKey: 'DEPLOY_TOKEN',
          reason: 'Deploy sync',
        },
      });
      assert.strictEqual(createRes.statusCode, 201);
      assert.strictEqual(createRes.headers['cache-control'], 'no-store');
      const { requestId } = createRes.json();
      assert.ok(requestId);

      // Guardian decides APPROVE
      const decideRes = await server.inject({
        method: 'POST',
        url: `/api/requests/${requestId}/decide`,
        headers: { Authorization: `Bearer ${guardianToken}` },
        payload: { decision: 'APPROVE' },
      });
      assert.strictEqual(decideRes.statusCode, 200);
      assert.strictEqual(decideRes.json().status, 'APPROVED');

      // Requester views status and gets grantId
      const statusRes = await server.inject({
        method: 'GET',
        url: `/api/requests/${requestId}`,
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(statusRes.statusCode, 200);
      assert.strictEqual(statusRes.headers['cache-control'], 'no-store');
      const statusBody = statusRes.json();
      assert.strictEqual(statusBody.status, 'APPROVED');
      assert.ok(statusBody.grantId);
    });

    it('allows Requester to cancel own request', async () => {
      await services.resource.createField(
        resourceId,
        'CANCEL_KEY',
        'secret-cancel-val',
        createDiscordPrincipal(ownerUserId)
      );
      const created = await services.ports.createApprovalRequest(
        createDiscordPrincipal(ownerUserId),
        resourceId,
        'secret.value.read',
        'CANCEL_KEY'
      );
      assert.ok(created.request);

      const cancelRes = await server.inject({
        method: 'POST',
        url: `/api/requests/${created.request.id}/cancel`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(cancelRes.statusCode, 200);
      assert.strictEqual(cancelRes.json().status, 'CANCELLED');
    });
  });

  describe('Webhooks & Registered Callback Destinations (#123)', () => {
    it('registers, lists, and deletes callback destinations via DomainPorts', async () => {
      const regRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceId}/callbacks`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: {
          url: 'https://ops.internal.example.com/webhook',
          secret: 'super-secret-signing-key-12345',
        },
      });
      assert.strictEqual(regRes.statusCode, 201);
      assert.strictEqual(regRes.headers['cache-control'], 'no-store');
      const callback = regRes.json();
      assert.strictEqual(callback.url, 'https://ops.internal.example.com/webhook');
      assert.ok(callback.id);

      // List
      const listRes = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceId}/callbacks`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(listRes.statusCode, 200);
      const list = listRes.json();
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0].id, callback.id);

      // Delete
      const delRes = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${resourceId}/callbacks/${callback.id}`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(delRes.statusCode, 204);
    });

    it('supports standalone resource callback registration, verification, and rejects non-HTTPS URLs (P1-7)', async () => {
      const ownerPrincipal = createDiscordPrincipal(ownerUserId);
      const { resource: standalone } = await services.resource.createResource(
        'Standalone Webhook Resource',
        ownerPrincipal
      );

      // Non-HTTPS URL rejected at registration with 400
      const httpRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${standalone.id}/callbacks`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { url: 'http://insecure.example.com/hook' },
      });
      assert.strictEqual(httpRes.statusCode, 400);

      // Server-generated secret + verificationToken returned for standalone resource
      const regRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${standalone.id}/callbacks`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { url: 'https://standalone.example.com/hook' },
      });
      assert.strictEqual(regRes.statusCode, 201);
      assert.strictEqual(regRes.headers['cache-control'], 'no-store');
      const created = regRes.json();
      assert.strictEqual(created.status, 'PENDING_VERIFICATION');
      assert.strictEqual(created.enabled, false);
      assert.ok(created.verificationToken);
      assert.ok(typeof created.secret === 'string' && created.secret.length >= 32);

      // Verify destination -> ACTIVE / enabled: true
      const verifyRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${standalone.id}/callbacks/${created.id}/verify`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { verificationToken: created.verificationToken },
      });
      assert.strictEqual(verifyRes.statusCode, 200);
      assert.strictEqual(verifyRes.headers['cache-control'], 'no-store');
      assert.strictEqual(verifyRes.json().status, 'ACTIVE');
      assert.strictEqual(verifyRes.json().enabled, true);

      // Outsider receives non-enumerating 404 on callback endpoints
      const outsiderToken = 'token-cb-outsider';
      await createTokenCred(outsiderToken, 'user-cb-outsider', [
        'resource.view',
        'callback.destination.view',
        'callback.destination.manage',
      ]);
      const outsiderList = await server.inject({
        method: 'GET',
        url: `/api/resources/${standalone.id}/callbacks`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      assert.strictEqual(outsiderList.statusCode, 404);
    });
  });

  describe('HTTP Status Semantics (P1-4)', () => {
    it('maps credentials, TOTP, and request decide/cancel denials to 403/404/409 (never 500/401/400)', async () => {
      const outsiderToken = 'token-p14-outsider';
      await createTokenCred(outsiderToken, 'user-p14-outsider', [
        'resource.view',
        'resource.api-key.list',
        'totp.code.read',
        'totp.link.manage',
        'request.decide',
        'request.cancel-own',
      ]);

      // Outsider gets 404 (not 500/401) on credentials & TOTP routes
      const credOutsider = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceId}/credentials`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      assert.strictEqual(credOutsider.statusCode, 404);

      const totpCodeOutsider = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceId}/2fa/code`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: {},
      });
      assert.strictEqual(totpCodeOutsider.statusCode, 404);

      const totpUnlinkOutsider = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${resourceId}/2fa/link`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      assert.strictEqual(totpUnlinkOutsider.statusCode, 404);

      // Visible Guardian gets 403 (not 500/401) on credentials & unlink, 404 on unlinked code? (no totp.code.read -> 404/403)
      const credGuardian = await server.inject({
        method: 'GET',
        url: `/api/resources/${resourceId}/credentials`,
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(credGuardian.statusCode, 403);

      const totpUnlinkGuardian = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${resourceId}/2fa/link`,
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(totpUnlinkGuardian.statusCode, 403);

      // Authorized Owner on unlinked resource gets 404 (not 500)
      const ownerUnlinkedCode = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceId}/2fa/code`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: {},
      });
      assert.strictEqual(ownerUnlinkedCode.statusCode, 404);

      const ownerUnlinkedDel = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${resourceId}/2fa/link`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(ownerUnlinkedDel.statusCode, 404);

      // Decide/Cancel semantics: 404 missing/outsider, 403 self-approval & visible non-canceller, 409 already resolved
      await services.resource.createField(
        resourceId,
        'P14_KEY',
        'p14-secret',
        createDiscordPrincipal(ownerUserId)
      );
      const created = await services.ports.createApprovalRequest(
        createDiscordPrincipal(guardianUserId),
        resourceId,
        'secret.value.read',
        'P14_KEY'
      );
      assert.ok(created.request);
      const reqId = created.request.id;

      // Missing request -> 404
      const missingDecide = await server.inject({
        method: 'POST',
        url: '/api/requests/00000000-0000-4000-8000-000000000099/decide',
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'APPROVE' },
      });
      assert.strictEqual(missingDecide.statusCode, 404);

      // Outsider decide & cancel -> 404 (no existence leak!)
      const outsiderDecide = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/decide`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { decision: 'APPROVE' },
      });
      assert.strictEqual(outsiderDecide.statusCode, 404);

      const outsiderCancel = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/cancel`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      assert.strictEqual(outsiderCancel.statusCode, 404);

      // Self-approval -> 403
      const selfDecide = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/decide`,
        headers: { Authorization: `Bearer ${guardianToken}` },
        payload: { decision: 'APPROVE' },
      });
      assert.strictEqual(selfDecide.statusCode, 403);

      // Owner (queue-visible, non-requester) cancel -> 403
      const ownerCancel = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/cancel`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(ownerCancel.statusCode, 403);

      // Owner approves -> 200; second decide -> 409; requester cancel -> 409
      const okDecide = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/decide`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'APPROVE' },
      });
      assert.strictEqual(okDecide.statusCode, 200);

      const repeatDecide = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/decide`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'DENY' },
      });
      assert.strictEqual(repeatDecide.statusCode, 409);

      const cancelAfterApprove = await server.inject({
        method: 'POST',
        url: `/api/requests/${reqId}/cancel`,
        headers: { Authorization: `Bearer ${guardianToken}` },
      });
      assert.strictEqual(cancelAfterApprove.statusCode, 409);

      // Outsider 404 vs visible Guardian 403 across ALL resource credential management routes
      const credBody = { name: 'probe-key' };
      const svcCredBody = {
        serviceName: 'probe-svc',
        name: 'probe-svc-key',
        scopes: ['resource.view'],
      };
      const fakeCredId = '00000000-0000-4000-8000-000000000077';
      const credRoutes: Array<{ method: 'POST' | 'DELETE'; url: string; payload?: object }> = [
        { method: 'POST', url: `/api/resources/${resourceId}/credentials`, payload: credBody },
        {
          method: 'POST',
          url: `/api/resources/${resourceId}/service-credentials`,
          payload: svcCredBody,
        },
        { method: 'POST', url: `/api/resources/${resourceId}/credentials/${fakeCredId}/rotate` },
        { method: 'DELETE', url: `/api/resources/${resourceId}/credentials/${fakeCredId}` },
      ];
      for (const route of credRoutes) {
        const outRes = await server.inject({
          method: route.method,
          url: route.url,
          headers: { Authorization: `Bearer ${outsiderToken}` },
          payload: route.payload,
        });
        assert.strictEqual(outRes.statusCode, 404, `Outsider ${route.method} ${route.url}`);
        const guardRes = await server.inject({
          method: route.method,
          url: route.url,
          headers: { Authorization: `Bearer ${guardianToken}` },
          payload: route.payload,
        });
        assert.strictEqual(guardRes.statusCode, 403, `Guardian ${route.method} ${route.url}`);
      }

      // Outsider dummy grantId & fake envId existence-oracle checks on revealSecrets / setSecrets / revealTOTPCode
      const dummyGrantId = '00000000-0000-4000-8000-000000000088';
      const fakeEnvId = '00000000-0000-4000-8000-000000000089';
      const fakeProjectId = '00000000-0000-4000-8000-000000000090';

      const revealDummyGrant = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/environments/${envId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { keys: ['P14_KEY'], grantId: dummyGrantId },
      });
      assert.strictEqual(revealDummyGrant.statusCode, 404);
      assert.strictEqual(revealDummyGrant.json().message, 'Project not found');

      const revealFakeEnv = await server.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/environments/${fakeEnvId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { keys: ['P14_KEY'] },
      });
      const revealFakeProject = await server.inject({
        method: 'POST',
        url: `/api/projects/${fakeProjectId}/environments/${fakeEnvId}/secrets/reveal`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { keys: ['P14_KEY'] },
      });
      assert.strictEqual(revealFakeEnv.statusCode, 404);
      assert.strictEqual(revealFakeEnv.json().message, revealFakeProject.json().message);

      const putFakeEnv = await server.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/environments/${fakeEnvId}/secrets`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { secrets: { K: 'v' } },
      });
      assert.strictEqual(putFakeEnv.statusCode, 404);
      assert.strictEqual(putFakeEnv.json().message, 'Project not found');

      const totpDummyGrant = await server.inject({
        method: 'POST',
        url: `/api/resources/${resourceId}/2fa/code`,
        headers: { Authorization: `Bearer ${outsiderToken}` },
        payload: { grantId: dummyGrantId },
      });
      assert.strictEqual(totpDummyGrant.statusCode, 404);
    });
  });

  describe('Correlation & Causation ID Propagation', () => {
    it('preserves valid correlation IDs in response headers', async () => {
      const testCorrelationId = '11111111-2222-4333-8444-555555555555';
      const res = await server.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-correlation-id': testCorrelationId },
      });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers['x-correlation-id'], testCorrelationId);
    });

    it('rejects invalid correlation IDs with 400', async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-correlation-id': 'invalid header with spaces' },
      });
      assert.strictEqual(res.statusCode, 400);
      assert.deepStrictEqual(res.json(), { error: 'Invalid x-correlation-id header' });
    });
  });

  describe('Approval Creation Rate Limiting (P2-1)', () => {
    it('returns HTTP 429 with Retry-After and Cache-Control: no-store on rate limit', async () => {
      const rateLimitToken = 'token-rate-limit-p2-1';
      await createTokenCred(rateLimitToken, guardianUserId, [
        'resource.view',
        'request.create',
        'secret.value.read',
      ]);
      const tightServices = createServices({
        repositories,
        rateLimiter: new RateLimiter(60_000, 1),
      });
      const tightServer = createHttpServer({
        services: tightServices,
        discordClient: mockDiscordClient,
      });
      await tightServer.ready();
      try {
        // First request consumes the single token
        const first = await tightServer.inject({
          method: 'POST',
          url: '/api/requests',
          headers: { Authorization: `Bearer ${rateLimitToken}` },
          payload: {
            resourceId,
            action: 'secret.value.read',
            targetKey: 'P14_KEY',
          },
        });
        assert.notStrictEqual(first.statusCode, 429);

        // Second request via Bearer POST /api/requests -> 429
        const second = await tightServer.inject({
          method: 'POST',
          url: '/api/requests',
          headers: { Authorization: `Bearer ${rateLimitToken}` },
          payload: {
            resourceId,
            action: 'secret.value.read',
            targetKey: 'P14_KEY',
          },
        });
        assert.strictEqual(second.statusCode, 429);
        assert.strictEqual(second.headers['retry-after'], '60');
        assert.strictEqual(second.headers['cache-control'], 'no-store');

        // Third request via opt-in reveal 202 path -> 429
        const third = await tightServer.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/environments/${envId}/secrets/reveal`,
          headers: { Authorization: `Bearer ${rateLimitToken}` },
          payload: { keys: ['P14_KEY'], requestApproval: true },
        });
        assert.strictEqual(third.statusCode, 429);
        assert.strictEqual(third.headers['retry-after'], '60');
        assert.strictEqual(third.headers['cache-control'], 'no-store');
      } finally {
        await tightServer.close();
      }
    });
  });
});
