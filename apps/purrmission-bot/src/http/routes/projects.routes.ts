import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ForbiddenError, NotFoundError } from '../../domain/errors.js';
import { audienceForPrincipal, authFamilyForPrincipal } from '../../domain/principal.js';
import type { Services } from '../../domain/services.js';
import { extractPrincipal, requireRecentAuthForWeb, type AuthenticateHook } from '../auth.js';

// Zod Schemas
const CreateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    description: z.string().max(1024).nullable().optional(),
  })
  .strict();

const UpdateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    description: z.string().max(1024).nullable().optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.description !== undefined, {
    message: 'At least one of name or description must be provided.',
  });

const TransferProjectSchema = z
  .object({
    newOwnerId: z.string().trim().min(1).max(128),
  })
  .strict();

const AddProjectMemberSchema = z
  .object({
    userId: z.string().trim().min(1).max(128),
    role: z.enum(['WRITER', 'READER']),
  })
  .strict();

const UpdateProjectMemberSchema = z
  .object({
    role: z.enum(['WRITER', 'READER']),
  })
  .strict();

const ProjectMemberParamsSchema = z
  .object({
    projectId: z.string().uuid(),
    userId: z.string().trim().min(1).max(128),
  })
  .strict();

const CreateEnvironmentSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/),
  })
  .strict();

const UpdateEnvironmentSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/)
      .optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.slug !== undefined, {
    message: 'At least one of name or slug must be provided.',
  });

const ProjectParamsSchema = z
  .object({
    projectId: z.string().uuid(),
  })
  .strict();

const EnvironmentParamsSchema = z
  .object({
    projectId: z.string().uuid(),
    envId: z.string().uuid(),
  })
  .strict();

const ListSecretsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(2048).optional(),
    filter: z.string().max(128).optional(),
  })
  .strict();

const PutSecretsSchema = z
  .object({
    secrets: z
      .record(z.string().min(1).max(250), z.string().max(65536))
      .refine((rec) => Object.keys(rec).length <= 100, {
        message: 'Secret batch count exceeds maximum of 100.',
      }),
  })
  .strict();

const RevealSecretsSchema = z
  .object({
    keys: z.array(z.string().trim().min(1).max(250)).max(100).optional(),
    grantId: z.string().uuid().optional(),
    requestApproval: z.boolean().optional(),
    reason: z.string().max(500).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
  })
  .strict();

export function registerProjectRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Projects & Environments (via DomainPorts + Exact Capability Hydration)
  // ---------------------------------------------------------------------------

  server.post(
    '/api/projects',
    {
      preHandler: [authenticate],
      schema: {
        body: CreateProjectSchema,
      },
    },
    async (req, rep) => {
      const { name, description } = req.body as z.infer<typeof CreateProjectSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      const project = await services.ports.createProject(
        principal,
        {
          name,
          description,
        },
        req.correlationId
      );
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'PROJECT',
        { projectId: project.id }
      );

      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({ ...project, capabilities });
    }
  );

  server.get(
    '/api/projects',
    {
      preHandler: [authenticate],
    },
    async (req, rep) => {
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);
      const projects = await services.ports.listProjects(principal, req.correlationId);
      const hydrated = await Promise.all(
        projects.map(async (project) => ({
          ...project,
          capabilities: await services.metadata.evaluateObjectCapabilities(principal, 'PROJECT', {
            projectId: project.id,
          }),
        }))
      );
      return rep.header('Cache-Control', 'no-store').send(hydrated);
    }
  );

  server.get(
    '/api/projects/:projectId',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      const project = await services.ports.getProject(principal, projectId, req.correlationId);
      if (!project) throw new NotFoundError('Project not found');

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'PROJECT',
        { projectId: project.id }
      );

      return rep.header('Cache-Control', 'no-store').send({ ...project, capabilities });
    }
  );

  server.patch(
    '/api/projects/:projectId',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
        body: UpdateProjectSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const { name, description } = req.body as z.infer<typeof UpdateProjectSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const updated = await services.ports.updateProject(
        principal,
        projectId,
        { name, description },
        req.correlationId
      );
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'PROJECT',
        { projectId: updated.id }
      );

      return rep.header('Cache-Control', 'no-store').send({ ...updated, capabilities });
    }
  );

  server.delete(
    '/api/projects/:projectId',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);

      // Verify visibility & capability before enforcing recent-auth (anti-enumeration, KB §7.6).
      const existing = await services.project.getProject(projectId);
      if (!existing) throw new NotFoundError('Project not found');
      const auth = await services.resource.evaluateCapability(principal, 'project.delete', {
        projectId,
      });
      if (!auth.allowed) {
        const view = await services.resource.evaluateCapability(principal, 'project.view', {
          projectId,
        });
        if (!view.allowed) throw new NotFoundError('Project not found');
        throw new ForbiddenError(auth.safeExplanation);
      }

      requireRecentAuthForWeb(req);

      await services.ports.deleteProject(principal, projectId, req.correlationId);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  server.post(
    '/api/projects/:projectId/transfer',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
        body: TransferProjectSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const { newOwnerId } = req.body as z.infer<typeof TransferProjectSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const existing = await services.project.getProject(projectId);
      if (!existing) throw new NotFoundError('Project not found');
      const auth = await services.resource.evaluateCapability(principal, 'project.transfer', {
        projectId,
      });
      if (!auth.allowed) {
        const view = await services.resource.evaluateCapability(principal, 'project.view', {
          projectId,
        });
        if (!view.allowed) throw new NotFoundError('Project not found');
        throw new ForbiddenError(auth.safeExplanation);
      }

      requireRecentAuthForWeb(req);

      const transferred = await services.ports.transferProject(
        principal,
        projectId,
        newOwnerId,
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').send(transferred);
    }
  );

  // ---------------------------------------------------------------------------
  // Project Members
  // ---------------------------------------------------------------------------

  server.get(
    '/api/projects/:projectId/members',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const members = await services.ports.listProjectMembers(
        principal,
        projectId,
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').send(members);
    }
  );

  server.post(
    '/api/projects/:projectId/members',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
        body: AddProjectMemberSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const { userId, role } = req.body as z.infer<typeof AddProjectMemberSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const member = await services.ports.addProjectMember(
        principal,
        { projectId, memberUserId: userId, role },
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(member);
    }
  );

  server.patch(
    '/api/projects/:projectId/members/:userId',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectMemberParamsSchema,
        body: UpdateProjectMemberSchema,
      },
    },
    async (req, rep) => {
      const { projectId, userId } = req.params as z.infer<typeof ProjectMemberParamsSchema>;
      const { role } = req.body as z.infer<typeof UpdateProjectMemberSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const updated = await services.ports.updateProjectMemberRole(
        principal,
        projectId,
        userId,
        role,
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').send(updated);
    }
  );

  server.delete(
    '/api/projects/:projectId/members/:userId',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectMemberParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId, userId } = req.params as z.infer<typeof ProjectMemberParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);

      await services.ports.removeProjectMember(principal, projectId, userId, req.correlationId);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  // ---------------------------------------------------------------------------
  // Environments
  // ---------------------------------------------------------------------------

  server.post(
    '/api/projects/:projectId/environments',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
        body: CreateEnvironmentSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const { name, slug } = req.body as z.infer<typeof CreateEnvironmentSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      const env = await services.ports.createEnvironment(
        principal,
        {
          name,
          slug,
          projectId,
        },
        req.correlationId
      );
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'ENVIRONMENT',
        { projectId, environmentId: env.id }
      );
      return rep
        .header('Cache-Control', 'no-store')
        .status(201)
        .send({ ...env, capabilities });
    }
  );

  server.get(
    '/api/projects/:projectId/environments',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params as z.infer<typeof ProjectParamsSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      const envs = await services.ports.listEnvironments(principal, projectId, req.correlationId);
      const hydrated = await Promise.all(
        envs.map(async (env) => ({
          ...env,
          capabilities: await services.metadata.evaluateObjectCapabilities(
            principal,
            'ENVIRONMENT',
            { projectId, environmentId: env.id }
          ),
        }))
      );
      return rep.header('Cache-Control', 'no-store').send(hydrated);
    }
  );

  server.get(
    '/api/projects/:projectId/environments/:envId',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const env = await services.ports.getEnvironmentById(
        principal,
        projectId,
        envId,
        req.correlationId
      );
      if (!env) throw new NotFoundError('Environment not found');

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'ENVIRONMENT',
        { projectId, environmentId: env.id }
      );
      return rep.header('Cache-Control', 'no-store').send({ ...env, capabilities });
    }
  );

  server.patch(
    '/api/projects/:projectId/environments/:envId',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
        body: UpdateEnvironmentSchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const { name, slug } = req.body as z.infer<typeof UpdateEnvironmentSchema>;
      const principal = extractPrincipal(req, req.user.id);

      const updated = await services.ports.updateEnvironment(
        principal,
        projectId,
        envId,
        { name, slug },
        req.correlationId
      );
      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'ENVIRONMENT',
        { projectId, environmentId: updated.id }
      );
      return rep.header('Cache-Control', 'no-store').send({ ...updated, capabilities });
    }
  );

  server.delete(
    '/api/projects/:projectId/environments/:envId',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const principal = extractPrincipal(req, req.user.id);

      await services.ports.deleteEnvironment(principal, projectId, envId, req.correlationId);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  // ---------------------------------------------------------------------------
  // Environment Secrets (Metadata-only GET + Write PUT + Explicit POST Reveal)
  // ---------------------------------------------------------------------------

  server.get(
    '/api/projects/:projectId/environments/:envId/secrets',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
        querystring: ListSecretsQuerySchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const { limit, cursor, filter } = req.query as z.infer<typeof ListSecretsQuerySchema>;
      const principal = extractPrincipal(req, req.user.id);

      const env = await services.project.getEnvironmentById(projectId, envId);
      if (!env || !env.resourceId) {
        throw new NotFoundError('Environment not found');
      }

      const [envView, resourceView, secretMeta] = await Promise.all([
        services.resource.evaluateCapability(principal, 'environment.view', {
          projectId,
          environmentId: envId,
        }),
        services.resource.evaluateCapability(principal, 'resource.view', {
          projectId,
          environmentId: envId,
          resourceId: env.resourceId,
        }),
        services.resource.evaluateCapability(principal, 'secret.metadata.read', {
          projectId,
          environmentId: envId,
          resourceId: env.resourceId,
        }),
      ]);

      if (!envView.allowed && !resourceView.allowed) {
        throw new NotFoundError('Environment not found');
      }

      const page = await services.metadata.listSecrets(principal, {
        projectId,
        environmentId: envId,
        resourceId: env.resourceId,
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(filter !== undefined ? { filter } : {}),
      });

      if (!secretMeta.allowed && page.items.length === 0) {
        if (!envView.allowed) {
          throw new NotFoundError('Environment not found');
        }
        throw new ForbiddenError(secretMeta.safeExplanation);
      }

      return rep.header('Cache-Control', 'private, no-store').send({
        items: page.items,
        nextCursor: page.nextCursor,
      });
    }
  );

  server.put(
    '/api/projects/:projectId/environments/:envId/secrets',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
        body: PutSecretsSchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const { secrets } = req.body as z.infer<typeof PutSecretsSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      await services.ports.setSecrets(
        principal,
        {
          projectId,
          envId,
          secrets,
        },
        req.correlationId
      );

      return rep.header('Cache-Control', 'no-store').send({ success: true });
    }
  );

  server.post(
    '/api/projects/:projectId/environments/:envId/secrets/reveal',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
        body: RevealSecretsSchema,
      },
    },
    async (req, rep) => {
      const { projectId, envId } = req.params as z.infer<typeof EnvironmentParamsSchema>;
      const { keys, grantId, requestApproval, reason, idempotencyKey } = (req.body ||
        {}) as z.infer<typeof RevealSecretsSchema>;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);

      try {
        const secrets = await services.ports.revealSecrets(
          principal,
          projectId,
          envId,
          { keys, grantId },
          req.correlationId
        );

        return rep.header('Cache-Control', 'no-store').send({ secrets });
      } catch (err) {
        if (grantId || !(err instanceof ForbiddenError || err instanceof NotFoundError)) {
          throw err;
        }

        const env = await services.project.getEnvironmentById(projectId, envId);
        if (!env || !env.resourceId) {
          throw err;
        }

        const resourceId = env.resourceId;
        const [projectView, resourceView] = await Promise.all([
          services.resource.evaluateCapability(principal, 'project.view', { projectId }),
          services.resource.evaluateCapability(principal, 'resource.view', {
            projectId,
            resourceId,
          }),
        ]);
        if (!projectView.allowed && !resourceView.allowed) {
          throw new NotFoundError('Project not found');
        }

        const canCreateRequest = (
          await services.resource.evaluateCapability(principal, 'request.create', { resourceId })
        ).allowed;

        if (requestApproval === true && keys && keys.length > 0 && canCreateRequest) {
          const result = await services.ports.createApprovalRequest(
            principal,
            resourceId,
            'secret.value.read',
            null,
            {
              canonicalKeys: keys,
              authFamily: authFamilyForPrincipal(principal),
              audience: audienceForPrincipal(principal),
              reason,
              idempotencyKey,
              expiresInMs: 15 * 60 * 1000,
            },
            req.correlationId
          );

          if (!result.success || !result.request) {
            if (result.errorCode === 'RATE_LIMITED') {
              return rep
                .header('Cache-Control', 'no-store')
                .header('Retry-After', '60')
                .status(429)
                .send({
                  error: 'slow_down',
                  message: result.error ?? 'Rate limit exceeded for approval request creation',
                });
            }
            return rep
              .header('Cache-Control', 'no-store')
              .status(400)
              .send({
                error: 'bad_request',
                message: result.error ?? 'Failed to create approval request',
              });
          }

          return rep.header('Cache-Control', 'no-store').status(202).send({
            status: 'PENDING',
            requestId: result.request.id,
            expiresAt: result.request.expiresAt.toISOString(),
            keys: result.request.canonicalKeySet,
          });
        }

        return rep
          .header('Cache-Control', 'no-store')
          .status(403)
          .send({
            error: 'INSUFFICIENT_PERMISSIONS',
            approvalAvailable: Boolean(canCreateRequest),
            message: keys?.length
              ? 'Direct secret read denied; resend with requestApproval: true to request a scoped grant.'
              : 'Direct secret read denied; requesting approval requires explicit keys.',
          });
      }
    }
  );
}
