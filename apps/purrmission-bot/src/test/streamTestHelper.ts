import cookie from '@fastify/cookie';
import fastify, { type FastifyInstance } from 'fastify';

import {
  DEV_OAUTH_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  type WebAuthConfig,
} from '../config/webAuth.js';
import { computeKeyedDigestRecord } from '../domain/crypto.js';
import type { ApprovalEventBroker, ApprovalEvent } from '../domain/events/approval-events.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import type { Repositories } from '../domain/repositories.js';
import { createInMemoryRepositories } from '../domain/repositories.mock.js';
import { createServices, type Services } from '../domain/services.js';
import { createAuthenticateHook } from '../http/auth.js';
import { registerErrorHandler, registerValidatorCompiler } from '../http/errors.js';
import { registerRequestRoutes } from '../http/routes/requests.routes.js';
import { registerStreamRoutes } from '../http/routes/stream.routes.js';
import { RateLimiter } from '../infra/rateLimit.js';

export const EXPECTED_EVENT_KEYS = [
  'action',
  'eventType',
  'requestId',
  'requesterId',
  'resourceId',
  'status',
  'updatedAt',
];

export interface ParsedSseStream {
  events: ApprovalEvent[];
  comments: string[];
}

/**
 * Helper that reads an SSE Response stream until either EOF or a predicate returns true.
 */
export async function collectSse(
  response: Response,
  options: {
    stopWhen?: (state: ParsedSseStream) => boolean;
    timeoutMs?: number;
    abortController?: AbortController;
  } = {}
): Promise<ParsedSseStream> {
  const result: ParsedSseStream = { events: [], comments: [] };
  const body = response.body;
  if (!body) {
    return result;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const timeoutMs = options.timeoutMs ?? 3_000;
  const timer = setTimeout(() => {
    options.abortController?.abort();
    void reader.cancel().catch(() => {});
  }, timeoutMs);

  const flushData = (): void => {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join('\n');
    dataLines = [];
    result.events.push(JSON.parse(payload) as ApprovalEvent);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          flushData();
        } else if (line.startsWith(':')) {
          result.comments.push(line.slice(1).trim());
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
        idx = buffer.indexOf('\n');
      }
      if (options.stopWhen && options.stopWhen(result)) {
        break;
      }
    }
    flushData();
  } catch {
    // Expected when aborted by caller or timeout
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return result;
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  intervalMs = 10
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function makeStreamTestWebAuthConfig(): WebAuthConfig {
  const sessionKey = Buffer.from('41'.repeat(32), 'hex');
  const oauthKey = Buffer.from('42'.repeat(32), 'hex');
  const csrfKey = Buffer.from('43'.repeat(32), 'hex');
  return {
    discordClientId: '123456789012345678',
    discordClientSecret: 'test-secret',
    discordOAuthRedirectUri: 'http://localhost:3000/api/auth/discord/callback',
    webOrigin: 'http://localhost:5173',
    secureCookies: false,
    sessionCookieName: DEV_SESSION_COOKIE_NAME,
    oauthCookieName: DEV_OAUTH_COOKIE_NAME,
    sessionIdleTtlSeconds: 1800,
    sessionAbsoluteTtlSeconds: 43200,
    oauthAttemptTtlSeconds: 600,
    webBearerMaxTtlSeconds: 300,
    recentAuthWindowSeconds: 300,
    sessionDigestKeys: {
      activeKeyId: 'ws-v1',
      activeKey: sessionKey,
      keys: new Map([['ws-v1', sessionKey]]),
    },
    oauthAttemptKeys: {
      activeKeyId: 'wo-v1',
      activeKey: oauthKey,
      keys: new Map([['wo-v1', oauthKey]]),
    },
    csrfHmacKeys: {
      activeKeyId: 'wc-v1',
      activeKey: csrfKey,
      keys: new Map([['wc-v1', csrfKey]]),
    },
  };
}

export const STREAM_TEST_ACTORS = {
  ownerId: 'user-owner-sse',
  guardianId: 'user-guardian-sse',
  requesterId: 'user-requester-sse',
  outsiderId: 'user-outsider-sse',
  noScopeUserId: 'user-noscope-sse',
  ownerToken: 'pawthy-owner-sse-token',
  guardianToken: 'pawthy-guardian-sse-token',
  requesterToken: 'pawthy-requester-sse-token',
  outsiderToken: 'pawthy-outsider-sse-token',
  noScopeToken: 'pawthy-noscope-sse-token',
} as const;

export interface StreamRouteTestHarness {
  server: FastifyInstance;
  baseUrl: string;
  repositories: Repositories;
  services: Services;
  streamLimiter: RateLimiter;
  resourceAId: string;
  resourceBId: string;
  seedToken: (
    token: string,
    userId: string,
    scopes: string[]
  ) => ReturnType<Repositories['credentials']['create']>;
  createTestServer: (opts?: {
    broker?: ApprovalEventBroker;
    keepAliveIntervalMs?: number;
    rateLimiter?: RateLimiter;
  }) => Promise<{ instance: FastifyInstance; url: string }>;
  cleanup: () => Promise<void>;
}

export async function createStreamRouteTestHarness(): Promise<StreamRouteTestHarness> {
  const repositories = createInMemoryRepositories();
  const streamLimiter = new RateLimiter(60_000, 100);
  const services = createServices({
    repositories,
    rateLimiter: streamLimiter,
    webAuthConfig: makeStreamTestWebAuthConfig(),
  });

  async function seedToken(token: string, userId: string, scopes: string[]) {
    const digest = computeKeyedDigestRecord(token, 'PAWTHY_TOKEN');
    return repositories.credentials.create({
      type: 'PAWTHY_TOKEN',
      subjectId: userId,
      name: `SSE token ${userId}`,
      digest: digest.digest,
      digestKeyId: digest.keyId,
      prefix: token.slice(0, 8),
      scopes,
      audience: 'cli',
      targetType: 'ACCOUNT',
      targetId: userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      revokedAt: null,
      revokedReason: null,
    });
  }

  async function createTestServer(opts?: {
    broker?: ApprovalEventBroker;
    keepAliveIntervalMs?: number;
    rateLimiter?: RateLimiter;
  }): Promise<{ instance: FastifyInstance; url: string }> {
    const instance = fastify({ logger: false, forceCloseConnections: true });
    await instance.register(cookie);
    registerValidatorCompiler(instance);
    registerErrorHandler(instance);
    const authenticate = createAuthenticateHook(services);
    registerRequestRoutes(instance, services, authenticate);
    registerStreamRoutes(instance, services, authenticate, {
      rateLimiter: streamLimiter,
      ...opts,
    });
    const address = await instance.listen({ port: 0, host: '127.0.0.1' });
    return { instance, url: address };
  }

  const {
    ownerId,
    guardianId,
    requesterId,
    outsiderId,
    noScopeUserId,
    ownerToken,
    guardianToken,
    requesterToken,
    outsiderToken,
    noScopeToken,
  } = STREAM_TEST_ACTORS;

  await seedToken(ownerToken, ownerId, [
    'resource.view',
    'request.create',
    'request.view-own',
    'request.queue.view',
    'request.decide',
    'request.cancel-own',
  ]);
  await seedToken(guardianToken, guardianId, [
    'resource.view',
    'request.queue.view',
    'request.decide',
  ]);
  await seedToken(requesterToken, requesterId, [
    'resource.view',
    'request.create',
    'request.view-own',
    'request.cancel-own',
  ]);
  await seedToken(outsiderToken, outsiderId, [
    'resource.view',
    'request.view-own',
    'request.queue.view',
  ]);
  await seedToken(noScopeToken, noScopeUserId, ['resource.view']);

  const ownerPrincipal = createDiscordPrincipal(ownerId);
  const resA = await services.resource.createResource('Resource A', ownerPrincipal);
  const resourceAId = resA.resource.id;
  await repositories.guardians.add({
    resourceId: resourceAId,
    discordUserId: guardianId,
    role: 'GUARDIAN',
  });
  await repositories.resourceFields.create({
    resourceId: resourceAId,
    name: 'API_KEY',
    value: 'super-secret-api-key-a',
  });

  const resB = await services.resource.createResource('Resource B', ownerPrincipal);
  const resourceBId = resB.resource.id;
  await repositories.resourceFields.create({
    resourceId: resourceBId,
    name: 'OTHER_SECRET',
    value: 'super-secret-b',
  });

  const started = await createTestServer({ keepAliveIntervalMs: 40 });

  return {
    server: started.instance,
    baseUrl: started.url,
    repositories,
    services,
    streamLimiter,
    resourceAId,
    resourceBId,
    seedToken,
    createTestServer,
    async cleanup() {
      streamLimiter.stop();
      await started.instance.close();
    },
  };
}
