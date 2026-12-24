import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { DEV_SESSION_COOKIE_NAME, PROD_SESSION_COOKIE_NAME } from '../../config/webAuth.js';
import { AccessDeniedError } from '../../domain/auth.js';
import { ForbiddenError } from '../../domain/errors.js';
import { audienceForPrincipal, authFamilyForPrincipal } from '../../domain/principal.js';
import type { Services } from '../../domain/services.js';
import { logger } from '../../logging/logger.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

/**
 * Request body schema for creating an approval request.
 */
const createRequestSchema = z.object({
  resourceId: z.string().min(1, 'resourceId is required'),
  apiKey: z.string().min(1, 'apiKey is required'),
  action: z.enum(['secret.value.read', 'totp.code.read']).optional().default('secret.value.read'),
  targetKey: z.string().nullable().optional(),
  context: z.record(z.string(), z.unknown()).optional().default({}),
  callbackUrl: z
    .never({
      error:
        'Arbitrary callback URLs are forbidden; use registered destinations via /api/resources/:id/callbacks',
    })
    .optional(),
  channelId: z
    .never({
      error: 'Direct channelId routing is forbidden',
    })
    .optional(),
  destinationId: z.string().uuid().optional(),
  expiresInMs: z.number().int().min(1_000).max(86_400_000).optional(),
  reason: z.string().max(500).optional(),
});

const createBearerRequestSchema = z
  .object({
    resourceId: z.string().uuid(),
    action: z.enum(['secret.value.read', 'totp.code.read']),
    targetKey: z.string().trim().min(1).max(250).nullable().optional(),
    canonicalKeys: z.array(z.string().trim().min(1).max(250)).min(1).max(100).optional(),
    reason: z.string().max(500).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    expiresInMs: z.number().int().min(1_000).max(86_400_000).optional(),
  })
  .strict();

const ListRequestsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
    filter: z.string().max(128).optional(),
    status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CANCELLED']).optional(),
    resourceId: z.string().uuid().optional(),
    scope: z.enum(['all', 'own', 'queue']).optional().default('all'),
  })
  .strict();

type CreateRequestBody = z.infer<typeof createRequestSchema>;

export function registerRequestRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Approval Requests
  // ---------------------------------------------------------------------------

  // Create approval request endpoint (Bearer or RESOURCE_API_KEY; never both)
  server.post<{ Body: CreateRequestBody }>('/api/requests', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const rawBody = (request.body || {}) as Record<string, unknown>;
    const hasAuthHeader =
      request.headers.authorization !== undefined && request.headers.authorization.trim() !== '';
    const webConfig = services.webAuth.getConfig();
    const sessionCookieName = webConfig?.sessionCookieName;
    const hasSessionCookie = Boolean(
      request.cookies &&
      ((sessionCookieName && request.cookies[sessionCookieName]) ||
        request.cookies[PROD_SESSION_COOKIE_NAME] ||
        request.cookies[DEV_SESSION_COOKIE_NAME])
    );
    const hasApiKey = rawBody.apiKey !== undefined;

    // Reject ambiguous dual authentication (KB §7.2)
    if ((hasAuthHeader || hasSessionCookie) && hasApiKey) {
      return reply.header('Cache-Control', 'no-store').status(401).send({
        error: 'AMBIGUOUS_AUTHENTICATION',
        message: 'Cannot supply both authenticated user credentials and body.apiKey.',
      });
    }
    if (hasAuthHeader && hasSessionCookie) {
      return reply.header('Cache-Control', 'no-store').status(401).send({
        error: 'AMBIGUOUS_AUTHENTICATION',
        message: 'Cannot present both session cookie and Authorization header.',
      });
    }

    // Check for raw callbackUrl / channelId before safeParse to provide clear error message
    if (rawBody.callbackUrl !== undefined) {
      return reply.status(400).send({
        error: 'validation_error',
        message:
          'Arbitrary callback URLs are forbidden; use registered destinations via /api/resources/:id/callbacks',
      });
    }
    if (rawBody.channelId !== undefined) {
      return reply.status(400).send({
        error: 'validation_error',
        message: 'Direct channelId routing is forbidden',
      });
    }

    // Authenticated human path (WEB_SESSION, WEB_BEARER, or PAWTHY_TOKEN)
    if (hasAuthHeader || hasSessionCookie) {
      await authenticate(request, reply);
      const parseResult = createBearerRequestSchema.safeParse(request.body);
      if (!parseResult.success) {
        logger.warn('Invalid Bearer request body', {
          errors: parseResult.error.flatten(),
        });
        return reply.status(400).send({
          error: 'validation_error',
          details: parseResult.error.flatten(),
        });
      }

      const body = parseResult.data;
      const principal = extractPrincipal(request, request.user.id);

      // Enforce safe visibility BEFORE target resolution (anti-enumeration, KB §6.9)
      const viewDecision = await services.resource.evaluateCapability(principal, 'resource.view', {
        resourceId: body.resourceId,
      });
      if (!viewDecision.allowed) {
        return reply.header('Cache-Control', 'no-store').status(404).send({
          error: 'not_found',
          message: 'Resource not found',
        });
      }

      const hasExplicitSecretKeys =
        (Array.isArray(body.canonicalKeys) && body.canonicalKeys.length > 0) ||
        (typeof body.targetKey === 'string' && body.targetKey.trim().length > 0);
      if (body.action === 'secret.value.read' && !hasExplicitSecretKeys) {
        return reply.status(400).send({
          error: 'validation_error',
          message: 'Secret approval requests require targetKey or canonicalKeys.',
        });
      }

      const result = await services.ports.createApprovalRequest(
        principal,
        body.resourceId,
        body.action,
        body.targetKey ?? null,
        {
          canonicalKeys: body.canonicalKeys,
          reason: body.reason,
          idempotencyKey: body.idempotencyKey,
          expiresInMs: body.expiresInMs,
          authFamily: authFamilyForPrincipal(principal),
          audience: audienceForPrincipal(principal),
        },
        request.correlationId
      );

      if (!result.success || !result.request) {
        if (result.errorCode === 'RATE_LIMITED') {
          return reply
            .header('Cache-Control', 'no-store')
            .header('Retry-After', '60')
            .status(429)
            .send({
              error: 'slow_down',
              message: result.error ?? 'Rate limit exceeded for approval request creation',
            });
        }
        logger.error('Failed to create Bearer approval request', {
          error: result.error,
        });
        return reply.status(400).send({
          error: result.error ?? 'Failed to create approval request',
        });
      }
      const approvalRequest = result.request;

      logger.info('Approval request created via Bearer API', {
        requestId: approvalRequest.id,
        resourceId: body.resourceId,
      });

      return reply.header('Cache-Control', 'no-store').status(201).send({
        requestId: approvalRequest.id,
        status: approvalRequest.status,
        resourceId: body.resourceId,
        expiresAt: approvalRequest.expiresAt.toISOString(),
      });
    }

    // Validate RESOURCE_API_KEY request body
    const parseResult = createRequestSchema.safeParse(request.body);
    if (!parseResult.success) {
      logger.warn('Invalid request body', {
        errors: parseResult.error.flatten(),
      });
      return reply.status(400).send({
        error: 'Invalid request body',
        details: parseResult.error.flatten(),
      });
    }

    const body = parseResult.data;

    // Verify API key
    const authentication = await services.resource.verifyApiKey(body.apiKey, request.ip);
    if (!authentication) {
      logger.warn('Invalid API key', { resourceId: body.resourceId });
      return reply.status(401).send({
        error: 'Invalid API key',
      });
    }
    const { resource, principal } = authentication;

    // Verify resourceId matches the API key resource
    if (resource.id !== body.resourceId) {
      logger.warn('Resource ID mismatch', {
        providedResourceId: body.resourceId,
        apiKeyResourceId: resource.id,
      });
      return reply.status(401).send({
        error: 'Resource ID does not match API key',
      });
    }

    // Create the approval request via DomainPorts
    const result = await services.ports.createApprovalRequest(
      principal,
      body.resourceId,
      body.action,
      body.targetKey ?? null,
      {
        reason: body.reason,
        expiresInMs: body.expiresInMs,
      },
      request.correlationId
    );

    if (!result.success || !result.request) {
      if (result.errorCode === 'RATE_LIMITED') {
        return reply
          .header('Cache-Control', 'no-store')
          .header('Retry-After', '60')
          .status(429)
          .send({
            error: 'slow_down',
            message: result.error ?? 'Rate limit exceeded for approval request creation',
          });
      }
      logger.error('Failed to create approval request', {
        error: result.error,
      });
      return reply.status(400).send({
        error: result.error ?? 'Failed to create approval request',
      });
    }
    const approvalRequest = result.request;

    logger.info('Approval request created via API', {
      requestId: approvalRequest.id,
      resourceId: resource.id,
    });

    return reply.header('Cache-Control', 'no-store').status(201).send({
      requestId: approvalRequest.id,
      status: approvalRequest.status,
      resourceId: resource.id,
      resourceName: resource.name,
      expiresAt: approvalRequest.expiresAt.toISOString(),
    });
  });

  // Subject-aware list approval requests endpoint (KB §10.5)
  server.get<{ Querystring: z.infer<typeof ListRequestsQuerySchema> }>(
    '/api/requests',
    {
      preHandler: [authenticate],
      schema: {
        querystring: ListRequestsQuerySchema,
      },
    },
    async (request, reply) => {
      const { limit, cursor, filter, status, resourceId, scope } = request.query;
      const principal = extractPrincipal(request, request.user.id);

      const page = await services.metadata.listRequests(principal, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(resourceId !== undefined ? { resourceId } : {}),
        ...(scope !== undefined ? { scope } : {}),
      });

      return reply.header('Cache-Control', 'no-store').send({
        items: page.items,
        nextCursor: page.nextCursor,
      });
    }
  );

  // Get request status endpoint
  server.get<{ Params: { id: string } }>(
    '/api/requests/:id',
    {
      preHandler: [authenticate],
    },
    async (request, reply) => {
      const { id } = request.params;
      const userId = request.user.id;
      const principal = extractPrincipal(request, userId);

      try {
        const approvalRequest = await services.ports.getApprovalRequest(
          principal,
          id,
          request.correlationId
        );
        if (!approvalRequest) {
          return reply.status(404).send({
            error: 'not_found',
            message: 'Request not found',
          });
        }

        let grantId: string | null = null;
        if (approvalRequest.status === 'APPROVED') {
          const grant = await services.ports.getApprovalGrantByRequestId(
            principal,
            id,
            request.correlationId
          );
          if (grant) {
            grantId = grant.id;
          }
        }

        return reply.header('Cache-Control', 'no-store').send({
          requestId: approvalRequest.id,
          resourceId: approvalRequest.resourceId,
          status: approvalRequest.status,
          createdAt: approvalRequest.createdAt.toISOString(),
          expiresAt: approvalRequest.expiresAt.toISOString(),
          resolvedBy: approvalRequest.resolvedBy ?? null,
          resolvedAt: approvalRequest.resolvedAt?.toISOString() ?? null,
          grantId,
        });
      } catch (err) {
        if (err instanceof ForbiddenError || err instanceof AccessDeniedError) {
          return reply.status(404).send({
            error: 'not_found',
            message: 'Request not found',
          });
        }
        throw err;
      }
    }
  );

  // Decide request endpoint (Guardian approval / denial)
  const DecideRequestSchema = z
    .object({
      decision: z.enum(['APPROVE', 'DENY']),
      consentId: z.string().uuid().optional(),
    })
    .strict();

  server.post<{ Params: { id: string }; Body: z.infer<typeof DecideRequestSchema> }>(
    '/api/requests/:id/decide',
    {
      preHandler: [authenticate],
      schema: { body: DecideRequestSchema },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { decision, consentId } = request.body;
      const principal = extractPrincipal(request, request.user.id);

      const result = await services.ports.recordApprovalDecision(
        principal,
        id,
        decision,
        consentId,
        request.correlationId
      );

      if (!result.success) {
        if (result.errorCode === 'NOT_FOUND') {
          return reply.status(404).send({ error: 'not_found', message: 'Request not found' });
        }
        if (result.errorCode === 'FORBIDDEN') {
          return reply.status(403).send({
            error: 'INSUFFICIENT_PERMISSIONS',
            message: result.error ?? 'Permission denied',
          });
        }
        if (result.errorCode === 'CONFLICT') {
          return reply.status(409).send({
            error: 'conflict',
            message: result.error ?? 'Request cannot be decided in its current state',
          });
        }
        return reply.status(400).send({
          error: 'bad_request',
          message: result.error ?? 'Failed to record decision',
        });
      }

      return reply
        .header('Cache-Control', 'no-store')
        .send({ success: true, status: decision === 'APPROVE' ? 'APPROVED' : 'DENIED' });
    }
  );

  // Cancel request endpoint (Requester cancellation)
  server.post<{ Params: { id: string } }>(
    '/api/requests/:id/cancel',
    {
      preHandler: [authenticate],
    },
    async (request, reply) => {
      const { id } = request.params;
      const principal = extractPrincipal(request, request.user.id);

      const result = await services.ports.cancelApprovalRequest(
        principal,
        id,
        request.correlationId
      );

      if (!result.success) {
        if (result.errorCode === 'NOT_FOUND') {
          return reply.status(404).send({ error: 'not_found', message: 'Request not found' });
        }
        if (result.errorCode === 'FORBIDDEN') {
          return reply.status(403).send({
            error: 'INSUFFICIENT_PERMISSIONS',
            message: result.error ?? 'Permission denied',
          });
        }
        if (result.errorCode === 'CONFLICT') {
          return reply.status(409).send({
            error: 'conflict',
            message: result.error ?? 'Request cannot be cancelled in its current state',
          });
        }
        return reply.status(400).send({
          error: 'bad_request',
          message: result.error ?? 'Failed to cancel request',
        });
      }

      return reply.header('Cache-Control', 'no-store').send({ success: true, status: 'CANCELLED' });
    }
  );
}
