/**
 * Fastify HTTP server setup.
 *
 * Provides the authenticated HTTP API for external services, Pawthy CLI,
 * and the Purrmission web dashboard (including static SPA serving).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import formBody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import type { Client } from 'discord.js';
import Fastify, { type FastifyInstance } from 'fastify';

import type { Principal, WebSession } from '../domain/models.js';
import type { Services } from '../domain/services.js';
import {
  correlationStorage,
  isValidCorrelationId,
  resolveCorrelationId,
} from '../logging/correlationContext.js';
import { logger } from '../logging/logger.js';
import { createAuthenticateHook, createRequireResourceCapability } from './auth.js';
import { registerErrorHandler, registerValidatorCompiler, safeRoute } from './errors.js';
import { registerAuditRoutes } from './routes/audit.routes.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerCallbackRoutes } from './routes/callbacks.routes.js';
import { registerCredentialRoutes } from './routes/credentials.routes.js';
import { registerFieldRoutes } from './routes/fields.routes.js';
import { registerHealthRoutes } from './routes/health.routes.js';
import { registerProjectRoutes } from './routes/projects.routes.js';
import { registerRequestRoutes } from './routes/requests.routes.js';
import { registerResourceRoutes } from './routes/resources.routes.js';
import { registerStreamRoutes } from './routes/stream.routes.js';
import { registerTotpRoutes } from './routes/totp.routes.js';
import { registerWebAuthRoutes } from './routes/web-auth.routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WEB_DIST_DIR = path.resolve(__dirname, '../../../purrmission-web/dist');

const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";
export const SPA_CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://cdn.discordapp.com; connect-src 'self'; script-src 'self'; frame-ancestors 'none'";

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string };
    principal?: Principal;
    webSession?: WebSession;
    correlationId?: string;
  }
}

/**
 * Dependencies for the HTTP server.
 */
export interface HttpServerDeps {
  services: Services;
  discordClient: Client;
  /** Optional override for the built purrmission-web static distribution directory. */
  webDistDir?: string | null;
}

function isApiOrHealthPath(rawUrl: string): boolean {
  const pathname = rawUrl.split('?', 1)[0] || '/';
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/health' ||
    pathname.startsWith('/health/')
  );
}

function resolveExistingWebDistDir(override?: string | null): string | null {
  if (override === null) return null;
  const candidate =
    override ??
    (process.env.PURRMISSION_WEB_DIST_DIR?.trim()
      ? path.resolve(process.env.PURRMISSION_WEB_DIST_DIR.trim())
      : DEFAULT_WEB_DIST_DIR);
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Create and configure the Fastify server.
 */
export function createHttpServer(deps: HttpServerDeps): FastifyInstance {
  const { services, discordClient } = deps;

  const server = Fastify({
    logger: false, // We use our own logger
  });

  // Generate and attach correlation ID
  server.addHook('onRequest', (request, reply, done) => {
    let correlationId: string;
    try {
      correlationId = resolveCorrelationId(request.headers['x-correlation-id']);
    } catch {
      void reply.status(400).send({ error: 'Invalid x-correlation-id header' });
      done();
      return;
    }
    request.headers['x-correlation-id'] = correlationId;
    request.correlationId = correlationId;
    reply.header('x-correlation-id', correlationId);

    const causationId = request.headers['x-causation-id'];
    if (causationId !== undefined && !isValidCorrelationId(causationId)) {
      void reply.status(400).send({ error: 'Invalid x-causation-id header' });
      done();
      return;
    }

    correlationStorage.run({ correlationId, causationId, surface: 'HTTP' }, () => {
      done();
    });
  });

  // Log incoming requests inside correlation storage context
  server.addHook('preHandler', async (request) => {
    logger.info('HTTP Request received', {
      method: request.method,
      route: safeRoute(request),
      correlationId: request.correlationId,
    });
  });

  server.addHook('onError', async (request, _reply, error) => {
    logger.error('HTTP Request failed', {
      method: request.method,
      route: safeRoute(request),
      correlationId: request.correlationId,
      errorType: error.name,
    });
  });

  // Log response completion
  server.addHook('onResponse', async (request, reply) => {
    logger.info('HTTP Response sent', {
      method: request.method,
      route: safeRoute(request),
      correlationId: request.correlationId,
      statusCode: reply.statusCode,
      responseTimeMs: reply.elapsedTime,
    });
  });

  // Register cookie parser and formbody (application/x-www-form-urlencoded)
  server.register(cookie);
  server.register(formBody);

  // Baseline security headers & cache-variance controls (KB §7.5)
  server.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!reply.getHeader('content-security-policy')) {
      reply.header(
        'Content-Security-Policy',
        isApiOrHealthPath(request.url) ? API_CONTENT_SECURITY_POLICY : SPA_CONTENT_SECURITY_POLICY
      );
    }

    const existingVary = reply.getHeader('vary');
    const varyTokens = new Set<string>();
    if (typeof existingVary === 'string') {
      for (const token of existingVary.split(',')) {
        const trimmed = token.trim();
        if (trimmed) varyTokens.add(trimmed);
      }
    } else if (Array.isArray(existingVary)) {
      for (const item of existingVary) {
        for (const token of String(item).split(',')) {
          const trimmed = token.trim();
          if (trimmed) varyTokens.add(trimmed);
        }
      }
    }
    varyTokens.add('Cookie');
    varyTokens.add('Authorization');
    reply.header('Vary', Array.from(varyTokens).join(', '));

    if (process.env.NODE_ENV === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    return payload;
  });

  registerValidatorCompiler(server);
  registerErrorHandler(server);

  const authenticate = createAuthenticateHook(services);
  const requireResourceCapability = createRequireResourceCapability(services);

  registerHealthRoutes(server, discordClient);
  registerRequestRoutes(server, services, authenticate);
  registerStreamRoutes(server, services, authenticate);
  registerAuthRoutes(server, services, authenticate);
  registerWebAuthRoutes(server, services, authenticate);
  registerCredentialRoutes(server, services, authenticate);
  registerProjectRoutes(server, services, authenticate);
  registerResourceRoutes(server, services, authenticate);
  registerFieldRoutes(server, services, authenticate, requireResourceCapability);
  registerCallbackRoutes(server, services, authenticate);
  registerTotpRoutes(server, services, authenticate);
  registerAuditRoutes(server, services, authenticate);

  const webDistDir = resolveExistingWebDistDir(deps.webDistDir);
  if (webDistDir) {
    const hasIndexHtml = fs.existsSync(path.join(webDistDir, 'index.html'));
    server.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });

    server.setNotFoundHandler((request, reply) => {
      const method = request.method.toUpperCase();
      if (
        (method === 'GET' || method === 'HEAD') &&
        !isApiOrHealthPath(request.url) &&
        hasIndexHtml
      ) {
        reply.header('Cache-Control', 'no-cache');
        reply.header('Content-Security-Policy', SPA_CONTENT_SECURITY_POLICY);
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({
        error: 'not_found',
        message: 'Route not found',
      });
    });
  }

  return server;
}

/**
 * Start the HTTP server.
 */
export async function startHttpServer(
  port: number,
  deps: HttpServerDeps
): Promise<FastifyInstance> {
  const server = createHttpServer(deps);

  await server.listen({ port, host: '0.0.0.0' });
  logger.info('HTTP server listening on port ' + port);

  return server;
}
