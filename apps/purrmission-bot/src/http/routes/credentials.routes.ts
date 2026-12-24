import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Services } from '../../domain/services.js';
import { extractPrincipal, withoutDigest, type AuthenticateHook } from '../auth.js';

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const ResourceCredentialParamsSchema = z
  .object({ id: z.string().uuid(), credentialId: z.string().uuid() })
  .strict();
const MintCredentialSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    expiresInSeconds: z.number().int().min(60).max(31_536_000).optional(),
  })
  .strict();
const ResourceServiceCapabilitySchema = z.enum([
  'resource.view',
  'secret.metadata.read',
  'secret.value.read',
  'secret.write',
  'secret.delete',
  'totp.metadata.read',
  'request.create',
  'request.view-own',
  'request.cancel-own',
]);
const MintServiceCredentialSchema = z
  .object({
    serviceName: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(128),
    scopes: z.array(ResourceServiceCapabilitySchema).min(1).max(10),
    expiresInSeconds: z.number().int().min(60).max(31_536_000).optional(),
  })
  .strict();

export function registerCredentialRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  server.get(
    '/api/resources/:id/credentials',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema },
    },
    async (req, rep) => {
      const { id } = req.params as z.infer<typeof ResourceParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      const credentials = await services.resource.listApiKeys(id, principal);
      return rep
        .header('Cache-Control', 'no-store')
        .send(credentials.map((credential) => withoutDigest(credential)));
    }
  );

  server.post(
    '/api/resources/:id/credentials',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: MintCredentialSchema },
    },
    async (req, rep) => {
      const { id } = req.params as z.infer<typeof ResourceParamsSchema>;
      const body = req.body as z.infer<typeof MintCredentialSchema>;
      const principal = extractPrincipal(req, req.user.id);
      const created = await services.resource.mintApiKey(
        id,
        principal,
        body.name,
        body.expiresInSeconds ? body.expiresInSeconds * 1000 : undefined
      );
      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({
          plaintext: created.plaintext,
          credential: withoutDigest(created.credential),
        });
    }
  );

  server.post(
    '/api/resources/:id/credentials/:credentialId/rotate',
    {
      preHandler: [authenticate],
      schema: { params: ResourceCredentialParamsSchema },
    },
    async (req, rep) => {
      const { id, credentialId } = req.params as z.infer<typeof ResourceCredentialParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      const rotated = await services.resource.rotateApiKey(id, credentialId, principal);
      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({
          plaintext: rotated.plaintext,
          credential: withoutDigest(rotated.credential),
        });
    }
  );

  server.post(
    '/api/resources/:id/service-credentials',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: MintServiceCredentialSchema },
    },
    async (req, rep) => {
      const { id } = req.params as z.infer<typeof ResourceParamsSchema>;
      const body = req.body as z.infer<typeof MintServiceCredentialSchema>;
      const principal = extractPrincipal(req, req.user.id);
      const created = await services.resource.mintServiceCredential(
        id,
        principal,
        body.serviceName,
        body.name,
        body.scopes,
        body.expiresInSeconds ? body.expiresInSeconds * 1000 : undefined
      );
      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({
          plaintext: created.plaintext,
          credential: withoutDigest(created.credential),
        });
    }
  );

  server.delete(
    '/api/resources/:id/credentials/:credentialId',
    {
      preHandler: [authenticate],
      schema: { params: ResourceCredentialParamsSchema },
    },
    async (req, rep) => {
      const { id, credentialId } = req.params as z.infer<typeof ResourceCredentialParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);
      await services.resource.revokeApiKey(id, credentialId, principal);
      return rep.status(204).send();
    }
  );
}
