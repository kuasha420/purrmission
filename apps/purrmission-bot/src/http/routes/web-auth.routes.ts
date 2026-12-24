import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { WebAuthConfig } from '../../config/webAuth.js';
import { AccessDeniedError } from '../../domain/auth.js';
import { AmbiguousAuthenticationError, ForbiddenError } from '../../domain/errors.js';
import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

const LoginQuerySchema = z
  .object({
    returnTo: z.string().max(512).optional(),
    purpose: z.enum(['login', 'recent-auth']).optional().default('login'),
  })
  .strict();

const CallbackQuerySchema = z.object({
  code: z.string().max(512).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(256).optional(),
  error_description: z.string().max(512).optional(),
});

const SessionParamsSchema = z
  .object({
    sessionId: z.string().uuid(),
  })
  .strict();

function hostOnlyCookieOptions(config: WebAuthConfig, maxAge?: number): CookieSerializeOptions {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

export function registerWebAuthRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Discord OAuth2 Authorization Code Flow (KB §7.2 - §7.5)
  // ---------------------------------------------------------------------------

  server.get(
    '/api/auth/discord/login',
    {
      schema: {
        querystring: LoginQuerySchema,
      },
    },
    async (req, rep) => {
      rep.header('Cache-Control', 'no-store');
      const config = services.webAuth.requireConfig();
      const { returnTo, purpose } = req.query as z.infer<typeof LoginQuerySchema>;

      let currentSession = null;
      if (purpose === 'recent-auth') {
        const hasAuthHeader =
          req.headers.authorization !== undefined && req.headers.authorization.trim() !== '';
        const sessionCookie = req.cookies?.[config.sessionCookieName];
        if (hasAuthHeader && sessionCookie) {
          throw new AmbiguousAuthenticationError();
        }
        if (!sessionCookie) {
          throw new AccessDeniedError('Recent authentication requires an active web session');
        }
        const authenticated = await services.webAuth.authenticateSessionCookie(
          sessionCookie,
          req.ip,
          req.correlationId
        );
        if (!authenticated) {
          throw new AccessDeniedError('Invalid or expired session');
        }
        currentSession = authenticated.session;
      }

      const started = await services.webAuth.startOAuthLogin({
        returnTo,
        purpose,
        currentSession,
        clientIp: req.ip,
      });

      rep.setCookie(
        config.oauthCookieName,
        started.attemptCookieSecret,
        hostOnlyCookieOptions(config, started.attemptCookieMaxAgeSeconds)
      );

      return rep.redirect(started.authorizeUrl, 302);
    }
  );

  server.get(
    '/api/auth/discord/callback',
    {
      schema: {
        querystring: CallbackQuerySchema,
      },
    },
    async (req, rep) => {
      rep.header('Cache-Control', 'no-store');
      const config = services.webAuth.requireConfig();
      const query = req.query as z.infer<typeof CallbackQuerySchema>;
      const attemptCookieSecret = req.cookies?.[config.oauthCookieName];
      const existingSessionCookie = req.cookies?.[config.sessionCookieName];

      // Always clear the single-use attempt cookie with identical host-only attributes (KB §7.4).
      rep.clearCookie(config.oauthCookieName, hostOnlyCookieOptions(config));

      const result = await services.webAuth.handleOAuthCallback({
        code: query.code,
        state: query.state,
        oauthError: query.error,
        attemptCookieSecret,
        existingSessionCookie,
        clientIp: req.ip,
        userAgent:
          typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      });

      const remainingSeconds = Math.max(
        1,
        Math.floor(
          (result.session.absoluteExpiresAt.getTime() - result.session.createdAt.getTime()) / 1000
        )
      );

      rep.setCookie(
        config.sessionCookieName,
        result.sessionSecret,
        hostOnlyCookieOptions(config, remainingSeconds)
      );

      return rep.redirect(result.redirectUrl, 302);
    }
  );

  // ---------------------------------------------------------------------------
  // Web Session Bootstrap, Logout, Short-Lived Bearer Mint & Session Inventory
  // ---------------------------------------------------------------------------

  server.get('/api/auth/session', { preHandler: [authenticate] }, async (req, rep) => {
    rep.header('Cache-Control', 'no-store');
    if (req.principal?.type !== 'WEB_SESSION' || !req.webSession) {
      throw new ForbiddenError('Session bootstrap requires an authenticated web session');
    }
    return rep.send(services.webAuth.getSessionInfo(req.webSession));
  });

  server.post('/api/auth/logout', { preHandler: [authenticate] }, async (req, rep) => {
    rep.header('Cache-Control', 'no-store');
    const config = services.webAuth.requireConfig();
    if (req.principal?.type !== 'WEB_SESSION' || !req.webSession) {
      throw new ForbiddenError('Logout requires an authenticated web session');
    }

    await services.webAuth.logout(req.principal, req.webSession.id);
    rep.clearCookie(config.sessionCookieName, hostOnlyCookieOptions(config));
    return rep.status(204).send();
  });

  server.post('/api/auth/discord/token', { preHandler: [authenticate] }, async (req, rep) => {
    rep.header('Cache-Control', 'no-store');
    if (req.principal?.type !== 'WEB_SESSION' || !req.webSession) {
      throw new ForbiddenError('Minting a web bearer token requires an authenticated web session');
    }

    const minted = await services.webAuth.mintWebBearer(req.principal, req.webSession);
    return rep.status(201).send({
      access_token: minted.token,
      token_type: minted.tokenType,
      audience: minted.audience,
      expires_in: minted.expiresIn,
      expires_at: minted.expiresAt.toISOString(),
    });
  });

  server.get('/api/auth/sessions', { preHandler: [authenticate] }, async (req, rep) => {
    rep.header('Cache-Control', 'no-store');
    const principal = extractPrincipal(req, req.user.id);
    const sessions = await services.webAuth.listOwnSessions(principal, req.webSession?.id);
    return rep.send(sessions);
  });

  server.delete(
    '/api/auth/sessions/:sessionId',
    {
      preHandler: [authenticate],
      schema: {
        params: SessionParamsSchema,
      },
    },
    async (req, rep) => {
      rep.header('Cache-Control', 'no-store');
      const { sessionId } = req.params as z.infer<typeof SessionParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      await services.webAuth.revokeOwnSession(principal, sessionId);

      // If revoking the caller's own active cookie session, clear the cookie as well.
      if (req.webSession?.id === sessionId) {
        const config = services.webAuth.getConfig();
        if (config) {
          rep.clearCookie(config.sessionCookieName, hostOnlyCookieOptions(config));
        }
      }

      return rep.status(204).send();
    }
  );
}
