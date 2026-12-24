import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createDiscordPrincipal } from '../domain/principal.js';
import {
  createDashboardTestEnv,
  createWebSessionAuth,
  DASHBOARD_TEST_USERS,
  mintPawthyToken,
  type DashboardTestEnv,
} from '../test/dashboardTestHelper.js';

describe('Dashboard Backend Wave 2A — Resources, Guardians & Personal TOTP (real SQLite)', () => {
  let envCtx: DashboardTestEnv;

  const { ownerId, writerId, readerId, guardianId, outsiderId } = DASHBOARD_TEST_USERS;

  beforeEach(async () => {
    envCtx = await createDashboardTestEnv('dashboard-backend-resources');
  });

  afterEach(async () => {
    await envCtx.cleanup();
  });

  describe('Resources, Guardians, and Credentials Recent-Auth', () => {
    it('supports resource CRUD, visibility-safe project context, FULL/SELF guardian scoping, and recent-auth on credentials', async () => {
      const { db, services, server } = envCtx;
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
      const { db, services, server } = envCtx;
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
