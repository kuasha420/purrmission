import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { DomainError } from '../domain/errors.js';
import { logger } from '../logging/logger.js';

export function safeRoute(request: FastifyRequest): string {
  return request.routeOptions.url || request.url.split('?', 1)[0] || 'unmatched';
}

export function registerValidatorCompiler(server: FastifyInstance): void {
  // Configure Zod Validator
  server.setValidatorCompiler(({ schema }) => {
    return (data) => {
      const result = (schema as z.ZodTypeAny).safeParse(data);
      if (result.success === false) {
        return { error: result.error };
      }
      return { value: result.data };
    };
  });
}

export function registerErrorHandler(server: FastifyInstance): void {
  // Global Error Handler
  server.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({ error: 'validation_error', details: error.issues });
    }
    const err = error as Error & { name?: string; message?: string; code?: string };
    const errCode = error instanceof DomainError ? error.code : err.code;

    if (errCode === 'AMBIGUOUS_AUTHENTICATION') {
      return reply
        .header('Cache-Control', 'no-store')
        .status(401)
        .send({ error: 'AMBIGUOUS_AUTHENTICATION', message: err.message });
    }
    if (errCode === 'RECENT_AUTH_REQUIRED') {
      return reply
        .header('Cache-Control', 'no-store')
        .status(403)
        .send({ error: 'RECENT_AUTH_REQUIRED', message: err.message });
    }
    if (errCode === 'OAUTH_NOT_CONFIGURED') {
      return reply
        .header('Cache-Control', 'no-store')
        .status(503)
        .send({ error: 'OAUTH_NOT_CONFIGURED', message: err.message });
    }
    if (errCode === 'OAUTH_ERROR') {
      return reply
        .header('Cache-Control', 'no-store')
        .status(401)
        .send({ error: 'oauth_error', message: err.message });
    }
    if (errCode === 'OAUTH_IDENTITY_MISMATCH') {
      return reply
        .header('Cache-Control', 'no-store')
        .status(403)
        .send({ error: 'oauth_identity_mismatch', message: err.message });
    }
    if (errCode === 'CONFLICT') {
      return reply.status(409).send({ error: 'conflict', message: err.message });
    }
    if (errCode === 'NOT_FOUND') {
      return reply.status(404).send({ error: 'not_found', message: err.message });
    }
    if (err.name === 'AccessDeniedError' || errCode === 'UNAUTHORIZED') {
      return reply.status(401).send({ error: 'unauthorized', message: err.message });
    }
    if (err.name === 'MetadataAuthorizationError' || errCode === 'FORBIDDEN') {
      return reply.status(403).send({
        error: 'INSUFFICIENT_PERMISSIONS',
        message: err.message,
      });
    }
    if (
      err.name === 'SlowDownError' ||
      errCode === 'RATE_LIMIT_EXCEEDED' ||
      (err.message && err.message.includes('Rate limit exceeded'))
    ) {
      return reply.status(429).send({ error: 'slow_down', message: 'Rate limit exceeded' });
    }
    if (err.name === 'InvalidGrantError') {
      return reply.status(400).send({ error: 'invalid_grant', message: err.message });
    }
    if (err.name === 'ExpiredTokenError') {
      return reply.status(400).send({ error: 'expired_token' });
    }
    if (err.name === 'MetadataContractError' || errCode === 'VALIDATION_FAILED') {
      return reply.status(400).send({ error: 'validation_error', message: err.message });
    }

    // Default handler
    logger.error('Unhandled API error', {
      correlationId: request.correlationId,
      error: err instanceof Error ? { message: err.message, stack: err.stack } : err,
    });
    return reply.status(500).send({ error: 'internal_server_error' });
  });
}
