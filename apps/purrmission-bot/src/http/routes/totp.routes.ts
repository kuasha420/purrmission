import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const LinkTotpSchema = z
  .object({
    totpAccountId: z.string().uuid(),
    consentId: z.string().uuid(),
  })
  .strict();

const TOTPLinkConsentSchema = z
  .object({
    resourceId: z.string().uuid(),
    initiatingResourceOwnerId: z.string().min(1).max(128),
    delegationPolicy: z
      .object({
        allowDelegation: z.boolean().optional(),
        allowedOperations: z.array(z.literal('totp.code.read')).max(1).optional(),
        allowedAuthFamilies: z.array(z.string().min(1).max(128)).max(8).optional(),
        allowedAudiences: z.array(z.string().min(1).max(128)).max(8).optional(),
        maxGrantTtlSeconds: z.number().int().min(1).max(300).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

const TOTPDelegationConsentSchema = z
  .object({
    requesterId: z.string().min(1).max(128),
    operation: z.literal('totp.code.read'),
    authFamily: z.string().min(1).max(128),
    audience: z.string().min(1).max(128),
  })
  .strict();

const RevealTOTPSchema = z
  .object({
    grantId: z.string().uuid().optional(),
    consentId: z.string().uuid().optional(),
  })
  .strict()
  .nullish();

export function registerTotpRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Resource 2FA & TOTP Endpoints
  // ---------------------------------------------------------------------------

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof RevealTOTPSchema>;
  }>(
    '/api/resources/:id/2fa/code',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: RevealTOTPSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);
      const body = req.body;

      const code = await services.ports.revealTOTP(
        principal,
        id,
        body?.grantId,
        body?.consentId,
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').send({ code });
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof LinkTotpSchema>;
  }>(
    '/api/resources/:id/2fa/link',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: LinkTotpSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { totpAccountId, consentId } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.linkTOTPAccount(id, totpAccountId, principal, consentId);
      return rep.header('Cache-Control', 'no-store').status(200).send({ success: true });
    }
  );

  server.delete<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/2fa/link',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.unlinkTOTPAccount(id, principal);
      return rep.status(204).send();
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof TOTPLinkConsentSchema>;
  }>(
    '/api/totp/:id/link-consents',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: TOTPLinkConsentSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const consent = await services.resource.createTOTPLinkConsent(
        req.params.id,
        req.body.resourceId,
        principal,
        req.body.initiatingResourceOwnerId,
        req.body.delegationPolicy
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(consent);
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof TOTPDelegationConsentSchema>;
  }>(
    '/api/resources/:id/2fa/delegation-consents',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: TOTPDelegationConsentSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const consent = await services.resource.createTOTPDelegationConsent(
        { resourceId: req.params.id, ...req.body },
        principal
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(consent);
    }
  );

  server.post<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id/code',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const code = await services.resource.revealPersonalTOTPCode(req.params.id, principal);
      return rep.header('Cache-Control', 'no-store').send({ code });
    }
  );

  server.post<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id/recovery',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params; // TOTP Account ID
      const principal = extractPrincipal(req, req.user.id);
      const recoveryKey = await services.resource.revealTOTPRecoveryKey(id, principal);
      return rep.header('Cache-Control', 'no-store').send({ recoveryKey });
    }
  );
}
