import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ForbiddenError, NotFoundError } from '../../domain/errors.js';
import type { Services } from '../../domain/services.js';
import {
  extractPrincipal,
  requireRecentAuthForWeb,
  withoutDigest,
  type AuthenticateHook,
} from '../auth.js';

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const GuardianParamsSchema = z
  .object({
    id: z.string().uuid(),
    discordUserId: z.string().trim().min(1).max(128),
  })
  .strict();

const ListResourcesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(2048).optional(),
    filter: z.string().max(128).optional(),
  })
  .strict();

const CreateResourceSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
  })
  .strict();

const UpdateResourceSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    mode: z.enum(['ONE_OF_N']).optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.mode !== undefined, {
    message: 'At least one of name or mode must be provided.',
  });

const AddGuardianSchema = z
  .object({
    discordUserId: z.string().trim().min(1).max(128),
  })
  .strict();

export function registerResourceRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Resources Metadata & CRUD
  // ---------------------------------------------------------------------------

  server.get<{ Querystring: z.infer<typeof ListResourcesQuerySchema> }>(
    '/api/resources',
    {
      preHandler: [authenticate],
      schema: {
        querystring: ListResourcesQuerySchema,
      },
    },
    async (req, rep) => {
      const { limit, cursor, filter } = req.query;
      const principal = extractPrincipal(req, req.user.id);

      const page = await services.metadata.listResources(principal, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(filter !== undefined ? { filter } : {}),
      });

      return rep.header('Cache-Control', 'private, no-store').send({
        items: page.items,
        nextCursor: page.nextCursor,
      });
    }
  );

  server.post<{ Body: z.infer<typeof CreateResourceSchema> }>(
    '/api/resources',
    {
      preHandler: [authenticate],
      schema: {
        body: CreateResourceSchema,
      },
    },
    async (req, rep) => {
      const { name } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const decision = await services.resource.evaluateCapability(principal, 'resource.create', {});
      if (!decision.allowed) {
        throw new ForbiddenError(decision.safeExplanation);
      }

      const created = await services.resource.createResource(name, principal);
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'RESOURCE',
        { resourceId: created.resource.id, targetVersion: created.resource.version }
      );

      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({
          resource: {
            kind: 'RESOURCE',
            id: created.resource.id,
            name: created.resource.name,
            mode: created.resource.mode,
            version: created.resource.version,
            createdAt: created.resource.createdAt,
            capabilities,
          },
          plaintextApiKey: created.plaintextApiKey,
          credential: withoutDigest(created.credential),
        });
    }
  );

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      const viewDecision = await services.resource.evaluateCapability(principal, 'resource.view', {
        resourceId: id,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }

      const resource = await services.resource.getResourceMetadata(id);
      if (!resource) {
        throw new NotFoundError('Resource not found');
      }

      // Only expose linked project/environment context when the caller has project/environment view authority.
      const linkedEnv = await services.project.findEnvironmentByResourceId(id);
      let visibleProjectContext: {
        projectId: string;
        environmentId: string;
        projectName?: string;
        environmentName?: string;
      } | null = null;

      if (linkedEnv) {
        const [projView, envView] = await Promise.all([
          services.resource.evaluateCapability(principal, 'project.view', {
            projectId: linkedEnv.projectId,
          }),
          services.resource.evaluateCapability(principal, 'environment.view', {
            projectId: linkedEnv.projectId,
            environmentId: linkedEnv.id,
          }),
        ]);
        if (projView.allowed && envView.allowed) {
          const project = await services.project.getProject(linkedEnv.projectId);
          visibleProjectContext = {
            projectId: linkedEnv.projectId,
            environmentId: linkedEnv.id,
            ...(project ? { projectName: project.name } : {}),
            environmentName: linkedEnv.name,
          };
        }
      }

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'RESOURCE',
        {
          ...(visibleProjectContext
            ? {
                projectId: visibleProjectContext.projectId,
                environmentId: visibleProjectContext.environmentId,
              }
            : {}),
          resourceId: resource.id,
          targetVersion: resource.version,
        }
      );

      return rep.header('Cache-Control', 'private, no-store').send({
        kind: 'RESOURCE',
        id: resource.id,
        ...(visibleProjectContext ? visibleProjectContext : {}),
        name: resource.name,
        mode: resource.mode,
        version: resource.version,
        hasLinkedTotp: Boolean(resource.totpAccountId),
        createdAt: resource.createdAt,
        capabilities,
      });
    }
  );

  server.patch<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof UpdateResourceSchema>;
  }>(
    '/api/resources/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: UpdateResourceSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { name, mode } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const updated = await services.resource.updateResource(id, { name, mode }, principal);
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'RESOURCE',
        { resourceId: updated.id, targetVersion: updated.version }
      );

      return rep.header('Cache-Control', 'no-store').send({
        kind: 'RESOURCE',
        id: updated.id,
        name: updated.name,
        mode: updated.mode,
        version: updated.version,
        hasLinkedTotp: Boolean(updated.totpAccountId),
        createdAt: updated.createdAt,
        capabilities,
      });
    }
  );

  server.delete<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      // Verify visibility & capability before enforcing recent-auth (anti-enumeration, KB §7.6).
      const resource = await services.resource.getResourceMetadata(id);
      if (!resource) {
        throw new NotFoundError('Resource not found');
      }
      const decision = await services.resource.evaluateCapability(principal, 'resource.delete', {
        resourceId: id,
      });
      if (!decision.allowed) {
        const view = await services.resource.evaluateCapability(principal, 'resource.view', {
          resourceId: id,
        });
        if (!view.allowed) {
          throw new NotFoundError('Resource not found');
        }
        throw new ForbiddenError(decision.safeExplanation);
      }

      requireRecentAuthForWeb(req);

      await services.resource.deleteResource(id, principal);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  // ---------------------------------------------------------------------------
  // Resource Guardians (Owner Full View / Guardian Self Context / Anti-Enumeration)
  // ---------------------------------------------------------------------------

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/guardians',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      const resource = await services.resource.getResourceMetadata(id);
      if (!resource) {
        throw new NotFoundError('Resource not found');
      }

      const fullView = await services.resource.evaluateCapability(principal, 'guardian.view', {
        resourceId: id,
      });
      if (fullView.allowed) {
        const guardians = await services.resource.getGuardians(id);
        return rep.header('Cache-Control', 'private, no-store').send({
          scope: 'FULL',
          mode: resource.mode,
          guardians,
        });
      }

      const selfContext = await services.resource.evaluateCapability(
        principal,
        'guardian.context.read',
        { resourceId: id }
      );
      if (selfContext.allowed) {
        const selfAssignment = await services.resource.getGuardianAssignment(
          id,
          principal.subjectId
        );
        return rep.header('Cache-Control', 'private, no-store').send({
          scope: 'SELF',
          mode: resource.mode,
          selfAssignment,
        });
      }

      throw new NotFoundError('Resource not found');
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof AddGuardianSchema>;
  }>(
    '/api/resources/:id/guardians',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: AddGuardianSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { discordUserId } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const guardian = await services.resource.addGuardianWithPrincipal(
        id,
        discordUserId,
        principal
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(guardian);
    }
  );

  server.delete<{ Params: z.infer<typeof GuardianParamsSchema> }>(
    '/api/resources/:id/guardians/:discordUserId',
    {
      preHandler: [authenticate],
      schema: {
        params: GuardianParamsSchema,
      },
    },
    async (req, rep) => {
      const { id, discordUserId } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.removeGuardianWithPrincipal(id, principal, discordUserId);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );
}
