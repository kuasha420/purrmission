/**
 * Fastify HTTP server setup.
 *
 * Provides the authenticated HTTP API for external services and Pawthy CLI.
 */
import formBody from '@fastify/formbody';
import type { Client } from 'discord.js';
import Fastify, { type FastifyInstance } from 'fastify';

import type { Principal } from '../domain/models.js';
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

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string };
    principal?: Principal;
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

  // Register formbody to support application/x-www-form-urlencoded (OAuth2 standard)
  server.register(formBody);

  registerValidatorCompiler(server);
  registerErrorHandler(server);

  const authenticate = createAuthenticateHook(services);
  const requireResourceCapability = createRequireResourceCapability(services);

  registerHealthRoutes(server, discordClient);
  registerRequestRoutes(server, services, authenticate);
  registerAuthRoutes(server, services, authenticate);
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
