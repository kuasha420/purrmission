import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ForbiddenError, NotFoundError } from '../../domain/errors.js';
import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

// Zod Schemas
const CreateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    description: z.string().max(1024).nullable().optional(),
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
  // Projects & Environments (via DomainPorts)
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

      return rep.header('Cache-Control', 'no-store').status(201).send(project);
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
      return rep.header('Cache-Control', 'no-store').send(projects);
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

      return rep.header('Cache-Control', 'no-store').send(project);
    }
  );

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
      return rep.header('Cache-Control', 'no-store').status(201).send(env);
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
      return rep.header('Cache-Control', 'no-store').send(envs);
    }
  );

  server.get(
    '/api/projects/:projectId/environments/:envId/secrets',
    {
      preHandler: [authenticate],
      schema: {
        params: EnvironmentParamsSchema,
      },
    },
    async (_req, rep) => {
      // Secret redemption is a state-changing, one-time grant consumption and therefore must not
      // happen on GET. This legacy route intentionally performs no policy lookup, approval
      // creation, grant consumption, or value-bearing repository read.
      return rep.status(405).header('allow', 'PUT').header('Cache-Control', 'no-store').send({
        error: 'method_not_allowed',
        message:
          'Secret value retrieval is unavailable. PUT replaces secrets and does not redeem access.',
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
              authFamily: 'PAWTHY_CLI',
              audience: principal.audience ?? 'cli',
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
