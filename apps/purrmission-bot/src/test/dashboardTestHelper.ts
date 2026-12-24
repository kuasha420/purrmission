import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

import { loadWebAuthConfig } from '../config/webAuth.js';
import { computeKeyedDigestRecord } from '../domain/crypto.js';
import { createServices, type Services } from '../domain/services.js';
import { createHttpServer } from '../http/server.js';
import { createSqliteTestDb, type SqliteTestDb } from './sqliteTestDb.js';

export const DASHBOARD_WEB_ORIGIN = 'https://dashboard.purrmission.test';

export const DASHBOARD_TEST_USERS = {
  ownerId: '100000000000000001',
  writerId: '100000000000000002',
  readerId: '100000000000000003',
  guardianId: '100000000000000004',
  outsiderId: '100000000000000005',
  newOwnerId: '100000000000000006',
} as const;

export const mockDashboardDiscordClient = {
  isReady: () => true,
  user: { tag: 'TestBot#0000' },
  channels: { fetch: async () => null },
  users: { fetch: async () => null },
  login: async () => {},
  destroy: () => {},
  on: () => {},
  once: () => {},
} as unknown as Client;

export function createTestWebAuthConfig() {
  return loadWebAuthConfig({
    NODE_ENV: 'test',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'test-discord-client-secret-value',
    DISCORD_OAUTH_REDIRECT_URI: `${DASHBOARD_WEB_ORIGIN}/api/auth/discord/callback`,
    PURRMISSION_WEB_ORIGIN: DASHBOARD_WEB_ORIGIN,
    WEB_SESSION_DIGEST_KEY: 'aa'.repeat(32),
    WEB_OAUTH_ATTEMPT_KEY: 'bb'.repeat(32),
    WEB_CSRF_HMAC_KEY: 'cc'.repeat(32),
  });
}

export async function mintPawthyToken(
  db: SqliteTestDb,
  userId: string,
  token: string
): Promise<string> {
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

export async function createWebSessionAuth(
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
      origin: DASHBOARD_WEB_ORIGIN,
      'x-csrf-token': info.csrfToken,
    },
  };
}

export interface DashboardTestEnv {
  db: SqliteTestDb;
  services: Services;
  server: FastifyInstance;
  tempDistDir: string;
  cleanup: () => Promise<void>;
}

export async function createDashboardTestEnv(
  dbPrefix = 'dashboard-backend'
): Promise<DashboardTestEnv> {
  const db = createSqliteTestDb(dbPrefix);
  const services = createServices({
    repositories: db.repositories,
    webAuthConfig: createTestWebAuthConfig(),
  });

  const tempDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purrmission-web-dist-'));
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

  const server = createHttpServer({
    services,
    discordClient: mockDashboardDiscordClient,
    webDistDir: tempDistDir,
  });
  await server.ready();

  return {
    db,
    services,
    server,
    tempDistDir,
    async cleanup() {
      await server.close();
      await db.cleanup();
      fs.rmSync(tempDistDir, { recursive: true, force: true });
    },
  };
}
