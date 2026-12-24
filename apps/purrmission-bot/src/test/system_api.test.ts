import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServices, type Services } from '../domain/services.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import { createHttpServer } from '../http/server.js';
import { createSqliteTestDb, type SqliteTestDb } from './sqliteTestDb.js';
import { createMockDiscordClient } from './discordMock.js';

describe('System API E2E Tests (real services + real SQLite)', () => {
  let db: SqliteTestDb;
  let services: Services;
  let server: FastifyInstance;

  beforeEach(async () => {
    db = createSqliteTestDb('system-api');
    services = createServices({ repositories: db.repositories });
    server = createHttpServer({
      services,
      discordClient: createMockDiscordClient(),
    });
    await server.ready();
  });

  afterEach(async () => {
    await server.close();
    await db.cleanup();
  });

  async function mintPawthyToken(subjectId: string): Promise<string> {
    const flow = await services.auth.initiateDeviceFlow();
    const approved = await services.auth.approveSession(flow.userCode, subjectId);
    assert.equal(approved, true);
    const exchanged = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchanged?.token);
    return exchanged.token;
  }

  async function seedProjectEnvAndTokens() {
    const owner = createDiscordPrincipal('user-owner');
    const project = await services.project.createProject(
      { name: 'MyProject', ownerId: 'user-owner' },
      owner
    );
    const env = await services.project.createEnvironment(
      { projectId: project.id, name: 'Production', slug: 'prod' },
      owner
    );
    assert.ok(env.resourceId);

    await services.project.addMember(project.id, 'user-reader', 'READER', owner);
    await services.project.addMember(project.id, 'user-writer', 'WRITER', owner);

    const [ownerToken, readerToken, writerToken] = await Promise.all([
      mintPawthyToken('user-owner'),
      mintPawthyToken('user-reader'),
      mintPawthyToken('user-writer'),
    ]);

    return {
      project,
      env,
      resourceId: env.resourceId,
      ownerToken,
      readerToken,
      writerToken,
    };
  }

  describe('POST /api/requests', () => {
    it('returns 400 when body validation fails', async () => {
      const response = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {},
      });
      assert.equal(response.statusCode, 400);
      assert.equal(JSON.parse(response.payload).error, 'Invalid request body');
    });

    it('returns 401 when API key is invalid', async () => {
      const { resourceId } = await services.resource
        .createResource('ApiKey Res', createDiscordPrincipal('owner-1'))
        .then((r) => ({ resourceId: r.resource.id }));

      const response = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: { resourceId, apiKey: 'invalid-key' },
      });
      assert.equal(response.statusCode, 401);
      assert.equal(JSON.parse(response.payload).error, 'Invalid API key');
    });

    it('returns 401 when resourceId does not match API key resource', async () => {
      const owner = createDiscordPrincipal('owner-1');
      const { resource: resA, plaintextApiKey: keyA } = await services.resource.createResource(
        'Res A',
        owner
      );
      const { resource: resB } = await services.resource.createResource('Res B', owner);
      assert.notEqual(resA.id, resB.id);

      const response = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: { resourceId: resB.id, apiKey: keyA },
      });
      assert.equal(response.statusCode, 401);
      assert.equal(JSON.parse(response.payload).error, 'Resource ID does not match API key');
    });

    it('returns 201 and persists the approval request when API key is valid', async () => {
      const owner = createDiscordPrincipal('owner-1');
      const { resource, plaintextApiKey } = await services.resource.createResource(
        'Test Resource',
        owner
      );
      await services.resource.createField(resource.id, 'API_KEY', 'secret-val', owner);

      const response = await server.inject({
        method: 'POST',
        url: '/api/requests',
        payload: { resourceId: resource.id, apiKey: plaintextApiKey, targetKey: 'API_KEY' },
      });
      assert.equal(response.statusCode, 201);
      const data = JSON.parse(response.payload);
      assert.ok(data.requestId);
      assert.equal(data.status, 'PENDING');
      assert.equal(data.resourceId, resource.id);
      assert.equal(data.resourceName, 'Test Resource');

      const persisted = await db.repositories.approvalRequests.findById(data.requestId);
      assert.equal(persisted?.status, 'PENDING');
    });
  });

  describe('GET /api/projects/:projectId/environments/:envId/secrets', () => {
    it('returns 401 when Authorization header is missing or invalid', async () => {
      const missing = await server.inject({
        method: 'GET',
        url: '/api/projects/b0f19c99-d41c-43be-82a8-9d7a96df3222/environments/e0f19c99-d41c-43be-82a8-9d7a96df3222/secrets',
      });
      assert.equal(missing.statusCode, 401);

      const invalid = await server.inject({
        method: 'GET',
        url: '/api/projects/b0f19c99-d41c-43be-82a8-9d7a96df3222/environments/e0f19c99-d41c-43be-82a8-9d7a96df3222/secrets',
        headers: { Authorization: 'Bearer invalid-token' },
      });
      assert.equal(invalid.statusCode, 401);
    });

    it('returns metadata-only DTOs with private, no-store and rejects URL grant/key params', async () => {
      const { project, env, ownerToken } = await seedProjectEnvAndTokens();

      const rejectedQuery = await server.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets?grantId=grant-1&keys=DB_PASS`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(rejectedQuery.statusCode, 400);

      const response = await server.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      const data = JSON.parse(response.payload);
      assert.ok(Array.isArray(data.items));
      assert.equal(data.nextCursor, null);
    });
  });

  describe('PUT /api/projects/:projectId/environments/:envId/secrets', () => {
    it('returns 403 Forbidden for READER via real RBAC policy enforcement', async () => {
      const { project, env, readerToken, resourceId } = await seedProjectEnvAndTokens();

      const response = await server.inject({
        method: 'PUT',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
        headers: { Authorization: `Bearer ${readerToken}` },
        payload: { secrets: { FOO: 'bar' } },
      });

      assert.equal(response.statusCode, 403);
      assert.equal(JSON.parse(response.payload).error, 'INSUFFICIENT_PERMISSIONS');
      assert.deepEqual(
        await db.repositories.resourceFields.findMetadataByResourceId(resourceId),
        []
      );
    });

    it('persists encrypted secrets for OWNER and WRITER via real SQLite repositories', async () => {
      const { project, env, ownerToken, writerToken, resourceId } = await seedProjectEnvAndTokens();

      const ownerRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { secrets: { FOO: 'bar', BAZ: 'qux' } },
      });
      assert.equal(ownerRes.statusCode, 200);
      assert.equal(
        (await db.repositories.resourceFields.findByResourceAndName(resourceId, 'FOO'))?.value,
        'bar'
      );

      // Verify raw DB stores ciphertext, not plaintext
      const rawRow = await db.prisma.resourceField.findFirst({
        where: { resourceId, name: 'FOO' },
      });
      assert.ok(rawRow?.value.startsWith('v1:'));

      const writerRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
        headers: { Authorization: `Bearer ${writerToken}` },
        payload: { secrets: { WRITER_KEY: 'allowed' } },
      });
      assert.equal(writerRes.statusCode, 200);
      assert.equal(
        (await db.repositories.resourceFields.findByResourceAndName(resourceId, 'WRITER_KEY'))
          ?.value,
        'allowed'
      );
    });
  });
});
