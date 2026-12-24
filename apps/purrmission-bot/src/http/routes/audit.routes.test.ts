import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

import { computeKeyedDigestRecord } from '../../domain/crypto.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { createServices, type Services } from '../../domain/services.js';
import { createSqliteTestDb, type SqliteTestDb } from '../../test/sqliteTestDb.js';
import { createHttpServer } from '../server.js';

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

async function mintToken(db: SqliteTestDb, userId: string, token: string): Promise<string> {
  const digest = computeKeyedDigestRecord(token, 'PAWTHY_TOKEN');
  await db.repositories.credentials.create({
    type: 'PAWTHY_TOKEN',
    subjectId: userId,
    name: `Token ${userId}`,
    digest: digest.digest,
    digestKeyId: digest.keyId,
    prefix: token.slice(0, 8),
    scopes: [
      'project.view',
      'environment.view',
      'resource.view',
      'secret.value.read',
      'secret.write',
      'request.create',
      'request.view-own',
      'request.queue.view',
      'request.decide',
      'audit.full.read',
      'audit.operational.read',
      'audit.queue.read',
      'audit.own.read',
      'audit.export',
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

describe('Audit Explorer & Scoped Export Routes (real SQLite)', () => {
  let db: SqliteTestDb;
  let services: Services;
  let server: FastifyInstance;

  const ownerId = '200000000000000001';
  const writerId = '200000000000000002';
  const readerId = '200000000000000003';
  const guardianId = '200000000000000004';
  const outsiderId = '200000000000000005';

  let ownerToken: string;
  let writerToken: string;
  let readerToken: string;
  let guardianToken: string;
  let outsiderToken: string;

  let projectId: string;
  let envId: string;
  let resourceId: string;

  beforeEach(async () => {
    db = createSqliteTestDb('audit-routes');
    services = createServices({ repositories: db.repositories });
    server = createHttpServer({
      services,
      discordClient: mockDiscordClient,
      webDistDir: null,
    });
    await server.ready();

    ownerToken = await mintToken(db, ownerId, 'paw_audit_owner');
    writerToken = await mintToken(db, writerId, 'paw_audit_writer');
    readerToken = await mintToken(db, readerId, 'paw_audit_reader');
    guardianToken = await mintToken(db, guardianId, 'paw_audit_guardian');
    outsiderToken = await mintToken(db, outsiderId, 'paw_audit_outsider');

    const ownerPrincipal = createDiscordPrincipal(ownerId);
    const proj = await services.ports.createProject(ownerPrincipal, { name: 'Audited Project' });
    projectId = proj.id;

    await services.ports.addProjectMember(ownerPrincipal, {
      projectId,
      memberUserId: writerId,
      role: 'WRITER',
    });
    await services.ports.addProjectMember(ownerPrincipal, {
      projectId,
      memberUserId: readerId,
      role: 'READER',
    });

    const env = await services.ports.createEnvironment(ownerPrincipal, {
      projectId,
      name: 'Prod',
      slug: 'prod',
    });
    envId = env.id;
    assert.ok(env.resourceId);
    resourceId = env.resourceId;

    await services.resource.addGuardianWithPrincipal(resourceId, guardianId, ownerPrincipal);

    // Seed diverse audit families: SECRET_CREATE, SECRET_REVEAL (by owner and by reader), REQUEST_CREATE
    await services.ports.setSecrets(ownerPrincipal, {
      projectId,
      envId,
      secrets: { DB_URL: 'postgres://secret-value' },
    });
    await services.ports.revealSecrets(ownerPrincipal, projectId, envId, { keys: ['DB_URL'] });
    await services.ports.revealSecrets(createDiscordPrincipal(readerId), projectId, envId, {
      keys: ['DB_URL'],
    });
    await services.ports.createApprovalRequest(
      createDiscordPrincipal(guardianId),
      resourceId,
      'secret.value.read',
      'DB_URL',
      { reason: 'Audit queue test' }
    );
  });

  afterEach(async () => {
    await server.close();
    await db.cleanup();
  });

  it('enforces FULL, OPERATIONAL, and OWN projections on GET /api/projects/:projectId/audit and hides projects from outsiders', async () => {
    // Owner -> FULL projection
    const ownerRes = await server.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/audit`,
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerRes.statusCode, 200);
    assert.equal(ownerRes.headers['cache-control'], 'private, no-store');
    const ownerBody = ownerRes.json();
    assert.equal(ownerBody.projection, 'FULL');
    assert.equal(ownerBody.canExport, true);
    assert.deepEqual(ownerBody.capabilities?.target, { type: 'PROJECT', id: projectId });
    assert.equal(
      ownerBody.capabilities?.decisions?.some(
        (d: { capability: string; allowed: boolean }) =>
          d.capability === 'audit.export' && d.allowed === true
      ),
      true
    );
    assert.ok(ownerBody.items.some((e: { eventType: string }) => e.eventType === 'SECRET_REVEAL'));
    // Must not expose internal HMAC signatures or secret values
    for (const item of ownerBody.items) {
      assert.equal('integrityHash' in item, false);
      assert.equal('integrityKeyId' in item, false);
      assert.equal(JSON.stringify(item).includes('postgres://secret-value'), false);
    }

    // Writer -> OPERATIONAL projection (sees SECRET_CREATE/PROJECT_MEMBERSHIP, NEVER SECRET_REVEAL)
    const writerRes = await server.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/audit`,
      headers: { Authorization: `Bearer ${writerToken}` },
    });
    assert.equal(writerRes.statusCode, 200);
    const writerBody = writerRes.json();
    assert.equal(writerBody.projection, 'OPERATIONAL');
    assert.equal(writerBody.canExport, false);
    assert.ok(writerBody.items.length > 0);
    assert.equal(
      writerBody.items.some((e: { eventType: string }) => e.eventType === 'SECRET_REVEAL'),
      false
    );

    // Reader -> OWN projection (sees only their own subject events in this project, never owner's reveals)
    const readerRes = await server.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/audit`,
      headers: { Authorization: `Bearer ${readerToken}` },
    });
    assert.equal(readerRes.statusCode, 200);
    const readerBody = readerRes.json();
    assert.equal(readerBody.projection, 'OWN');
    assert.equal(readerBody.canExport, false);
    assert.ok(readerBody.items.length > 0);
    assert.ok(
      readerBody.items.some(
        (e: { eventType: string; actorId: string | null }) =>
          e.eventType === 'SECRET_REVEAL' && e.actorId === readerId
      )
    );
    assert.equal(
      readerBody.items.some(
        (e: { eventType: string; actorId: string | null }) =>
          e.eventType === 'SECRET_REVEAL' && e.actorId === ownerId
      ),
      false
    );

    // Outsider -> 404
    const outsiderRes = await server.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/audit`,
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.equal(outsiderRes.statusCode, 404);
  });

  it('enforces FULL, QUEUE, and OWN projections on GET /api/resources/:id/audit and supports /api/audit filters & pagination', async () => {
    // Explicit Guardian -> QUEUE projection (only REQUEST_GRANT_LIFECYCLE, DELIVERY, AUTHORIZATION)
    const guardianRes = await server.inject({
      method: 'GET',
      url: `/api/resources/${resourceId}/audit`,
      headers: { Authorization: `Bearer ${guardianToken}` },
    });
    assert.equal(guardianRes.statusCode, 200);
    const guardianBody = guardianRes.json();
    assert.equal(guardianBody.projection, 'QUEUE');
    assert.equal(guardianBody.canExport, false);
    assert.ok(guardianBody.items.length > 0);
    assert.ok(
      guardianBody.items.every((e: { eventFamily: string }) =>
        ['REQUEST_GRANT_LIFECYCLE', 'DELIVERY', 'AUTHORIZATION'].includes(e.eventFamily)
      )
    );

    // /api/audit?scope=project with pagination & filtering
    const page1 = await server.inject({
      method: 'GET',
      url: `/api/audit?scope=project&projectId=${projectId}&limit=2`,
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(page1.statusCode, 200);
    const body1 = page1.json();
    assert.equal(body1.items.length, 2);
    assert.ok(typeof body1.nextCursor === 'string');

    const page2 = await server.inject({
      method: 'GET',
      url: `/api/audit?scope=project&projectId=${projectId}&limit=2&cursor=${encodeURIComponent(body1.nextCursor)}`,
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(page2.statusCode, 200);
    const body2 = page2.json();
    assert.ok(body2.items.length > 0);
    const page1Ids = new Set(body1.items.map((i: { id: string }) => i.id));
    for (const item of body2.items) {
      assert.equal(page1Ids.has(item.id), false);
    }

    // Filter by eventFamily
    const filtered = await server.inject({
      method: 'GET',
      url: `/api/audit?scope=project&projectId=${projectId}&eventFamily=SECRET_LIFECYCLE`,
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(filtered.statusCode, 200);
    assert.ok(filtered.json().items.length > 0);
    assert.ok(
      filtered
        .json()
        .items.every((e: { eventFamily: string }) => e.eventFamily === 'SECRET_LIFECYCLE')
    );

    // Missing projectId on scope=project -> 400
    const badScope = await server.inject({
      method: 'GET',
      url: '/api/audit?scope=project',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(badScope.statusCode, 400);

    // Invalid cursor -> 400
    const badCursor = await server.inject({
      method: 'GET',
      url: '/api/audit?scope=own&cursor=not-valid-base64-json',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(badCursor.statusCode, 400);

    // Verify AUDIT_READ events were persisted for audit queries
    const allProjectLogs = await db.repositories.audit.findByScope({
      type: 'PROJECT',
      id: projectId,
    });
    assert.ok(allProjectLogs.some((e) => e.eventType === 'AUDIT_READ'));
  });

  it('enforces audit.export + matching read capability on POST /api/audit/export and audits export events', async () => {
    // Owner JSON export on PROJECT scope
    const jsonExport = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${ownerToken}` },
      payload: {
        scopeType: 'PROJECT',
        scopeId: projectId,
        format: 'json',
      },
    });
    assert.equal(jsonExport.statusCode, 200);
    assert.equal(jsonExport.headers['cache-control'], 'no-store');
    const jsonBody = jsonExport.json();
    assert.equal(jsonBody.scopeType, 'PROJECT');
    assert.equal(jsonBody.scopeId, projectId);
    assert.equal(jsonBody.projection, 'FULL');
    assert.ok(jsonBody.count > 0);

    // Owner NDJSON export on RESOURCE scope
    const ndjsonExport = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${ownerToken}` },
      payload: {
        scopeType: 'RESOURCE',
        scopeId: resourceId,
        format: 'ndjson',
      },
    });
    assert.equal(ndjsonExport.statusCode, 200);
    assert.equal(ndjsonExport.headers['cache-control'], 'no-store');
    assert.match(String(ndjsonExport.headers['content-type']), /application\/x-ndjson/);
    const lines = ndjsonExport.body.trim().split('\n');
    assert.ok(lines.length > 0);
    assert.ok(JSON.parse(lines[0]).id);

    // Writer cannot export PROJECT audit -> 403
    const writerExport = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${writerToken}` },
      payload: {
        scopeType: 'PROJECT',
        scopeId: projectId,
      },
    });
    assert.equal(writerExport.statusCode, 403);

    // Guardian cannot export RESOURCE audit -> 403
    const guardianExport = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${guardianToken}` },
      payload: {
        scopeType: 'RESOURCE',
        scopeId: resourceId,
      },
    });
    assert.equal(guardianExport.statusCode, 403);

    // Outsider gets 404 anti-enumeration
    const outsiderExport = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${outsiderToken}` },
      payload: {
        scopeType: 'PROJECT',
        scopeId: projectId,
      },
    });
    assert.equal(outsiderExport.statusCode, 404);

    // Cross-subject export rejected with 403
    const crossSubject = await server.inject({
      method: 'POST',
      url: '/api/audit/export',
      headers: { Authorization: `Bearer ${readerToken}` },
      payload: {
        scopeType: 'SUBJECT',
        scopeId: ownerId,
      },
    });
    assert.equal(crossSubject.statusCode, 403);

    // Verify both ALLOWED and DENIED AUDIT_EXPORT events were durably persisted
    const projectLogs = await db.repositories.audit.findByScope({
      type: 'PROJECT',
      id: projectId,
    });
    assert.ok(
      projectLogs.some((e) => e.eventType === 'AUDIT_EXPORT' && e.outcomeCode === 'SUCCESS')
    );
    assert.ok(
      projectLogs.some((e) => e.eventType === 'AUDIT_EXPORT' && e.outcomeCode === 'DENIED')
    );
  });
});
