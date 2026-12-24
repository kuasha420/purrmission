import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  AccessDeniedError,
  ExpiredTokenError,
  InvalidGrantError,
  SlowDownError,
} from '../../domain/auth.js';
import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

const CredentialParamsSchema = z.object({ credentialId: z.string().uuid() }).strict();

export function registerAuthRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Device Auth Flow
  // ---------------------------------------------------------------------------

  // Device Auth Flow: Initiate
  server.post('/api/auth/device/code', async (request, reply) => {
    try {
      const result = await services.auth.initiateDeviceFlow(request.ip);
      return reply.header('Cache-Control', 'no-store').send({
        device_code: result.deviceCode,
        user_code: result.userCode,
        verification_uri: result.verificationUri,
        expires_in: result.expiresIn,
        interval: result.interval,
      });
    } catch (e: unknown) {
      if (e instanceof Error && e.message.includes('Rate limit exceeded')) {
        return reply
          .status(429)
          .header('Cache-Control', 'no-store')
          .send({ error: 'slow_down', error_description: 'Rate limit exceeded' });
      }
      throw e;
    }
  });

  // Device Auth Flow: Exchange Token
  server.post<{ Body: { device_code: string; grant_type: string } }>(
    '/api/auth/token',
    async (request, reply) => {
      const { device_code, grant_type } = request.body || {};

      if (grant_type !== 'urn:ietf:params:oauth:grant-type:device_code') {
        return reply.status(400).send({ error: 'unsupported_grant_type' });
      }

      if (!device_code) {
        return reply.status(400).send({ error: 'invalid_request' });
      }

      try {
        const result = await services.auth.exchangeCodeForToken(device_code);
        if (!result) {
          return reply.status(400).send({ error: 'authorization_pending' });
        }

        return reply.header('Cache-Control', 'no-store').send({
          access_token: result.token,
          token_type: 'Bearer',
          expires_in: result.apiToken.expiresAt
            ? Math.round((result.apiToken.expiresAt.getTime() - Date.now()) / 1000)
            : 0,
        });
      } catch (e: unknown) {
        if (e instanceof SlowDownError) {
          return reply.status(400).send({ error: 'slow_down' });
        }
        if (e instanceof ExpiredTokenError) {
          return reply.status(400).send({ error: 'expired_token' });
        }
        if (e instanceof AccessDeniedError) {
          return reply.status(403).send({ error: 'access_denied' });
        }
        if (e instanceof InvalidGrantError) {
          return reply.status(400).send({ error: 'invalid_grant' });
        }
        throw e;
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Auth & Credentials
  // ---------------------------------------------------------------------------

  server.get('/api/auth/credentials', { preHandler: [authenticate] }, async (req, rep) => {
    const principal = extractPrincipal(req, req.user.id);
    return rep
      .header('Cache-Control', 'no-store')
      .send(await services.auth.listOwnCredentials(principal));
  });

  server.post(
    '/api/auth/credentials/:credentialId/rotate',
    {
      preHandler: [authenticate],
      schema: { params: CredentialParamsSchema },
    },
    async (req, rep) => {
      const { credentialId } = req.params as z.infer<typeof CredentialParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      const rotated = await services.auth.rotateOwnCredential(principal, credentialId);
      return rep.header('Cache-Control', 'no-store').status(201).send(rotated);
    }
  );

  server.delete(
    '/api/auth/credentials/:credentialId',
    {
      preHandler: [authenticate],
      schema: { params: CredentialParamsSchema },
    },
    async (req, rep) => {
      const { credentialId } = req.params as z.infer<typeof CredentialParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      await services.auth.revokeOwnCredential(principal, credentialId);
      return rep.status(204).send();
    }
  );
}
