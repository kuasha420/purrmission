import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const RegisterCallbackSchema = z
  .object({
    url: z.string().url().max(1024),
    secret: z.string().min(16).max(256).optional(),
  })
  .strict();

const VerifyCallbackSchema = z
  .object({
    verificationToken: z.string().uuid(),
  })
  .strict();

const CallbackParamsSchema = z
  .object({
    id: z.string().uuid(),
    callbackId: z.string().uuid(),
  })
  .strict();

export function registerCallbackRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Webhooks & Callback Destinations (#123)
  // ---------------------------------------------------------------------------

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof RegisterCallbackSchema>;
  }>(
    '/api/resources/:id/callbacks',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: RegisterCallbackSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { url, secret } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const destination = await services.ports.registerCallback(
        principal,
        id,
        url,
        secret,
        req.correlationId
      );

      return rep.header('Cache-Control', 'no-store').status(201).send(destination);
    }
  );

  server.post<{
    Params: z.infer<typeof CallbackParamsSchema>;
    Body: z.infer<typeof VerifyCallbackSchema>;
  }>(
    '/api/resources/:id/callbacks/:callbackId/verify',
    {
      preHandler: [authenticate],
      schema: {
        params: CallbackParamsSchema,
        body: VerifyCallbackSchema,
      },
    },
    async (req, rep) => {
      const { id, callbackId } = req.params;
      const { verificationToken } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const destination = await services.ports.verifyCallback(
        principal,
        id,
        callbackId,
        verificationToken,
        req.correlationId
      );

      return rep.header('Cache-Control', 'no-store').status(200).send(destination);
    }
  );

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/callbacks',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      const list = await services.ports.listCallbacks(principal, id, req.correlationId);
      return rep.header('Cache-Control', 'no-store').send(list);
    }
  );

  server.delete<{ Params: z.infer<typeof CallbackParamsSchema> }>(
    '/api/resources/:id/callbacks/:callbackId',
    {
      preHandler: [authenticate],
      schema: {
        params: CallbackParamsSchema,
      },
    },
    async (req, rep) => {
      const { id, callbackId } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      await services.ports.deleteCallback(principal, id, callbackId, req.correlationId);
      return rep.status(204).send();
    }
  );
}
