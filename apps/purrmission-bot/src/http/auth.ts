import type { FastifyReply, FastifyRequest } from 'fastify';

import { AccessDeniedError } from '../domain/auth.js';
import { ForbiddenError, NotFoundError } from '../domain/errors.js';
import type { Capability, Principal } from '../domain/models.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import type { Services } from '../domain/services.js';

export function extractPrincipal(req: FastifyRequest, userId: string): Principal {
  if (req.principal) {
    return {
      ...req.principal,
      correlationId: req.correlationId ?? req.principal.correlationId,
    };
  }
  return createDiscordPrincipal(userId, req.correlationId);
}

export function createAuthenticateHook(services: Services) {
  return async function authenticate(req: FastifyRequest, _rep: FastifyReply) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AccessDeniedError('Missing Bearer token');
    }
    const token = authHeader.substring(7);
    const principal = await services.auth.validateToken(token, {
      clientIp: req.ip,
      audience: 'cli',
      allowedTypes: ['PAWTHY_TOKEN'],
    });
    if (!principal) {
      throw new AccessDeniedError('Invalid token');
    }
    // Attach user and principal to request
    req.user = { id: principal.subjectId };
    req.principal = principal;
  };
}

export type AuthenticateHook = ReturnType<typeof createAuthenticateHook>;

export function createRequireResourceCapability(services: Services) {
  return async (
    req: FastifyRequest,
    capability: Capability,
    resourceId: string,
    fieldName?: string
  ): Promise<Principal> => {
    const principal = extractPrincipal(req, req.user.id);
    const decision = await services.resource.evaluateCapability(principal, capability, {
      resourceId,
      ...(fieldName ? { fieldName } : {}),
    });
    if (!decision.allowed) {
      const viewDecision = await services.resource.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(decision.safeExplanation);
    }
    return principal;
  };
}

export type RequireResourceCapability = ReturnType<typeof createRequireResourceCapability>;

export const withoutDigest = <T extends { digest: string; digestKeyId?: string; prefix?: string }>(
  credential: T
): Omit<T, 'digest' | 'digestKeyId' | 'prefix'> => {
  const safe: Partial<T> = { ...credential };
  delete safe.digest;
  delete safe.digestKeyId;
  delete safe.prefix;
  return safe as Omit<T, 'digest' | 'digestKeyId' | 'prefix'>;
};
