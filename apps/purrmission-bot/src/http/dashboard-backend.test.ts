import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

import { loadWebAuthConfig } from '../config/webAuth.js';
import { computeKeyedDigestRecord } from '../domain/crypto.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import { createServices, type Services } from '../domain/services.js';
import { createSqliteTestDb, type SqliteTestDb } from '../test/sqliteTestDb.js';
import { createHttpServer, SPA_CONTENT_SECURITY_POLICY } from './server.js';

const WEB_ORIGIN = 'https://dashboard.purrmission.test';

const mockDiscordClient = {
  isReady: () => true,
  user: { tag: 'TestBot#0000' },
  channels: { fetch: async () => null },
  users: { fetch: async () => null },
  login: async () => {},
  destroy: () => {},
  on: () => {},
  once: () => {},
} as unknown as Client;

function createTestWebAuthConfig() {
  return loadWebAuthConfig({
    NODE_ENV: 'test',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'test-discord-client-secret-value',
    DISCORD_OAUTH_REDIRECT_URI: `${WEB_ORIGIN}/api/auth/discord/callback`,
    PURRMISSION_WEB_ORIGIN: WEB_ORIGIN,
    WEB_SESSION_DIGEST_KEY: 'aa'.repeat(32),
    WEB_OAUTH_ATTEMPT_KEY: 'bb'.repeat(32),
    WEB_CSRF_HMAC_KEY: 'cc'.repeat(32),
  });
}

async function mintPawthyToken(db: SqliteTestDb, userId: string, token: string): Promise<string> {
  const digest = computeKeyedDigestRecord(token, 'PAWTHY_TOKEN');
  await db.repositories.credentials.create({
    type: 'PAWTHY_TOKEN',
    subjectId: userId,
    name: `CLI token for ${userId}`,
    digest: digest.digest,
    digestKeyId: digest.keyId,
    prefix: token.slice(0, 8),
    scopes: [
      'project.create',
      'project.view',
      'project.update',
      'project.delete',
      'project.transfer',
      'project.members.view',
      'project.members.manage',
      'environment.view',
      'environment.create',
      'environment.update',
      'environment.delete',
      'resource.create',
      'resource.view',
      'resource.policy.manage',
      'resource.delete',
      'resource.api-key.list',
      'resource.api-key.mint',
      'resource.api-key.rotate',
      'resource.api-key.revoke',
      'secret.metadata.read',
      'secret.value.read',
      'secret.write',
      'secret.delete',
      'totp.metadata.read',
      'totp.code.read',
      'totp.recovery.read',
      'totp.link.manage',
      'totp.account.manage',
      'guardian.view',
      'guardian.context.read',
      'guardian.manage',
      'request.create',
      'request.view-own',
      'request.queue.view',
      'request.decide',
      'request.cancel-own',
      'grant.consume',
      'audit.full.read',
      'audit.operational.read',
      'audit.queue.read',
      'audit.own.read',
      'audit.export',
      'token.manage-own',
    ],
    audience: 'cli',
    targetType: 'ACCOUNT',
    targetId: userId,
    expiresAt: new Date(Date.now() + 3_600_000),
    revokedAt: null,
    revokedReason: null,
  });
  return token;
}

async function createWebSessionAuth(
  db: SqliteTestDb,
  services: Services,
  discordUserId: string,
  options: { recentAuthAt?: Date } = {}
): Promise<{
  sessionId: string;
  cookieHeader: string;
  csrfToken: string;
  webHeaders: Record<string, string>;
}> {
  const config = services.webAuth.requireConfig();
  const secret = `sess_${discordUserId}_${Math.random().toString(36).slice(2)}_${'x'.repeat(32)}`;
  const secretDigest = createHmac('sha256', config.sessionDigestKeys.activeKey)
    .update(`session:${secret}`)
    .digest('hex');
  const now = new Date();
  const recentAuthAt = options.recentAuthAt ?? now;

  const session = await db.repositories.webSessions.createSession({
    discordUserId,
    discordUsername: `user_${discordUserId}`,
    discordGlobalName: `User ${discordUserId}`,
    discordAvatar: null,
    secretDigest,
    digestKeyId: config.sessionDigestKeys.activeKeyId,
    csrfVersion: 1,
    createdAt: now,
    lastSeenAt: now,
    idleExpiresAt: new Date(now.getTime() + 30 * 60 * 1000),
    absoluteExpiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000),
    recentAuthAt,
    deviceLabel: 'Test Browser',
    lastUsedIp: '127.0.0.1',
  });

  const info = services.webAuth.getSessionInfo(session);
  const cookieHeader = `${config.sessionCookieName}=${secret}`;
  return {
    sessionId: session.id,
    cookieHeader,
    csrfToken: info.csrfToken,
    webHeaders: {
      cookie: cookieHeader,
      origin: WEB_ORIGIN,
      'x-csrf-token': info.csrfToken,
    },
  };
}

describe('Dashboard Backend Wave 2A (real SQLite)', () => {
  let db: SqliteTestDb;
  let services: Services;
  let server: FastifyInstance;
  let tempDistDir: string;

  const ownerId = '100000000000000001';
  const writerId = '100000000000000002';
  const readerId = '100000000000000003';
  const guardianId = '100000000000000004';
  const outsiderId = '100000000000000005';
  const newOwnerId = '100000000000000006';

  beforeEach(async () => {
    db = createSqliteTestDb('dashboard-backend');
    services = createServices({
      repositories: db.repositories,
      webAuthConfig: createTestWebAuthConfig(),
    });

    tempDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-web-dist-'));
    fs.mkdirSync(path.join(tempDistDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(tempDistDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Purrmission SPA</div></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tempDistDir, 'assets', 'app.js'),
      'console.log("purrmission");',
      'utf8'
    );

    server = createHttpServer({
      services,
      discordClient: mockDiscordClient,
      webDistDir: tempDistDir,
    });
    await server.ready();
  });

  afterEach(async () => {
    await server.close();
    await db.cleanup();
    fs.rmSync(tempDistDir, { recursive: true, force: true });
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

  describe('Resources, Guardians, and Credentials Recent-Auth', () => {
    it('supports resource CRUD, visibility-safe project context, FULL/SELF guardian scoping, and recent-auth on credentials', async () => {
      const freshOwner = await createWebSessionAuth(db, services, ownerId);
      const staleOwner = await createWebSessionAuth(db, services, ownerId, {
        recentAuthAt: new Date(Date.now() - 10 * 60 * 1000),
      });
      const guardianSession = await createWebSessionAuth(db, services, guardianId);
      const writerSession = await createWebSessionAuth(db, services, writerId);
      const outsiderSession = await createWebSessionAuth(db, services, outsiderId);
      const ownerCliToken = await mintPawthyToken(db, ownerId, 'paw_owner_res_cli');

      // Create standalone resource
      const createRes = await server.inject({
        method: 'POST',
        url: '/api/resources',
        headers: freshOwner.webHeaders,
        payload: { name: 'Standalone Vault' },
      });
      assert.equal(createRes.statusCode, 201);
      assert.equal(createRes.headers['cache-control'], 'no-store');
      const created = createRes.json();
      assert.ok(created.plaintextApiKey.startsWith('pur_'));
      assert.equal('digest' in created.credential, false);
      assert.equal('prefix' in created.credential, false);
      const standaloneId = created.resource.id;

      // Create project-linked resource to test anti-enumeration of project context for explicit Guardian
      const proj = await services.ports.createProject(createDiscordPrincipal(ownerId), {
        name: 'Secret Project Name',
      });
      await services.ports.addProjectMember(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        memberUserId: writerId,
        role: 'WRITER',
      });
      const env = await services.ports.createEnvironment(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const linkedResourceId = env.resourceId;

      // Add explicit guardian to linked resource
      const addGRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${linkedResourceId}/guardians`,
        headers: freshOwner.webHeaders,
        payload: { discordUserId: guardianId },
      });
      assert.equal(addGRes.statusCode, 201);

      // Owner sees project/env context on GET /api/resources/:id
      const ownerDetail = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(ownerDetail.statusCode, 200);
      assert.equal(ownerDetail.json().projectId, proj.id);
      assert.equal(ownerDetail.json().projectName, 'Secret Project Name');

      // Explicit Guardian sees resource metadata WITHOUT leaking project/env context
      const guardianDetail = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}`,
        headers: { cookie: guardianSession.cookieHeader },
      });
      assert.equal(guardianDetail.statusCode, 200);
      assert.equal(guardianDetail.json().projectId, undefined);
      assert.equal(guardianDetail.json().projectName, undefined);

      // Outsider gets 404
      const outsiderDetail = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}`,
        headers: { cookie: outsiderSession.cookieHeader },
      });
      assert.equal(outsiderDetail.statusCode, 404);

      // GET /api/resources/:id/guardians: Owner -> FULL, Guardian -> SELF, Writer/Outsider -> 404
      const ownerGuardians = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}/guardians`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(ownerGuardians.statusCode, 200);
      assert.equal(ownerGuardians.json().scope, 'FULL');
      assert.ok(ownerGuardians.json().guardians.length >= 2);

      const guardianSelf = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}/guardians`,
        headers: { cookie: guardianSession.cookieHeader },
      });
      assert.equal(guardianSelf.statusCode, 200);
      assert.equal(guardianSelf.json().scope, 'SELF');
      assert.equal(guardianSelf.json().selfAssignment.discordUserId, guardianId);
      assert.equal('guardians' in guardianSelf.json(), false);

      const writerGuardians = await server.inject({
        method: 'GET',
        url: `/api/resources/${linkedResourceId}/guardians`,
        headers: { cookie: writerSession.cookieHeader },
      });
      assert.equal(writerGuardians.statusCode, 404);

      // PATCH resource
      const patchRes = await server.inject({
        method: 'PATCH',
        url: `/api/resources/${standaloneId}`,
        headers: freshOwner.webHeaders,
        payload: { name: 'Renamed Standalone', mode: 'ONE_OF_N' },
      });
      assert.equal(patchRes.statusCode, 200);
      assert.equal(patchRes.json().name, 'Renamed Standalone');

      // Credentials recent-auth gate for web principals (CLI unaffected!)
      const staleMint = await server.inject({
        method: 'POST',
        url: `/api/resources/${standaloneId}/credentials`,
        headers: staleOwner.webHeaders,
        payload: { name: 'New Key' },
      });
      assert.equal(staleMint.statusCode, 403);
      assert.equal(staleMint.json().error, 'RECENT_AUTH_REQUIRED');

      const freshMint = await server.inject({
        method: 'POST',
        url: `/api/resources/${standaloneId}/credentials`,
        headers: freshOwner.webHeaders,
        payload: { name: 'New Key' },
      });
      assert.equal(freshMint.statusCode, 201);
      const mintedCredId = freshMint.json().credential.id;

      const staleRotate = await server.inject({
        method: 'POST',
        url: `/api/resources/${standaloneId}/credentials/${mintedCredId}/rotate`,
        headers: staleOwner.webHeaders,
      });
      assert.equal(staleRotate.statusCode, 403);
      assert.equal(staleRotate.json().error, 'RECENT_AUTH_REQUIRED');

      const staleRevoke = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${standaloneId}/credentials/${mintedCredId}`,
        headers: staleOwner.webHeaders,
      });
      assert.equal(staleRevoke.statusCode, 403);
      assert.equal(staleRevoke.json().error, 'RECENT_AUTH_REQUIRED');

      const staleSvc = await server.inject({
        method: 'POST',
        url: `/api/resources/${standaloneId}/service-credentials`,
        headers: staleOwner.webHeaders,
        payload: {
          serviceName: 'ci-runner',
          name: 'CI Key',
          scopes: ['resource.view'],
        },
      });
      assert.equal(staleSvc.statusCode, 403);
      assert.equal(staleSvc.json().error, 'RECENT_AUTH_REQUIRED');

      // CLI PAWTHY_TOKEN still mints/revokes without recentAuthAt
      const cliMint = await server.inject({
        method: 'POST',
        url: `/api/resources/${standaloneId}/credentials`,
        headers: { Authorization: `Bearer ${ownerCliToken}` },
        payload: { name: 'CLI Minted Key' },
      });
      assert.equal(cliMint.statusCode, 201);

      // Deleting linked resource directly returns 409
      const delLinked = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${linkedResourceId}`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(delLinked.statusCode, 409);

      // Deleting standalone resource requires recent-auth for web
      const staleDelRes = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${standaloneId}`,
        headers: staleOwner.webHeaders,
      });
      assert.equal(staleDelRes.statusCode, 403);
      assert.equal(staleDelRes.json().error, 'RECENT_AUTH_REQUIRED');

      const delStandalone = await server.inject({
        method: 'DELETE',
        url: `/api/resources/${standaloneId}`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(delStandalone.statusCode, 204);
      assert.equal(await db.repositories.resources.findById(standaloneId), null);
    });
  });

  describe('Personal TOTP CRUD, Resource 2FA Metadata, and Recovery Recent-Auth', () => {
    it('enforces personal-only TOTP catalog, tiered linked 2FA DTOs, and recent-auth on recovery reveal', async () => {
      const freshOwner = await createWebSessionAuth(db, services, ownerId);
      const staleOwner = await createWebSessionAuth(db, services, ownerId, {
        recentAuthAt: new Date(Date.now() - 10 * 60 * 1000),
      });
      const readerSession = await createWebSessionAuth(db, services, readerId);
      const outsiderSession = await createWebSessionAuth(db, services, outsiderId);
      const ownerCliToken = await mintPawthyToken(db, ownerId, 'paw_owner_totp_cli');

      // Create personal TOTP account (returns metadata only, never secret or backupKey)
      const createTotp = await server.inject({
        method: 'POST',
        url: '/api/totp',
        headers: freshOwner.webHeaders,
        payload: {
          accountName: 'GitHub Prod',
          secret: 'JBSWY3DPEHPK3PXP',
          issuer: 'GitHub',
          backupKey: 'RECOVERY-1234-5678',
        },
      });
      assert.equal(createTotp.statusCode, 201);
      assert.equal(createTotp.headers['cache-control'], 'no-store');
      const totpDto = createTotp.json();
      assert.equal(totpDto.scope, 'PERSONAL');
      assert.equal(totpDto.accountName, 'GitHub Prod');
      assert.equal('secret' in totpDto, false);
      assert.equal('backupKey' in totpDto, false);

      // GET /api/totp lists ONLY caller's personal accounts (never another user's)
      const ownerList = await server.inject({
        method: 'GET',
        url: '/api/totp',
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(ownerList.statusCode, 200);
      assert.equal(ownerList.headers['cache-control'], 'private, no-store');
      assert.equal(ownerList.json().items.length, 1);
      assert.equal(ownerList.json().items[0].scope, 'PERSONAL');

      const outsiderList = await server.inject({
        method: 'GET',
        url: '/api/totp',
        headers: { cookie: outsiderSession.cookieHeader },
      });
      assert.equal(outsiderList.statusCode, 200);
      assert.equal(outsiderList.json().items.length, 0);

      // GET / PATCH personal TOTP
      const detailRes = await server.inject({
        method: 'GET',
        url: `/api/totp/${totpDto.id}`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json().id, totpDto.id);

      const outsiderGet = await server.inject({
        method: 'GET',
        url: `/api/totp/${totpDto.id}`,
        headers: { cookie: outsiderSession.cookieHeader },
      });
      assert.equal(outsiderGet.statusCode, 404);

      const patchTotp = await server.inject({
        method: 'PATCH',
        url: `/api/totp/${totpDto.id}`,
        headers: freshOwner.webHeaders,
        payload: { accountName: 'GitHub Enterprise', issuer: 'GH' },
      });
      assert.equal(patchTotp.statusCode, 200);
      assert.equal(patchTotp.json().accountName, 'GitHub Enterprise');
      assert.equal(patchTotp.json().issuer, 'GH');

      // Recovery key reveal requires recent-auth for web principals, preserves CLI compatibility
      const staleRecovery = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpDto.id}/recovery`,
        headers: staleOwner.webHeaders,
      });
      assert.equal(staleRecovery.statusCode, 403);
      assert.equal(staleRecovery.json().error, 'RECENT_AUTH_REQUIRED');

      const freshRecovery = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpDto.id}/recovery`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(freshRecovery.statusCode, 200);
      assert.equal(freshRecovery.headers['cache-control'], 'no-store');
      assert.equal(freshRecovery.json().recoveryKey, 'RECOVERY-1234-5678');

      const cliRecovery = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpDto.id}/recovery`,
        headers: { Authorization: `Bearer ${ownerCliToken}` },
      });
      assert.equal(cliRecovery.statusCode, 200);
      assert.equal(cliRecovery.json().recoveryKey, 'RECOVERY-1234-5678');

      // Link TOTP to a project environment resource and test tiered GET /api/resources/:id/2fa
      const proj = await services.ports.createProject(createDiscordPrincipal(ownerId), {
        name: '2FA Project',
      });
      await services.ports.addProjectMember(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        memberUserId: readerId,
        role: 'READER',
      });
      const env = await services.ports.createEnvironment(createDiscordPrincipal(ownerId), {
        projectId: proj.id,
        name: 'Prod',
        slug: 'prod',
      });
      assert.ok(env.resourceId);
      const resId = env.resourceId;

      // Unlinked status
      const unlinkedRes = await server.inject({
        method: 'GET',
        url: `/api/resources/${resId}/2fa`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(unlinkedRes.statusCode, 200);
      assert.equal(unlinkedRes.json().linked, false);

      // Create link consent & link
      const consentRes = await server.inject({
        method: 'POST',
        url: `/api/totp/${totpDto.id}/link-consents`,
        headers: freshOwner.webHeaders,
        payload: {
          resourceId: resId,
          initiatingResourceOwnerId: ownerId,
          delegationPolicy: { allowDelegation: true, maxGrantTtlSeconds: 180 },
        },
      });
      assert.equal(consentRes.statusCode, 201);

      const linkRes = await server.inject({
        method: 'POST',
        url: `/api/resources/${resId}/2fa/link`,
        headers: freshOwner.webHeaders,
        payload: { totpAccountId: totpDto.id, consentId: consentRes.json().id },
      });
      assert.equal(linkRes.statusCode, 200);

      // Owner gets detailed DTO + delegationEnvelope
      const owner2fa = await server.inject({
        method: 'GET',
        url: `/api/resources/${resId}/2fa`,
        headers: { cookie: freshOwner.cookieHeader },
      });
      assert.equal(owner2fa.statusCode, 200);
      assert.equal(owner2fa.json().kind, 'TOTP_ACCOUNT');
      assert.equal(owner2fa.json().accountName, 'GitHub Enterprise');
      assert.ok(owner2fa.json().delegationEnvelope);

      // Reader gets boolean-only LinkedTOTPExistenceDTO (NO accountName, issuer, or delegationEnvelope)
      const reader2fa = await server.inject({
        method: 'GET',
        url: `/api/resources/${resId}/2fa`,
        headers: { cookie: readerSession.cookieHeader },
      });
      assert.equal(reader2fa.statusCode, 200);
      assert.equal(reader2fa.json().kind, 'TOTP_LINK_STATUS');
      assert.equal(reader2fa.json().linked, true);
      assert.equal('accountName' in reader2fa.json(), false);
      assert.equal('delegationEnvelope' in reader2fa.json(), false);

      // Outsider gets 404
      const outsider2fa = await server.inject({
        method: 'GET',
        url: `/api/resources/${resId}/2fa`,
        headers: { cookie: outsiderSession.cookieHeader },
      });
      assert.equal(outsider2fa.statusCode, 404);

      // DELETE personal TOTP account
      const delTotp = await server.inject({
        method: 'DELETE',
        url: `/api/totp/${totpDto.id}`,
        headers: freshOwner.webHeaders,
      });
      assert.equal(delTotp.statusCode, 204);
      assert.equal(await db.repositories.totp.findMetadataById(totpDto.id), null);
    });
  });
});
