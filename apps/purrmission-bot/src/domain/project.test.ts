import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, type Services } from './services.js';
import { createDiscordPrincipal } from './principal.js';
import { ForbiddenError, NotFoundError } from './ports.js';
import { DuplicateError, ResourceNotFoundError } from './errors.js';
import { createSqliteTestDb, type SqliteTestDb } from '../test/sqliteTestDb.js';

describe('ProjectService (real SQLite)', () => {
  let db: SqliteTestDb;
  let services: Services;

  beforeEach(() => {
    db = createSqliteTestDb('project-service');
    services = createServices({ repositories: db.repositories });
  });

  afterEach(async () => {
    await db.cleanup();
  });

  it('creates a project, lists projects for owner/members, and hides it from strangers', async () => {
    const owner = createDiscordPrincipal('owner-1');
    const created = await services.project.createProject(
      { name: 'My Project', ownerId: 'owner-1', description: 'Core' },
      owner
    );
    assert.ok(created.id);
    assert.equal(created.name, 'My Project');
    assert.equal((await services.project.getProject(created.id))?.id, created.id);

    await services.project.addMember(created.id, 'reader-1', 'READER', owner);
    await services.project.addMember(created.id, 'writer-1', 'WRITER', owner);

    for (const userId of ['owner-1', 'reader-1', 'writer-1']) {
      const visible = await services.project.listProjects(userId);
      assert.deepEqual(
        visible.map((p) => p.id),
        [created.id]
      );
    }
    assert.deepEqual(await services.project.listProjects('stranger-1'), []);
  });

  it('creates an environment with a linked resource and rejects duplicate slugs', async () => {
    const owner = createDiscordPrincipal('owner-1');
    const project = await services.project.createProject(
      { name: 'Acme', ownerId: 'owner-1' },
      owner
    );

    const env = await services.project.createEnvironment(
      { name: 'Production', slug: 'prod', projectId: project.id },
      owner
    );
    assert.ok(env.resourceId);
    assert.ok(env.resourceApiKey);

    const resource = await services.resource.getResource(env.resourceId);
    assert.equal(resource?.name, 'Acme:Production');
    assert.equal(await services.resource.isGuardian(env.resourceId, 'owner-1'), true);

    await assert.rejects(
      () =>
        services.project.createEnvironment(
          { name: 'Prod Duplicate', slug: 'prod', projectId: project.id },
          owner
        ),
      DuplicateError
    );
  });

  it('enforces owner-only checks in ProjectService and RBAC in DomainPorts', async () => {
    const owner = createDiscordPrincipal('owner-1');
    const reader = createDiscordPrincipal('reader-1');
    const writer = createDiscordPrincipal('writer-1');
    const stranger = createDiscordPrincipal('stranger-1');

    const project = await services.project.createProject(
      { name: 'RBAC Proj', ownerId: 'owner-1' },
      owner
    );
    await services.project.addMember(project.id, 'reader-1', 'READER', owner);
    await services.project.addMember(project.id, 'writer-1', 'WRITER', owner);

    // Non-owners cannot create environments directly on ProjectService or via DomainPorts.
    // Members with project.view get ForbiddenError; strangers get opaque NotFoundError (anti-enumeration).
    for (const { actor, expectedPortError } of [
      { actor: reader, expectedPortError: ForbiddenError },
      { actor: writer, expectedPortError: ForbiddenError },
      { actor: stranger, expectedPortError: NotFoundError },
    ]) {
      await assert.rejects(
        () =>
          services.project.createEnvironment(
            { name: 'Staging', slug: 'staging', projectId: project.id },
            actor
          ),
        /Only the project owner can create environments/
      );
      await assert.rejects(
        () =>
          services.ports.createEnvironment(actor, {
            projectId: project.id,
            name: 'Staging',
            slug: 'staging',
          }),
        expectedPortError
      );
      await assert.rejects(
        () =>
          services.ports.addProjectMember(actor, {
            projectId: project.id,
            memberUserId: 'new-user',
            role: 'READER',
          }),
        expectedPortError
      );
      await assert.rejects(
        () => services.ports.removeProjectMember(actor, project.id, 'reader-1'),
        expectedPortError
      );
    }

    // Missing project throws ResourceNotFoundError in ProjectService and NotFoundError in DomainPorts
    await assert.rejects(
      () =>
        services.project.createEnvironment(
          { name: 'Ghost', slug: 'ghost', projectId: 'missing-proj' },
          owner
        ),
      ResourceNotFoundError
    );
    await assert.rejects(
      () =>
        services.ports.createEnvironment(owner, {
          projectId: 'missing-proj',
          name: 'Ghost',
          slug: 'ghost',
        }),
      NotFoundError
    );
  });
});
