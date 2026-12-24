import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createDiscordPrincipal } from './principal.js';
import { createInMemoryRepositories } from './repositories.mock.js';
import { createServices } from './services.js';
import { resolveTargetVersions } from './target_versions.js';

async function fixture() {
  const repositories = createInMemoryRepositories();
  const services = createServices({ repositories });
  const project = await repositories.projects.createProject({
    name: 'Alpha',
    description: 'Visible metadata',
    ownerId: 'owner',
  });
  const resource = await repositories.resources.create({
    id: 'resource-alpha',
    name: 'Alpha Production',
    mode: 'ONE_OF_N',
  });
  const environment = await repositories.projects.createEnvironment({
    projectId: project.id,
    name: 'Production',
    slug: 'production',
    resourceId: resource.id,
  });
  await repositories.projects.addMember({
    projectId: project.id,
    userId: 'writer',
    role: 'WRITER',
    addedBy: 'owner',
  });
  await repositories.projects.addMember({
    projectId: project.id,
    userId: 'reader',
    role: 'READER',
    addedBy: 'owner',
  });
  await repositories.guardians.add({
    resourceId: resource.id,
    discordUserId: 'guardian',
    role: 'GUARDIAN',
  });
  const secret = await repositories.resourceFields.create({
    resourceId: resource.id,
    name: 'DATABASE_URL',
    value: 'protected-value',
  });
  const account = await repositories.totp.create({
    ownerDiscordUserId: 'custody-owner',
    accountName: 'Production OTP',
    issuer: 'Purrmission',
    secret: 'JBSWY3DPEHPK3PXP',
    backupKey: 'recovery-material',
  });
  await repositories.resources.update(resource.id, { totpAccountId: account.id });
  const versions = await resolveTargetVersions(
    repositories,
    resource.id,
    'secret.value.read',
    secret.name
  );
  assert.ok(versions);
  const request = await repositories.approvalRequests.create({
    id: 'request-alpha-secret',
    resourceId: resource.id,
    projectId: project.id,
    environmentId: environment.id,
    status: 'PENDING',
    context: null,
    requesterId: 'requester',
    requesterType: 'DISCORD_USER',
    authKind: 'DISCORD',
    authFamily: 'DISCORD',
    audience: 'purrmission-bot',
    action: 'secret.value.read',
    targetType: 'SECRET',
    targetId: secret.id,
    targetKey: secret.name,
    canonicalKeySet: [secret.name],
    canonicalKeyDigest: versions.canonicalKeyDigest,
    targetVersion: versions.targetVersion,
    policyVersion: versions.policyVersion,
    reason: null,
    constraints: null,
    idempotencyKey: null,
    payloadDigest: null,
    deliveryState: 'PENDING',
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { repositories, services, project, environment, resource, secret, account, request };
}

describe('repository-backed metadata persistence', () => {
  it('discovers only subject-bound projects and exact resources', async () => {
    const { services, project, environment, resource } = await fixture();

    for (const subject of ['owner', 'writer', 'reader']) {
      const projects = await services.metadata.listProjects(createDiscordPrincipal(subject));
      assert.deepEqual(
        projects.items.map(({ id }) => id),
        [project.id]
      );
    }
    assert.deepEqual(
      (await services.metadata.listProjects(createDiscordPrincipal('guardian'))).items,
      []
    );
    assert.deepEqual(
      (await services.metadata.listProjects(createDiscordPrincipal('stranger'))).items,
      []
    );
    assert.deepEqual(
      (await services.metadata.listEnvironments(createDiscordPrincipal('writer'))).items.map(
        ({ id }) => id
      ),
      [environment.id]
    );
    assert.deepEqual(
      (await services.metadata.listEnvironments(createDiscordPrincipal('guardian'))).items,
      []
    );
    assert.deepEqual(
      (await services.metadata.listResources(createDiscordPrincipal('guardian'))).items.map(
        ({ id }) => id
      ),
      [resource.id]
    );
    assert.deepEqual(
      (await services.metadata.listResources(createDiscordPrincipal('requester'))).items.map(
        ({ id }) => id
      ),
      [resource.id]
    );
    assert.deepEqual(
      (await services.metadata.listResources(createDiscordPrincipal('stranger'))).items,
      []
    );
  });

  it('never enumerates cross-project resources, secrets, or globally linked TOTP', async () => {
    const { repositories, services, resource, secret, account } = await fixture();
    const hiddenProject = await repositories.projects.createProject({
      name: 'Hidden',
      ownerId: 'other-owner',
    });
    const hiddenResource = await repositories.resources.create({
      id: 'resource-hidden',
      name: 'Hidden Production',
      mode: 'ONE_OF_N',
    });
    await repositories.projects.createEnvironment({
      projectId: hiddenProject.id,
      name: 'Hidden',
      slug: 'hidden',
      resourceId: hiddenResource.id,
    });
    const hiddenSecret = await repositories.resourceFields.create({
      resourceId: hiddenResource.id,
      name: 'HIDDEN_VALUE',
      value: 'must-not-enumerate',
    });
    const hiddenAccount = await repositories.totp.create({
      ownerDiscordUserId: 'other-custody-owner',
      accountName: 'Hidden OTP',
      secret: 'KRUGS4ZANFZSAYJA',
    });
    await repositories.resources.update(hiddenResource.id, { totpAccountId: hiddenAccount.id });

    const writer = createDiscordPrincipal('writer');
    assert.deepEqual(
      (await services.metadata.listResources(writer)).items.map(({ id }) => id),
      [resource.id]
    );
    assert.deepEqual(
      (await services.metadata.listSecrets(writer)).items.map(({ id }) => id),
      [secret.id]
    );
    assert.deepEqual(
      (await services.metadata.listTOTPAccounts(writer)).items.map((item) =>
        item.kind === 'TOTP_LINK_STATUS' ? item.resourceId : item.id
      ),
      [resource.id]
    );
    assert.equal(
      JSON.stringify(await services.metadata.listTOTPAccounts(writer)).includes(hiddenAccount.id),
      false
    );
    assert.equal(
      JSON.stringify(await services.metadata.listSecrets(writer)).includes(hiddenSecret.id),
      false
    );
    assert.equal(
      JSON.stringify(await services.metadata.listTOTPAccounts(writer)).includes(account.secret),
      false
    );
  });

  it('uses metadata-only secret/TOTP projections with role-minimized output', async () => {
    const { repositories, services, secret, account, resource, request } = await fixture();
    await repositories.resourceFields.create({
      resourceId: resource.id,
      name: 'UNREQUESTED_VALUE',
      value: 'must-not-enter-request-scope',
    });
    const secrets = await services.metadata.listSecrets(createDiscordPrincipal('reader'));
    assert.equal(
      secrets.items.some(({ id, version }) => id === secret.id && version === secret.version),
      true
    );
    assert.equal(JSON.stringify(secrets).includes('protected-value'), false);

    for (const subjectId of ['guardian', 'requester']) {
      const scoped = await services.metadata.listSecrets(createDiscordPrincipal(subjectId));
      assert.deepEqual(
        scoped.items.map(({ id }) => id),
        [secret.id]
      );
      const metadataDecision = scoped.items[0]?.capabilities.decisions.find(
        ({ capability }) => capability === 'secret.metadata.read'
      );
      assert.equal(metadataDecision?.allowed, true);
      assert.equal(metadataDecision?.approvalRequestId, request.id);
      assert.equal(JSON.stringify(scoped).includes('UNREQUESTED_VALUE'), false);
      assert.equal(JSON.stringify(scoped).includes('must-not-enter-request-scope'), false);
    }
    assert.deepEqual(
      (await services.metadata.listSecrets(createDiscordPrincipal('stranger'))).items,
      []
    );
    const linked = await services.metadata.listTOTPAccounts(createDiscordPrincipal('reader'));
    assert.equal(linked.items[0]?.kind, 'TOTP_LINK_STATUS');
    assert.equal(JSON.stringify(linked).includes('Production OTP'), false);
    assert.equal(JSON.stringify(linked).includes('recovery-material'), false);
    const guardianLinked = await services.metadata.listTOTPAccounts(
      createDiscordPrincipal('guardian')
    );
    assert.equal(guardianLinked.items[0]?.kind, 'TOTP_LINK_STATUS');
    assert.equal(JSON.stringify(guardianLinked).includes(account.id), false);

    const personal = await services.metadata.listTOTPAccounts(
      createDiscordPrincipal('custody-owner')
    );
    assert.equal(personal.items[0]?.kind, 'TOTP_ACCOUNT');
    assert.equal(personal.items[0]?.scope, 'PERSONAL');
    assert.equal('id' in (personal.items[0] ?? {}) ? personal.items[0].id : null, account.id);
    assert.equal(JSON.stringify(personal).includes('JBSWY3DPEHPK3PXP'), false);
  });

  it('never calls value-bearing repository methods while producing metadata', async () => {
    const { repositories, services } = await fixture();
    const valueRead = async () => {
      throw new Error('value-bearing repository method reached');
    };
    repositories.resources.findById = valueRead;
    repositories.resourceFields.findByResourceId = valueRead;
    repositories.totp.findById = valueRead;
    repositories.approvalRequests.findById = valueRead;
    repositories.approvalRequests.findByRequesterId = valueRead;
    repositories.approvalGrants.findByRequestId = valueRead;

    assert.equal(
      (await services.metadata.listSecrets(createDiscordPrincipal('reader'))).items.length,
      1
    );
    assert.equal(
      (await services.metadata.listTOTPAccounts(createDiscordPrincipal('reader'))).items.length,
      1
    );
    assert.equal(
      (await services.metadata.listTOTPAccounts(createDiscordPrincipal('custody-owner'))).items
        .length,
      1
    );
    assert.equal(
      (await services.metadata.listRequests(createDiscordPrincipal('requester'))).items.length,
      1
    );
  });

  it('limits request detail to the requester and eligible decision queue', async () => {
    const { services, request } = await fixture();
    const own = await services.metadata.listRequests(createDiscordPrincipal('requester'));
    assert.deepEqual(
      own.items.map(({ id }) => id),
      [request.id]
    );
    const queue = await services.metadata.listRequests(createDiscordPrincipal('guardian'));
    assert.deepEqual(
      queue.items.map(({ id }) => id),
      [request.id]
    );
    assert.deepEqual(
      (await services.metadata.listRequests(createDiscordPrincipal('reader'))).items,
      []
    );
    assert.deepEqual(
      (await services.metadata.listRequests(createDiscordPrincipal('stranger'))).items,
      []
    );
  });

  it('retains immutable request metadata after the current target changes', async () => {
    const { repositories, services, secret, account, request, resource } = await fixture();
    await repositories.resourceFields.update(secret.id, 'rotated-value');
    assert.deepEqual(
      (await services.metadata.listSecrets(createDiscordPrincipal('requester'))).items,
      []
    );
    assert.deepEqual(
      (await services.metadata.listSecrets(createDiscordPrincipal('guardian'))).items,
      []
    );
    const secretHistory = await services.metadata.listRequests(createDiscordPrincipal('requester'));
    assert.equal(secretHistory.items[0]?.id, request.id);
    assert.equal(secretHistory.items[0]?.target.targetVersion, request.targetVersion);

    const created = await services.approval.createApprovalRequest({
      resourceId: resource.id,
      principal: createDiscordPrincipal('totp-requester'),
      requesterId: 'totp-requester',
      requesterType: 'DISCORD_USER',
      authKind: 'DISCORD',
      action: 'totp.code.read',
    });
    assert.ok(created.request);
    assert.equal(created.request.targetKey, account.id);
    await repositories.resources.update(resource.id, { totpAccountId: null });
    const totpHistory = await services.metadata.listRequests(
      createDiscordPrincipal('totp-requester')
    );
    assert.equal(totpHistory.items[0]?.id, created.request.id);
    assert.equal(totpHistory.items[0]?.target.kind, 'TOTP_ACCOUNT');
    if (totpHistory.items[0]?.target.kind === 'TOTP_ACCOUNT') {
      assert.equal(totpHistory.items[0].target.totpAccountId, account.id);
    }
  });

  it('advances exact secret, link, resource, and project policy versions', async () => {
    const { repositories, project, resource, secret, account } = await fixture();
    const originalProject = await repositories.projects.findById(project.id);
    const originalResource = await repositories.resources.findById(resource.id);
    assert.ok(originalProject && originalResource);
    const originalProjectVersion = originalProject.policyVersion;
    const originalResourceVersion = originalResource.version;

    const updatedSecret = await repositories.resourceFields.update(secret.id, 'new-value');
    assert.notEqual(updatedSecret.version, secret.version);
    const afterSecret = await repositories.resources.findById(resource.id);
    assert.notEqual(afterSecret?.version, originalResourceVersion);

    const priorLinkVersion = afterSecret?.totpLinkVersion;
    await repositories.resources.update(resource.id, { totpAccountId: null });
    const afterUnlink = await repositories.resources.findById(resource.id);
    assert.notEqual(afterUnlink?.totpLinkVersion, priorLinkVersion);
    await repositories.resources.update(resource.id, { totpAccountId: account.id });
    const afterRelink = await repositories.resources.findById(resource.id);
    assert.notEqual(afterRelink?.totpLinkVersion, afterUnlink?.totpLinkVersion);

    await repositories.projects.addMember({
      projectId: project.id,
      userId: 'another-reader',
      role: 'READER',
      addedBy: 'owner',
    });
    assert.notEqual(
      (await repositories.projects.findById(project.id))?.policyVersion,
      originalProjectVersion
    );
  });

  it('projects multi-key SECRET_BUNDLE requests and preserves pagination across unprojectable rows', async () => {
    const { repositories, services, resource } = await fixture();
    await repositories.resourceFields.create({
      resourceId: resource.id,
      name: 'API_KEY',
      value: 'ciphertext-api-key',
    });
    await repositories.resourceFields.create({
      resourceId: resource.id,
      name: 'DB_PASS',
      value: 'ciphertext-db-pass',
    });

    // Insert an unprojectable legacy-action row ahead of the bundle request
    const baseTime = new Date('2026-08-01T12:00:00.000Z');
    await repositories.approvalRequests.create({
      id: 'unprojectable-legacy-req',
      resourceId: resource.id,
      status: 'PENDING',
      context: null,
      requesterId: 'bundle-requester',
      requesterType: 'DISCORD_USER',
      authKind: 'DISCORD',
      authFamily: 'DISCORD',
      audience: 'purrmission-bot',
      action: 'legacy.unknown.action',
      targetType: 'RESOURCE',
      targetKey: null,
      targetVersion: 'v1',
      policyVersion: 'v1',
      constraints: null,
      deliveryState: 'PENDING',
      createdAt: new Date(baseTime.getTime()),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const bundleReq = await services.approval.createApprovalRequest({
      resourceId: resource.id,
      principal: createDiscordPrincipal('bundle-requester'),
      action: 'secret.value.read',
      canonicalKeys: ['DB_PASS', 'API_KEY'],
      authFamily: 'PAWTHY_CLI',
      audience: 'cli',
    });
    assert.ok(bundleReq.success && bundleReq.request);
    assert.equal(bundleReq.request.targetType, 'SECRET_BUNDLE');
    assert.equal(bundleReq.request.targetKey, null);
    const storedBundle = await repositories.approvalRequests.findById(bundleReq.request.id);
    assert.ok(storedBundle);
    storedBundle.createdAt = new Date(baseTime.getTime() + 1_000);

    const secondReq = await services.approval.createApprovalRequest({
      resourceId: resource.id,
      principal: createDiscordPrincipal('bundle-requester'),
      action: 'secret.value.read',
      targetKey: 'API_KEY',
      authFamily: 'PAWTHY_CLI',
      audience: 'cli',
    });
    assert.ok(secondReq.success && secondReq.request);
    const storedSecond = await repositories.approvalRequests.findById(secondReq.request.id);
    assert.ok(storedSecond);
    storedSecond.createdAt = new Date(baseTime.getTime() + 2_000);

    // Paginate limit=1: must return bundleReq (page 1) and secondReq (page 2), never truncating on unprojectable row
    const page1 = await services.metadata.listRequests(createDiscordPrincipal('bundle-requester'), {
      limit: 1,
    });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0]?.id, bundleReq.request.id);
    assert.equal(page1.items[0]?.target.kind, 'SECRET_BUNDLE');
    if (page1.items[0]?.target.kind === 'SECRET_BUNDLE') {
      assert.deepEqual(page1.items[0].target.canonicalKeySet, ['API_KEY', 'DB_PASS']);
      assert.equal(page1.items[0].target.canonicalKeyDigest, bundleReq.request.canonicalKeyDigest);
    }
    assert.ok(page1.nextCursor);

    const page2 = await services.metadata.listRequests(createDiscordPrincipal('bundle-requester'), {
      limit: 1,
      cursor: page1.nextCursor,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0]?.id, secondReq.request.id);
    assert.equal(page2.items[0]?.target.kind, 'SECRET');
    assert.equal(page2.nextCursor, null);

    // Guardian queue also sees the SECRET_BUNDLE request
    const queue = await services.metadata.listRequests(createDiscordPrincipal('guardian'), {
      scope: 'queue',
    });
    const queueBundle = queue.items.find((item) => item.id === bundleReq.request?.id);
    assert.ok(queueBundle);
    assert.equal(queueBundle.target.kind, 'SECRET_BUNDLE');
  });

  it('discovers projects only for owner or members and never strangers', async () => {
    const { services } = await fixture();
    const owner = createDiscordPrincipal('owner-john');
    const createdProject = await services.project.createProject(
      { name: 'Alpha Discovery Project', description: 'First system', ownerId: 'owner-john' },
      owner
    );

    await services.project.addMember(createdProject.id, 'writer-alice', 'WRITER', owner);
    await services.project.addMember(createdProject.id, 'reader-bob', 'READER', owner);

    for (const userId of ['owner-john', 'writer-alice', 'reader-bob']) {
      const visible = await services.project.listProjects(userId);
      assert.deepEqual(
        visible.map((p) => p.id),
        [createdProject.id]
      );
    }

    assert.deepEqual(await services.project.listProjects('stranger-evil'), []);
  });

  it('rotates project policyVersion when memberships change', async () => {
    const { services } = await fixture();
    const owner = createDiscordPrincipal('owner-jane');
    const createdProject = await services.project.createProject(
      { name: 'Beta Policy Project', ownerId: 'owner-jane' },
      owner
    );
    const initialPolicyVersion = createdProject.policyVersion;
    assert.ok(initialPolicyVersion);

    await services.project.addMember(createdProject.id, 'user-bob', 'READER', owner);
    const afterAdd = await services.project.getProject(createdProject.id);
    assert.ok(afterAdd);
    assert.notEqual(afterAdd.policyVersion, initialPolicyVersion);

    const v2 = afterAdd.policyVersion;
    await services.project.removeMember(createdProject.id, 'user-bob', owner);
    const afterRemove = await services.project.getProject(createdProject.id);
    assert.ok(afterRemove);
    assert.notEqual(afterRemove.policyVersion, v2);
  });
});
