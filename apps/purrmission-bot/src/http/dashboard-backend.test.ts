import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { createDiscordPrincipal } from '../domain/principal.js';
import type { Services } from '../domain/services.js';
import {
  createDashboardTestEnv,
  createWebSessionAuth,
  DASHBOARD_TEST_USERS,
  mintPawthyToken,
  type DashboardTestEnv,
} from '../test/dashboardTestHelper.js';
import type { SqliteTestDb } from '../test/sqliteTestDb.js';
import { SPA_CONTENT_SECURITY_POLICY } from './server.js';

describe('Dashboard Backend Wave 2A (real SQLite)', () => {
  let envCtx: DashboardTestEnv;
  let db: SqliteTestDb;
  let services: Services;
  let server: FastifyInstance;

  const { ownerId, writerId, readerId, guardianId, outsiderId, newOwnerId } = DASHBOARD_TEST_USERS;

  beforeEach(async () => {
    envCtx = await createDashboardTestEnv('dashboard-backend');
    db = envCtx.db;
    services = envCtx.services;
    server = envCtx.server;
  });

  afterEach(async () => {
    await envCtx.cleanup();
  });

  describe('Static SPA serving, CSP, and stream wiring', () => {
    it('serves static assets and SPA fallback with exact CSP while keeping /api/* as JSON 404', async () => {
      const assetRes = await server.inject({ method: 'GET', url: '/assets/app.js' });
      assert.equal(assetRes.statusCode, 200);
      assert.match(assetRes.body, /purrmission/);
      assert.equal(assetRes.headers['content-security-policy'], SPA_CONTENT_SECURITY_POLICY);
      assert.equal(assetRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(assetRes.headers['referrer-policy'], 'no-referrer');

      const spaFallback = await server.inject({
        method: 'GET',
        url: '/projects/some-uuid/secrets',
      });
      assert.equal(spaFallback.statusCode, 200);
      assert.match(spaFallback.body, /Purrmission SPA/);
      assert.equal(spaFallback.headers['content-security-policy'], SPA_CONTENT_SECURITY_POLICY);

      const apiNotFound = await server.inject({ method: 'GET', url: '/api/nonexistent-endpoint' });
      assert.equal(apiNotFound.statusCode, 404);
      assert.equal(apiNotFound.json().error, 'not_found');
      assert.equal(
        apiNotFound.headers['content-security-policy'],
        "default-src 'none'; frame-ancestors 'none'"
      );

      const healthRes = await server.inject({ method: 'GET', url: '/health' });
      assert.equal(healthRes.statusCode, 200);

      // Stream routes are wired on server.ts (unauthenticated -> 401, not 404)
      const streamRes = await server.inject({ method: 'GET', url: '/api/approvals/stream' });
      assert.equal(streamRes.statusCode, 401);
    });
  });

  describe('Metadata-only GET /secrets and web-session opt-in reveal approval', () => {
    it('returns metadata-only SecretMetadataDTOs with zero decryption and private, no-store', async () => {
      const ownerToken = await mintPawthyToken(db, ownerId, 'paw_owner_meta_1');
      const writerToken = await mintPawthyToken(db, writerId, 'paw_writer_meta_1');
      const readerToken = await mintPawthyToken(db, readerId, 'paw_reader_meta_1');
      const outsiderToken = await mintPawthyToken(db, outsiderId, 'paw_outsider_meta_1');

      const projRes = await server.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { name: 'Vault Alpha', description: 'Production secrets' },
      });
      assert.equal(projRes.statusCode, 201);
      const project = projRes.json();
      assert.equal(project.description, 'Production secrets');
      assert.ok(project.capabilities?.decisions?.length > 0);

      await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/members`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { userId: writerId, role: 'WRITER' },
      });
      await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/members`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { userId: readerId, role: 'READER' },
      });

      const envRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/environments`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: { name: 'Production', slug: 'prod' },
      });
      assert.equal(envRes.statusCode, 201);
      const env = envRes.json();
      assert.ok(env.capabilities?.decisions?.length > 0);

      const putRes = await server.inject({
        method: 'PUT',
        url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
        headers: { Authorization: `Bearer ${ownerToken}` },
        payload: {
          secrets: {
            API_TOKEN: 'super-secret-token',
            DB_PASSWORD: 'super-secret-password',
            STRIPE_KEY: 'sk_live_secret',
          },
        },
      });
      assert.equal(putRes.statusCode, 200);

      // Guard decrypting methods to prove ZERO decryption occurs on GET /secrets
      const origFindByResourceId = db.repositories.resourceFields.findByResourceId.bind(
        db.repositories.resourceFields
      );
      const origFindByResourceAndName = db.repositories.resourceFields.findByResourceAndName.bind(
        db.repositories.resourceFields
      );
      db.repositories.resourceFields.findByResourceId = async () => {
        throw new Error('Metadata GET /secrets must never call decrypting findByResourceId');
      };
      db.repositories.resourceFields.findByResourceAndName = async () => {
        throw new Error('Metadata GET /secrets must never call decrypting findByResourceAndName');
      };

      try {
        // Owner paginated metadata fetch
        const page1 = await server.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/environments/${env.id}/secrets?limit=2`,
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(page1.statusCode, 200);
        assert.equal(page1.headers['cache-control'], 'private, no-store');
        const body1 = page1.json();
        assert.equal(body1.items.length, 2);
        assert.ok(typeof body1.nextCursor === 'string');
        for (const item of body1.items) {
          assert.equal(item.kind, 'SECRET');
          assert.equal('value' in item, false);
          assert.ok(
            item.capabilities?.decisions?.some(
              (d: { capability: string }) => d.capability === 'secret.value.read'
            )
          );
        }

        const page2 = await server.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/environments/${env.id}/secrets?limit=2&cursor=${encodeURIComponent(body1.nextCursor)}`,
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(page2.statusCode, 200);
        const body2 = page2.json();
        assert.equal(body2.items.length, 1);
        assert.equal(body2.nextCursor, null);

        // Writer and Reader can read metadata too
        const writerRes = await server.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/environments/${env.id}/secrets?filter=db_`,
          headers: { Authorization: `Bearer ${writerToken}` },
        });
        assert.equal(writerRes.statusCode, 200);
        assert.equal(writerRes.json().items.length, 1);
        assert.equal(writerRes.json().items[0].key, 'DB_PASSWORD');

        const readerRes = await server.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
          headers: { Authorization: `Bearer ${readerToken}` },
        });
        assert.equal(readerRes.statusCode, 200);
        assert.equal(readerRes.json().items.length, 3);

        // Outsider gets 404 anti-enumeration
        const outsiderRes = await server.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/environments/${env.id}/secrets`,
          headers: { Authorization: `Bearer ${outsiderToken}` },
        });
        assert.equal(outsiderRes.statusCode, 404);
      } finally {
        db.repositories.resourceFields.findByResourceId = origFindByResourceId;
        db.repositories.resourceFields.findByResourceAndName = origFindByResourceAndName;
      }
    });

    it('uses WEB authFamily and purrmission-web audience for web-session opt-in reveal approval and grant redemption', async () => {
      const ownerSession = await createWebSessionAuth(db, services, ownerId);
      const guardianSession = await createWebSessionAuth(db, services, guardianId);

      // Owner creates project + env + secret + adds explicit Guardian (who has resource.view & request.create, but NOT secret.value.read)
      const proj = await services.ports.createProject(createDiscordPrincipal(ownerId), {
        name: 'Web Reveal Project',
      });
      const env = await services.ports.createEnvironment(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        name: 'Staging',
        slug: 'staging',
      });
      assert.ok(env.resourceId);
      await services.ports.setSecrets(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        envId: env.id,
        secrets: { WEB_SECRET: 'web-plaintext-value' },
      });
      await services.resource.addGuardianWithPrincipal(
        env.resourceId,
        guardianId,
        createDiscordPrincipal(ownerId)
      );

      // Guardian requests scoped secret access via web session
      const revealReqRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: guardianSession.webHeaders,
        payload: {
          keys: ['WEB_SECRET'],
          requestApproval: true,
          reason: 'Incident debugging',
        },
      });
      assert.equal(revealReqRes.statusCode, 202);
      const pending = revealReqRes.json();
      assert.equal(pending.status, 'PENDING');
      assert.ok(pending.requestId);

      // Verify persisted request has WEB authFamily + purrmission-web audience (NOT PAWTHY_CLI)
      const persistedReq = await db.repositories.approvalRequests.findById(pending.requestId);
      assert.ok(persistedReq);
      assert.equal(persistedReq.authFamily, 'WEB');
      assert.equal(persistedReq.audience, 'purrmission-web');

      // Owner approves via web session
      const decideRes = await server.inject({
        method: 'POST',
        url: `/api/requests/${pending.requestId}/decide`,
        headers: ownerSession.webHeaders,
        payload: { decision: 'APPROVE' },
      });
      assert.equal(decideRes.statusCode, 200);

      const grant = await db.repositories.approvalGrants.findByRequestId(pending.requestId);
      assert.ok(grant);
      assert.equal(grant.authFamily, 'WEB');
      assert.equal(grant.audience, 'purrmission-web');

      // Guardian redeems grant via web session
      const redeemRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/environments/${env.id}/secrets/reveal`,
        headers: guardianSession.webHeaders,
        payload: { keys: ['WEB_SECRET'], grantId: grant.id },
      });
      assert.equal(redeemRes.statusCode, 200);
      assert.equal(redeemRes.headers['cache-control'], 'no-store');
      assert.deepEqual(redeemRes.json().secrets, { WEB_SECRET: 'web-plaintext-value' });
    });
  });

  describe('Project, Membership, Environment CRUD, Transfer & Recent-Auth', () => {
    it('supports project PATCH, members CRUD, environment PATCH/DELETE, transfer with OWNER mirror reconciliation, and recent-auth gates', async () => {
      const freshOwner = await createWebSessionAuth(db, services, ownerId);
      const staleOwner = await createWebSessionAuth(db, services, ownerId, {
        recentAuthAt: new Date(Date.now() - 10 * 60 * 1000),
      });
      const writerSession = await createWebSessionAuth(db, services, writerId);
      const readerSession = await createWebSessionAuth(db, services, readerId);
      const newOwnerSession = await createWebSessionAuth(db, services, newOwnerId);

      // Create project
      const createRes = await server.inject({
        method: 'POST',
        url: '/api/projects',
        headers: freshOwner.webHeaders,
        payload: { name: 'Initial Name', description: 'Desc 1' },
      });
      assert.equal(createRes.statusCode, 201);
      const project = createRes.json();

      // List projects remains backwards-compatible array with hydrated capabilities
      const listRes = await server.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(listRes.statusCode, 200);
      const projects = listRes.json();
      assert.ok(Array.isArray(projects));
      assert.equal(projects.length, 1);
      assert.ok(projects[0].capabilities?.target?.type === 'PROJECT');

      // PATCH project
      const patchRes = await server.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        headers: freshOwner.webHeaders,
        payload: { name: 'Renamed Project', description: 'Updated Desc' },
      });
      assert.equal(patchRes.statusCode, 200);
      assert.equal(patchRes.json().name, 'Renamed Project');
      assert.equal(patchRes.json().description, 'Updated Desc');

      // Members CRUD
      const addMemberRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/members`,
        headers: freshOwner.webHeaders,
        payload: { userId: readerId, role: 'READER' },
      });
      assert.equal(addMemberRes.statusCode, 201);
      assert.equal(addMemberRes.json().role, 'READER');

      await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/members`,
        headers: freshOwner.webHeaders,
        payload: { userId: writerId, role: 'WRITER' },
      });

      const membersRes = await server.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/members`,
        headers: { cookie: readerSession.cookieHeader },
      });
      assert.equal(membersRes.statusCode, 200);
      assert.equal(membersRes.json().length, 2);

      // Reader cannot patch project or manage members
      const readerPatch = await server.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        headers: readerSession.webHeaders,
        payload: { name: 'Hacked' },
      });
      assert.equal(readerPatch.statusCode, 403);

      // Owner upgrades reader to WRITER, then deletes
      const upgradeRes = await server.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}/members/${readerId}`,
        headers: freshOwner.webHeaders,
        payload: { role: 'WRITER' },
      });
      assert.equal(upgradeRes.statusCode, 200);
      assert.equal(upgradeRes.json().role, 'WRITER');

      const delMemberRes = await server.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}/members/${readerId}`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(delMemberRes.statusCode, 204);

      // Create two environments
      const env1 = (
        await server.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/environments`,
          headers: freshOwner.webHeaders,
          payload: { name: 'Dev', slug: 'dev' },
        })
      ).json();
      const env2 = (
        await server.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/environments`,
          headers: freshOwner.webHeaders,
          payload: { name: 'Prod', slug: 'prod' },
        })
      ).json();

      // Writer can PATCH environment name/slug
      const writerEnvPatch = await server.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}/environments/${env1.id}`,
        headers: writerSession.webHeaders,
        payload: { name: 'Development', slug: 'development' },
      });
      assert.equal(writerEnvPatch.statusCode, 200);
      assert.equal(writerEnvPatch.json().slug, 'development');

      // Writer CANNOT delete environment
      const writerEnvDel = await server.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}/environments/${env1.id}`,
        headers: writerSession.webHeaders,
      });
      assert.equal(writerEnvDel.statusCode, 403);

      // Owner deletes env1 -> linked resource atomically deleted and its credentials revoked
      const ownerEnvDel = await server.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}/environments/${env1.id}`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(ownerEnvDel.statusCode, 204);
      assert.equal(await db.repositories.resources.findById(env1.resourceId), null);
      const revokedCreds = await db.repositories.credentials.findByTarget(
        'RESOURCE',
        env1.resourceId
      );
      assert.ok(revokedCreds.every((c) => c.revokedAt !== null));

      // Transfer project: stale web session rejected with 403 RECENT_AUTH_REQUIRED
      const staleTransfer = await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/transfer`,
        headers: staleOwner.webHeaders,
        payload: { newOwnerId },
      });
      assert.equal(staleTransfer.statusCode, 403);
      assert.equal(staleTransfer.json().error, 'RECENT_AUTH_REQUIRED');

      // Fresh web session transfers ownership and reconciles stale OWNER mirror on env2's resource
      const transferRes = await server.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/transfer`,
        headers: freshOwner.webHeaders,
        payload: { newOwnerId },
      });
      assert.equal(transferRes.statusCode, 200);
      assert.equal(transferRes.json().ownerId, newOwnerId);

      // Verify old owner's stale OWNER mirror row was deleted atomically!
      const oldOwnerMirror = await db.repositories.guardians.findByResourceAndUser(
        env2.resourceId,
        ownerId
      );
      assert.equal(oldOwnerMirror, null);

      // Old owner immediately loses visibility (404)
      const oldOwnerGet = await server.inject({
        method: 'GET',
        url: `/api/projects/${project.id}`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(oldOwnerGet.statusCode, 404);

      // New owner has full ownership and can delete project (stale check then fresh delete)
      const staleNewOwner = await createWebSessionAuth(db, services, newOwnerId, {
        recentAuthAt: new Date(Date.now() - 10 * 60 * 1000),
      });
      const staleDelete = await server.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}`,
        headers: staleNewOwner.webHeaders,
      });
      assert.equal(staleDelete.statusCode, 403);
      assert.equal(staleDelete.json().error, 'RECENT_AUTH_REQUIRED');

      const deleteRes = await server.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}`,
        headers: newOwnerSession.webHeaders,
      });
      assert.equal(deleteRes.statusCode, 204);
      assert.equal(await db.repositories.projects.findById(project.id), null);
      assert.equal(await db.repositories.resources.findById(env2.resourceId), null);
    });
  });
});
