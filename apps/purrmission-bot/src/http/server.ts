/**
 * Fastify HTTP server setup.
 *
 * Provides the authenticated HTTP API for external services and Pawthy CLI.
 */
import cookie from '@fastify/cookie';
import formBody from '@fastify/formbody';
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
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerCallbackRoutes } from './routes/callbacks.routes.js';
import { registerCredentialRoutes } from './routes/credentials.routes.js';
import { registerFieldRoutes } from './routes/fields.routes.js';
import { registerHealthRoutes } from './routes/health.routes.js';
import { registerProjectRoutes } from './routes/projects.routes.js';
import { registerRequestRoutes } from './routes/requests.routes.js';
import { registerTotpRoutes } from './routes/totp.routes.js';
import { registerWebAuthRoutes } from './routes/web-auth.routes.js';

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
  server.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!reply.getHeader('content-security-policy')) {
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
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
  registerAuthRoutes(server, services, authenticate);
  registerWebAuthRoutes(server, services, authenticate);
  registerCredentialRoutes(server, services, authenticate);
  registerProjectRoutes(server, services, authenticate);
  registerFieldRoutes(server, services, authenticate, requireResourceCapability);
  registerCallbackRoutes(server, services, authenticate);
  registerTotpRoutes(server, services, authenticate);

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
