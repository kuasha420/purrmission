import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  DEV_SESSION_COOKIE_NAME,
  PROD_SESSION_COOKIE_NAME,
  RECENT_AUTH_WINDOW_SECONDS,
} from '../config/webAuth.js';
import { AccessDeniedError } from '../domain/auth.js';
import {
  AmbiguousAuthenticationError,
  ForbiddenError,
  NotFoundError,
  RecentAuthRequiredError,
} from '../domain/errors.js';
import type { Capability, Principal } from '../domain/models.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import type { Services } from '../domain/services.js';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function extractPrincipal(req: FastifyRequest, userId: string): Principal {
  if (req.principal) {
    return {
      ...req.principal,
      correlationId: req.correlationId ?? req.principal.correlationId,
    };
  }
  return createDiscordPrincipal(userId, req.correlationId);
}

function getPresentedSessionCookie(req: FastifyRequest, services: Services): string | undefined {
  const cookies = req.cookies;
  if (!cookies) return undefined;
  const config = services.webAuth.getConfig();
  if (config) {
    const value = cookies[config.sessionCookieName];
    return value && value.length > 0 ? value : undefined;
  }
  // Even if web OAuth is disabled, detect standard session cookie names to fail closed on ambiguity.
  const prod = cookies[PROD_SESSION_COOKIE_NAME];
  if (prod && prod.length > 0) return prod;
  const dev = cookies[DEV_SESSION_COOKIE_NAME];
  if (dev && dev.length > 0) return dev;
  return undefined;
}

export function createAuthenticateHook(services: Services) {
  return async function authenticate(req: FastifyRequest, _rep: FastifyReply) {
    const rawAuthHeader = req.headers.authorization;
    const hasAuthHeader = rawAuthHeader !== undefined && rawAuthHeader.trim() !== '';
    const sessionCookie = getPresentedSessionCookie(req, services);
    const hasSessionCookie = sessionCookie !== undefined;

    // KB §7.2: Reject requests presenting both session cookie and Authorization header.
    if (hasSessionCookie && hasAuthHeader) {
      throw new AmbiguousAuthenticationError();
    }

    if (hasSessionCookie) {
      const config = services.webAuth.getConfig();
      if (!config) {
        throw new AccessDeniedError('Web session authentication is not enabled');
      }

      const authenticated = await services.webAuth.authenticateSessionCookie(
        sessionCookie,
        req.ip,
        req.correlationId
      );
      if (!authenticated) {
        throw new AccessDeniedError('Invalid or expired session');
      }

      // KB §7.5: Unsafe cookie-authenticated methods MUST validate exact Origin and CSRF token.
      if (!SAFE_HTTP_METHODS.has(req.method.toUpperCase())) {
        const originHeader = req.headers.origin;
        if (
          typeof originHeader !== 'string' ||
          originHeader === '' ||
          originHeader === 'null' ||
          originHeader !== config.webOrigin
        ) {
          throw new ForbiddenError('Invalid or missing Origin header');
        }

        const csrfHeader = req.headers['x-csrf-token'];
        if (
          typeof csrfHeader !== 'string' ||
          csrfHeader.length === 0 ||
          !services.webAuth.verifyCsrfToken(authenticated.session, csrfHeader)
        ) {
          throw new ForbiddenError('Invalid or missing CSRF token');
        }
      }

      req.user = { id: authenticated.principal.subjectId };
      req.principal = authenticated.principal;
      req.webSession = authenticated.session;
      return;
    }

    if (!rawAuthHeader || !rawAuthHeader.startsWith('Bearer ')) {
      throw new AccessDeniedError('Missing Bearer token');
    }

    const token = rawAuthHeader.substring(7);
    let principal: Principal | null = null;

    if (token.startsWith('pwb_')) {
      principal = await services.webAuth.validateWebBearer(token, req.ip, req.correlationId);
    } else {
      principal = await services.auth.validateToken(token, {
        clientIp: req.ip,
        audience: 'cli',
        allowedTypes: ['PAWTHY_TOKEN'],
      });
    }

    if (!principal) {
      throw new AccessDeniedError('Invalid token');
    }

    // Attach user and principal to request
    req.user = { id: principal.subjectId };
    req.principal = principal;
  };
}

export type AuthenticateHook = ReturnType<typeof createAuthenticateHook>;

export function isWebPrincipal(principal: Principal | undefined): boolean {
  return principal?.type === 'WEB_SESSION' || principal?.type === 'WEB_BEARER';
}

/**
 * Verifies that the authenticated principal completed an OAuth ceremony within the
 * configured recent-auth window (default: 5 minutes, KB §7.4).
 */
export function requireRecentAuth(
  req: FastifyRequest,
  windowMs: number = RECENT_AUTH_WINDOW_SECONDS * 1000,
  now: Date = new Date()
): void {
  const principal = req.principal;
  if (!principal || !principal.recentAuthAt) {
    throw new RecentAuthRequiredError();
  }
  const elapsedMs = now.getTime() - principal.recentAuthAt.getTime();
  if (elapsedMs < 0 || elapsedMs > windowMs) {
    throw new RecentAuthRequiredError();
  }
}

/**
 * Enforces the 5-minute recent-auth condition for web principals (`WEB_SESSION` and `WEB_BEARER`)
 * while preserving CLI (`PAWTHY_TOKEN`) compatibility.
 */
export function requireRecentAuthForWeb(
  req: FastifyRequest,
  windowMs: number = RECENT_AUTH_WINDOW_SECONDS * 1000,
  now: Date = new Date()
): void {
  if (isWebPrincipal(req.principal)) {
    requireRecentAuth(req, windowMs, now);
  }
}

/**
 * Creates a Fastify preHandler hook enforcing the 5-minute recent-auth condition.
 */
export function createRequireRecentAuth(
  windowMs: number = RECENT_AUTH_WINDOW_SECONDS * 1000,
  nowFn: () => Date = () => new Date()
) {
  return async function recentAuthHook(req: FastifyRequest, _rep: FastifyReply) {
    requireRecentAuth(req, windowMs, nowFn());
  };
}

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
