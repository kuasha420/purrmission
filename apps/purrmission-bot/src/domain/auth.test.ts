import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryRepositories } from './repositories.mock.js';
import { createServices } from './services.js';
import { AccessDeniedError, ForbiddenError, InvalidGrantError, PAWTHY_SCOPES } from './auth.js';
import { createWebSessionPrincipal } from './principal.js';

describe('AuthService credential lifecycle', () => {
  test('creates an unpredictable, bounded device flow', async () => {
    const services = createServices({ repositories: createInMemoryRepositories() });
    const flow = await services.auth.initiateDeviceFlow();
    assert.match(flow.deviceCode, /^[A-Za-z0-9_-]{40,}$/);
    assert.match(flow.userCode, /^[A-F0-9]{4}(?:-[A-F0-9]{4}){3}$/);
    assert.equal(flow.expiresIn, 600);
  });

  test('atomically approves and exchanges a session exactly once', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    assert.equal(await services.auth.approveSession(flow.userCode, 'user-1'), true);
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);
    assert.match(exchange.token, /^paw_/);
    assert.equal(exchange.apiToken.subjectId, 'user-1');
    assert.deepEqual(exchange.apiToken.scopes, PAWTHY_SCOPES);
    assert.equal(exchange.apiToken.scopes.includes('project.delete'), false);
    assert.equal(exchange.apiToken.scopes.includes('request.decide'), false);
    assert.equal(exchange.apiToken.scopes.includes('totp.recovery.read'), false);
    assert.deepEqual(
      { type: exchange.apiToken.targetType, id: exchange.apiToken.targetId },
      { type: 'ACCOUNT', id: 'user-1' }
    );
    await assert.rejects(services.auth.exchangeCodeForToken(flow.deviceCode), InvalidGrantError);
    assert.equal((await repositories.credentials.findBySubject('user-1')).length, 1);
  });

  test('validates only matching audience and scope without storing plaintext', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    await services.auth.approveSession(flow.userCode, 'user-2');
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);
    const principal = await services.auth.validateToken(exchange.token, {
      audience: 'cli',
      requiredScopes: ['project.view'],
    });
    assert.equal(principal?.subjectId, 'user-2');
    assert.equal(principal?.credentialTarget?.type, 'ACCOUNT');
    assert.notEqual(exchange.apiToken.digest, exchange.token);
    assert.equal(await services.auth.validateToken(exchange.token, { audience: 'service' }), null);
    assert.equal(
      await services.auth.validateToken(exchange.token, { requiredScopes: ['project.delete'] }),
      null
    );
  });

  test('denied sessions never mint credentials', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    const session = await repositories.auth.findSessionByDeviceCode(flow.deviceCode);
    assert.ok(session);
    await repositories.auth.updateSessionStatus(session.id, 'DENIED');
    await assert.rejects(services.auth.exchangeCodeForToken(flow.deviceCode), AccessDeniedError);
    assert.equal((await repositories.credentials.findBySubject('user-unknown')).length, 0);
  });

  test('lists redacted metadata and atomically rotates and revokes own credentials', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    await services.auth.approveSession(flow.userCode, 'user-3');
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);
    const principal = await services.auth.validateToken(exchange.token);
    assert.ok(principal);

    const inventory = await services.auth.listOwnCredentials(principal);
    assert.equal(inventory.length, 1);
    assert.equal('digest' in inventory[0], false);
    assert.equal('digestKeyId' in inventory[0], false);
    assert.equal('prefix' in inventory[0], false);
    const rotated = await services.auth.rotateOwnCredential(principal, exchange.apiToken.id);
    assert.equal('digest' in rotated.credential, false);
    assert.equal('digestKeyId' in rotated.credential, false);
    assert.equal('prefix' in rotated.credential, false);
    assert.equal(await services.auth.validateToken(exchange.token), null);
    const rotatedPrincipal = await services.auth.validateToken(rotated.plaintext);
    assert.ok(rotatedPrincipal);

    await services.auth.revokeOwnCredential(rotatedPrincipal, rotated.credential.id);
    assert.equal(await services.auth.validateToken(rotated.plaintext), null);
  });

  test('denies own-credential operations when token lacks token.manage-own scope', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    await services.auth.approveSession(flow.userCode, 'user-4');
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);
    const principal = await services.auth.validateToken(exchange.token);
    assert.ok(principal);

    const unscopedPrincipal = {
      ...principal,
      scopes: ['project.view'],
    };
    const noScopesPrincipal = {
      ...principal,
      scopes: undefined,
    };

    for (const denied of [unscopedPrincipal, noScopesPrincipal]) {
      await assert.rejects(services.auth.listOwnCredentials(denied), ForbiddenError);
      await assert.rejects(
        services.auth.rotateOwnCredential(denied, exchange.apiToken.id),
        ForbiddenError
      );
      await assert.rejects(
        services.auth.revokeOwnCredential(denied, exchange.apiToken.id),
        ForbiddenError
      );
    }
  });

  test('allows authenticated WEB_SESSION principals to list, rotate, and revoke their own Pawthy CLI tokens', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const flow = await services.auth.initiateDeviceFlow();
    await services.auth.approveSession(flow.userCode, '100000000000000009');
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);

    const now = new Date();
    const webPrincipal = createWebSessionPrincipal({
      id: 'web-sess-1',
      discordUserId: '100000000000000009',
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt: new Date(now.getTime() + 3_600_000),
      absoluteExpiresAt: new Date(now.getTime() + 86_400_000),
      recentAuthAt: now,
    });

    const inventory = await services.auth.listOwnCredentials(webPrincipal);
    assert.equal(inventory.length, 1);
    assert.equal(inventory[0].id, exchange.apiToken.id);

    const rotated = await services.auth.rotateOwnCredential(webPrincipal, exchange.apiToken.id);
    assert.match(rotated.plaintext, /^paw_/);
    assert.equal(await services.auth.validateToken(exchange.token), null);

    await services.auth.revokeOwnCredential(webPrincipal, rotated.credential.id);
    assert.equal(await services.auth.validateToken(rotated.plaintext), null);
  });

  test('isCredentialActive verifies existence, non-revocation, and non-expiration read-only', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });

    // Non-existent credential -> false
    assert.equal(await services.auth.isCredentialActive('missing-cred-id'), false);

    // Active credential -> true
    const flow = await services.auth.initiateDeviceFlow();
    await services.auth.approveSession(flow.userCode, 'user-liveness');
    const exchange = await services.auth.exchangeCodeForToken(flow.deviceCode);
    assert.ok(exchange);
    assert.equal(await services.auth.isCredentialActive(exchange.apiToken.id), true);

    // Expired credential -> false
    assert.ok(exchange.apiToken.expiresAt);
    const pastExpiry = new Date(exchange.apiToken.expiresAt.getTime() + 1_000);
    assert.equal(await services.auth.isCredentialActive(exchange.apiToken.id, pastExpiry), false);

    // Revoked credential -> false
    await repositories.credentials.revoke(exchange.apiToken.id, 'revoked-for-test');
    assert.equal(await services.auth.isCredentialActive(exchange.apiToken.id), false);
  });
});
