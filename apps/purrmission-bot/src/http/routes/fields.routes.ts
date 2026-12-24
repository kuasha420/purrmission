import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ResourceNotFoundError } from '../../domain/errors.js';
import type { Services } from '../../domain/services.js';
import {
  extractPrincipal,
  type AuthenticateHook,
  type RequireResourceCapability,
} from '../auth.js';

const CreateResourceFieldSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/),
    value: z.string().max(10240),
  })
  .strict();

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const FieldParamsSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1),
  })
  .strict();

const RevealFieldSchema = z
  .object({
    name: z.string().trim().min(1),
    grantId: z.string().uuid().optional(),
  })
  .strict();

export function registerFieldRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook,
  requireResourceCapability: RequireResourceCapability
): void {
  // ---------------------------------------------------------------------------
  // Resource Field Endpoints
  // ---------------------------------------------------------------------------

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/fields',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      await requireResourceCapability(req, 'secret.metadata.read', id);
      const fields = await services.resource.listFieldsMetadata(id);
      return rep.header('Cache-Control', 'no-store').send(fields.map((f) => f.name));
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof CreateResourceFieldSchema>;
  }>(
    '/api/resources/:id/fields',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: CreateResourceFieldSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { name, value } = req.body;
      await requireResourceCapability(req, 'secret.write', id, name);

      const principal = extractPrincipal(req, req.principal?.subjectId ?? 'unknown');
      const field = await services.resource.createField(id, name, value, principal);
      return rep.header('Cache-Control', 'no-store').status(201).send(field);
    }
  );

  // Legacy GET reveal route disabled -> 405 Method Not Allowed
  server.get<{ Params: z.infer<typeof FieldParamsSchema> }>(
    '/api/resources/:id/fields/:name',
    {
      preHandler: [authenticate],
      schema: {
        params: FieldParamsSchema,
      },
    },
    async (_req, rep) => {
      return rep.status(405).header('allow', 'POST').header('Cache-Control', 'no-store').send({
        error: 'method_not_allowed',
        message:
          'Secret field reveal via GET is disabled. Use authenticated POST /api/resources/:id/fields/reveal.',
      });
    }
  );

  // Authenticated POST reveal route
  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof RevealFieldSchema>;
  }>(
    '/api/resources/:id/fields/reveal',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: RevealFieldSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { name, grantId } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      if (!grantId) {
        await requireResourceCapability(req, 'secret.value.read', id, name);
      }
      const field = await services.resource.revealField(id, name, principal, grantId);
      if (!field) {
        throw new ResourceNotFoundError("Field '" + name + "' not found");
      }

      return rep.header('Cache-Control', 'no-store').send({ name: field.name, value: field.value });
    }
  );

  server.delete<{ Params: z.infer<typeof FieldParamsSchema> }>(
    '/api/resources/:id/fields/:name',
    {
      preHandler: [authenticate],
      schema: {
        params: FieldParamsSchema,
      },
    },
    async (req, rep) => {
      const { id, name } = req.params;
      await requireResourceCapability(req, 'secret.delete', id, name);

      const principal = extractPrincipal(req, req.principal?.subjectId ?? 'unknown');
      await services.resource.deleteField(id, name, principal);
      return rep.status(204).send();
    }
  );
}
