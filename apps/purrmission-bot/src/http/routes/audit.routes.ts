import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { AuditReadRequest, AuditScope } from '../../domain/audit.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../domain/errors.js';
import type {
  CapabilityDecisionDTO,
  ExactCapabilitySummaryDTO,
} from '../../domain/metadata_queries.js';
import type { AuditLog, EvaluationResult, Principal } from '../../domain/models.js';
import type { Services } from '../../domain/services.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

const AuditEventFamilySchema = z.enum([
  'AUTHENTICATION',
  'PROJECT_MEMBERSHIP',
  'RESOURCE_CONFIGURATION',
  'AUTHORIZATION',
  'SECRET_LIFECYCLE',
  'TOTP_LIFECYCLE',
  'REQUEST_GRANT_LIFECYCLE',
  'DELIVERY',
  'AUDIT_ACCESS',
  'LEGACY',
]);

const DecisionCodeSchema = z.enum(['ALLOW', 'DENY', 'APPROVAL_REQUIRED']);

const CommonAuditFilterSchema = {
  eventFamily: AuditEventFamilySchema.optional(),
  eventType: z.string().trim().min(1).max(128).optional(),
  decisionCode: DecisionCodeSchema.optional(),
  correlationId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
};

const RootAuditQuerySchema = z
  .object({
    scope: z.enum(['own', 'project', 'resource']).optional().default('own'),
    projectId: z.string().uuid().optional(),
    resourceId: z.string().uuid().optional(),
    ...CommonAuditFilterSchema,
  })
  .strict();

const ScopedAuditQuerySchema = z.object(CommonAuditFilterSchema).strict();

const ProjectParamsSchema = z
  .object({
    projectId: z.string().uuid(),
  })
  .strict();

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const AuditExportBodySchema = z
  .object({
    scopeType: z.enum(['PROJECT', 'RESOURCE', 'SUBJECT']),
    scopeId: z.string().trim().min(1).max(128),
    format: z.enum(['json', 'ndjson']).optional().default('json'),
    eventFamily: AuditEventFamilySchema.optional(),
    eventType: z.string().trim().min(1).max(128).optional(),
    decisionCode: DecisionCodeSchema.optional(),
    correlationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export interface RedactedAuditEventDTO {
  id: string;
  schemaVersion: number;
  eventFamily: AuditLog['eventFamily'];
  eventType: string;
  surface: AuditLog['surface'];
  operation: string;
  outcomeCode: AuditLog['outcomeCode'];
  capability: AuditLog['capability'];
  decisionCode: AuditLog['decisionCode'];
  reasonCode: AuditLog['reasonCode'];
  targetType: AuditLog['targetType'];
  targetId: string | null;
  authoritySources: AuditLog['authoritySources'];
  actorType: AuditLog['actorType'];
  principalId: string;
  actorId: string | null;
  authKind: AuditLog['authKind'];
  resolverType: AuditLog['resolverType'];
  resolverId: string | null;
  resourceId: string | null;
  projectId: string | null;
  environmentId: string | null;
  requestId: string | null;
  grantId: string | null;
  correlationId: string | null;
  causationId: string | null;
  statusCode: number | null;
  durationMs: number | null;
  retentionClass: AuditLog['retentionClass'];
  payload: AuditLog['payload'];
  createdAt: string;
}

interface AuditCursorPayload {
  v: 1;
  t: string;
  id: string;
}

function encodeAuditCursor(event: AuditLog): string {
  const payload: AuditCursorPayload = {
    v: 1,
    t: event.createdAt.toISOString(),
    id: event.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeAuditCursor(cursor: string): { createdAtMs: number; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('v' in parsed) ||
      parsed.v !== 1 ||
      !('t' in parsed) ||
      typeof parsed.t !== 'string' ||
      !('id' in parsed) ||
      typeof parsed.id !== 'string' ||
      parsed.id.length === 0
    ) {
      throw new Error('invalid cursor');
    }
    const createdAtMs = Date.parse(parsed.t);
    if (!Number.isFinite(createdAtMs)) {
      throw new Error('invalid timestamp');
    }
    return { createdAtMs, id: parsed.id };
  } catch {
    throw new ValidationError('Invalid audit pagination cursor.');
  }
}

function toAuditEventDTO(event: AuditLog): RedactedAuditEventDTO {
  return {
    id: event.id,
    schemaVersion: event.schemaVersion,
    eventFamily: event.eventFamily,
    eventType: event.eventType,
    surface: event.surface,
    operation: event.operation,
    outcomeCode: event.outcomeCode,
    capability: event.capability ?? null,
    decisionCode: event.decisionCode,
    reasonCode: event.reasonCode,
    targetType: event.targetType,
    targetId: event.targetId ?? null,
    authoritySources: [...event.authoritySources],
    actorType: event.actorType,
    principalId: event.principalId,
    actorId: event.actorId ?? null,
    authKind: event.authKind ?? null,
    resolverType: event.resolverType ?? null,
    resolverId: event.resolverId ?? null,
    resourceId: event.resourceId ?? null,
    projectId: event.projectId ?? null,
    environmentId: event.environmentId ?? null,
    requestId: event.requestId ?? null,
    grantId: event.grantId ?? null,
    correlationId: event.correlationId ?? null,
    causationId: event.causationId ?? null,
    statusCode: event.statusCode ?? null,
    durationMs: event.durationMs ?? null,
    retentionClass: event.retentionClass,
    payload: event.payload ?? null,
    createdAt: event.createdAt.toISOString(),
  };
}

interface AuditFilters {
  eventFamily?: AuditLog['eventFamily'];
  eventType?: string;
  decisionCode?: AuditLog['decisionCode'];
  correlationId?: string;
  limit?: number;
  cursor?: string;
}

function filterAndPageAuditEvents(
  authorizedEvents: AuditLog[],
  filters: AuditFilters
): { items: RedactedAuditEventDTO[]; nextCursor: string | null } {
  const limit = filters.limit ?? 50;
  const decodedCursor = filters.cursor ? decodeAuditCursor(filters.cursor) : null;

  // Filter strictly AFTER object-level authorization & projection redaction (KB §9.3).
  const filtered = authorizedEvents
    .filter((event) => {
      if (filters.eventFamily && event.eventFamily !== filters.eventFamily) return false;
      if (filters.eventType && event.eventType !== filters.eventType) return false;
      if (filters.decisionCode && event.decisionCode !== filters.decisionCode) return false;
      if (filters.correlationId && event.correlationId !== filters.correlationId) return false;
      return true;
    })
    .sort((a, b) => {
      const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

  const afterCursor = decodedCursor
    ? filtered.filter((event) => {
        const ms = event.createdAt.getTime();
        return (
          ms < decodedCursor.createdAtMs ||
          (ms === decodedCursor.createdAtMs && event.id.localeCompare(decodedCursor.id) < 0)
        );
      })
    : filtered;

  const pageSlice = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > pageSlice.length;
  const last = pageSlice.at(-1);

  return {
    items: pageSlice.map(toAuditEventDTO),
    nextCursor: hasMore && last ? encodeAuditCursor(last) : null,
  };
}

async function readViaAuditService(
  services: Services,
  principal: Principal,
  request: AuditReadRequest
): Promise<AuditLog[]> {
  try {
    return await services.audit.read(principal, request);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message === 'Audit scope is not authorized.' ||
        err.message === 'Audit export is not authorized on this scope.')
    ) {
      throw new ForbiddenError(err.message);
    }
    throw err;
  }
}

function toAuditCapabilityDecision(result: EvaluationResult): CapabilityDecisionDTO {
  return {
    capability: result.capability,
    allowed: result.allowed,
    decisionCode: result.decisionCode,
    reasonCode: result.reasonCode,
    authoritySources: [...result.authoritySources],
    safeExplanation: result.safeExplanation,
  };
}

function buildAuditCapabilities(
  scope: { type: 'PROJECT' | 'RESOURCE' | 'SUBJECT'; id: string },
  decisions: readonly EvaluationResult[]
): ExactCapabilitySummaryDTO {
  return {
    target: { type: scope.type, id: scope.id },
    decisions: decisions.map(toAuditCapabilityDecision),
  };
}

async function queryProjectAudit(
  services: Services,
  principal: Principal,
  projectId: string,
  filters: AuditFilters
): Promise<{
  scope: AuditScope;
  projection: AuditReadRequest['projection'];
  canExport: boolean;
  capabilities: ExactCapabilitySummaryDTO;
  items: RedactedAuditEventDTO[];
  nextCursor: string | null;
}> {
  const project = await services.project.getProject(projectId);
  if (!project) {
    throw new NotFoundError('Project not found');
  }

  const projectView = await services.resource.evaluateCapability(principal, 'project.view', {
    projectId,
  });
  if (!projectView.allowed) {
    throw new NotFoundError('Project not found');
  }

  const [fullDecision, opDecision, exportDecision] = await Promise.all([
    services.resource.evaluateCapability(principal, 'audit.full.read', { projectId }),
    services.resource.evaluateCapability(principal, 'audit.operational.read', { projectId }),
    services.resource.evaluateCapability(principal, 'audit.export', { projectId }),
  ]);

  let projection: AuditReadRequest['projection'];
  let events: AuditLog[];

  if (fullDecision.allowed) {
    projection = 'FULL';
    events = await readViaAuditService(services, principal, {
      scope: { type: 'PROJECT', id: projectId },
      projection: 'FULL',
      export: false,
    });
  } else if (opDecision.allowed) {
    projection = 'OPERATIONAL';
    events = await readViaAuditService(services, principal, {
      scope: { type: 'PROJECT', id: projectId },
      projection: 'OPERATIONAL',
      export: false,
    });
  } else {
    projection = 'OWN';
    const ownEvents = await readViaAuditService(services, principal, {
      scope: { type: 'SUBJECT', id: principal.subjectId },
      projection: 'OWN',
      export: false,
    });
    const envs = await services.project.listEnvironments(projectId);
    const envIds = new Set(envs.map((env) => env.id));
    const resourceIds = new Set(envs.flatMap((env) => (env.resourceId ? [env.resourceId] : [])));
    events = ownEvents.filter(
      (event) =>
        event.projectId === projectId ||
        (event.environmentId !== null &&
          event.environmentId !== undefined &&
          envIds.has(event.environmentId)) ||
        (event.resourceId !== null &&
          event.resourceId !== undefined &&
          resourceIds.has(event.resourceId))
    );
  }

  const paged = filterAndPageAuditEvents(events, filters);
  const scope = { type: 'PROJECT', id: projectId } as const;
  return {
    scope,
    projection,
    canExport: exportDecision.allowed,
    capabilities: buildAuditCapabilities(scope, [fullDecision, opDecision, exportDecision]),
    items: paged.items,
    nextCursor: paged.nextCursor,
  };
}

async function queryResourceAudit(
  services: Services,
  principal: Principal,
  resourceId: string,
  filters: AuditFilters
): Promise<{
  scope: AuditScope;
  projection: AuditReadRequest['projection'];
  canExport: boolean;
  capabilities: ExactCapabilitySummaryDTO;
  items: RedactedAuditEventDTO[];
  nextCursor: string | null;
}> {
  const resource = await services.resource.getResourceMetadata(resourceId);
  if (!resource) {
    throw new NotFoundError('Resource not found');
  }

  const viewDecision = await services.resource.evaluateCapability(principal, 'resource.view', {
    resourceId,
  });
  if (!viewDecision.allowed) {
    throw new NotFoundError('Resource not found');
  }

  const [fullDecision, queueDecision, exportDecision] = await Promise.all([
    services.resource.evaluateCapability(principal, 'audit.full.read', { resourceId }),
    services.resource.evaluateCapability(principal, 'audit.queue.read', { resourceId }),
    services.resource.evaluateCapability(principal, 'audit.export', { resourceId }),
  ]);

  let projection: AuditReadRequest['projection'];
  let events: AuditLog[];

  if (fullDecision.allowed) {
    projection = 'FULL';
    events = await readViaAuditService(services, principal, {
      scope: { type: 'RESOURCE', id: resourceId },
      projection: 'FULL',
      export: false,
    });
  } else if (queueDecision.allowed) {
    projection = 'QUEUE';
    events = await readViaAuditService(services, principal, {
      scope: { type: 'RESOURCE', id: resourceId },
      projection: 'QUEUE',
      export: false,
    });
  } else {
    projection = 'OWN';
    const ownEvents = await readViaAuditService(services, principal, {
      scope: { type: 'SUBJECT', id: principal.subjectId },
      projection: 'OWN',
      export: false,
    });
    events = ownEvents.filter((event) => event.resourceId === resourceId);
  }

  const paged = filterAndPageAuditEvents(events, filters);
  const scope = { type: 'RESOURCE', id: resourceId } as const;
  return {
    scope,
    projection,
    canExport: exportDecision.allowed,
    capabilities: buildAuditCapabilities(scope, [fullDecision, queueDecision, exportDecision]),
    items: paged.items,
    nextCursor: paged.nextCursor,
  };
}

export function registerAuditRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Audit Explorer & Scoped Export (KB §9.3)
  // ---------------------------------------------------------------------------

  server.get<{ Querystring: z.infer<typeof RootAuditQuerySchema> }>(
    '/api/audit',
    {
      preHandler: [authenticate],
      schema: {
        querystring: RootAuditQuerySchema,
      },
    },
    async (req, rep) => {
      const {
        scope,
        projectId,
        resourceId,
        eventFamily,
        eventType,
        decisionCode,
        correlationId,
        limit,
        cursor,
      } = req.query;
      const principal = extractPrincipal(req, req.user.id);
      const filters: AuditFilters = {
        eventFamily,
        eventType,
        decisionCode,
        correlationId,
        limit,
        cursor,
      };

      if (scope === 'project') {
        if (!projectId) {
          throw new ValidationError('projectId query parameter is required when scope=project.');
        }
        const result = await queryProjectAudit(services, principal, projectId, filters);
        return rep.header('Cache-Control', 'private, no-store').send(result);
      }

      if (scope === 'resource') {
        if (!resourceId) {
          throw new ValidationError('resourceId query parameter is required when scope=resource.');
        }
        const result = await queryResourceAudit(services, principal, resourceId, filters);
        return rep.header('Cache-Control', 'private, no-store').send(result);
      }

      // Default scope === 'own'
      const [events, ownReadDecision, exportDecision] = await Promise.all([
        readViaAuditService(services, principal, {
          scope: { type: 'SUBJECT', id: principal.subjectId },
          projection: 'OWN',
          export: false,
        }),
        services.resource.evaluateCapability(principal, 'audit.own.read', {
          subjectId: principal.subjectId,
        }),
        services.resource.evaluateCapability(principal, 'audit.export', {
          subjectId: principal.subjectId,
        }),
      ]);

      const paged = filterAndPageAuditEvents(events, filters);
      const ownScope = { type: 'SUBJECT', id: principal.subjectId } as const;
      return rep.header('Cache-Control', 'private, no-store').send({
        scope: ownScope,
        projection: 'OWN',
        canExport: exportDecision.allowed,
        capabilities: buildAuditCapabilities(ownScope, [ownReadDecision, exportDecision]),
        items: paged.items,
        nextCursor: paged.nextCursor,
      });
    }
  );

  server.get<{
    Params: z.infer<typeof ProjectParamsSchema>;
    Querystring: z.infer<typeof ScopedAuditQuerySchema>;
  }>(
    '/api/projects/:projectId/audit',
    {
      preHandler: [authenticate],
      schema: {
        params: ProjectParamsSchema,
        querystring: ScopedAuditQuerySchema,
      },
    },
    async (req, rep) => {
      const { projectId } = req.params;
      const principal = extractPrincipal(req, req.user.id);
      const result = await queryProjectAudit(services, principal, projectId, req.query);
      return rep.header('Cache-Control', 'private, no-store').send(result);
    }
  );

  server.get<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Querystring: z.infer<typeof ScopedAuditQuerySchema>;
  }>(
    '/api/resources/:id/audit',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        querystring: ScopedAuditQuerySchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);
      const result = await queryResourceAudit(services, principal, id, req.query);
      return rep.header('Cache-Control', 'private, no-store').send(result);
    }
  );

  server.post<{ Body: z.infer<typeof AuditExportBodySchema> }>(
    '/api/audit/export',
    {
      preHandler: [authenticate],
      schema: {
        body: AuditExportBodySchema,
      },
    },
    async (req, rep) => {
      const { scopeType, scopeId, format, eventFamily, eventType, decisionCode, correlationId } =
        req.body;
      const principal = extractPrincipal(req, req.user.id);

      let projection: AuditReadRequest['projection'];

      if (scopeType === 'PROJECT') {
        const project = await services.project.getProject(scopeId);
        if (!project) {
          throw new NotFoundError('Project not found');
        }
        const projectView = await services.resource.evaluateCapability(principal, 'project.view', {
          projectId: scopeId,
        });
        if (!projectView.allowed) {
          throw new NotFoundError('Project not found');
        }
        const fullDecision = await services.resource.evaluateCapability(
          principal,
          'audit.full.read',
          { projectId: scopeId }
        );
        projection = fullDecision.allowed ? 'FULL' : 'OPERATIONAL';
      } else if (scopeType === 'RESOURCE') {
        const resource = await services.resource.getResourceMetadata(scopeId);
        if (!resource) {
          throw new NotFoundError('Resource not found');
        }
        const resourceView = await services.resource.evaluateCapability(
          principal,
          'resource.view',
          { resourceId: scopeId }
        );
        if (!resourceView.allowed) {
          throw new NotFoundError('Resource not found');
        }
        const fullDecision = await services.resource.evaluateCapability(
          principal,
          'audit.full.read',
          { resourceId: scopeId }
        );
        projection = fullDecision.allowed ? 'FULL' : 'QUEUE';
      } else {
        if (scopeId !== principal.subjectId) {
          throw new ForbiddenError('Cannot export audit records for another subject.');
        }
        projection = 'OWN';
      }

      // Enforces matching read capability AND audit.export on the exact same scope, and logs AUDIT_EXPORT.
      const authorizedEvents = await readViaAuditService(services, principal, {
        scope: { type: scopeType, id: scopeId },
        projection,
        export: true,
      });

      const filtered = authorizedEvents
        .filter((event) => {
          if (eventFamily && event.eventFamily !== eventFamily) return false;
          if (eventType && event.eventType !== eventType) return false;
          if (decisionCode && event.decisionCode !== decisionCode) return false;
          if (correlationId && event.correlationId !== correlationId) return false;
          return true;
        })
        .sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id);
        })
        .map(toAuditEventDTO);

      rep.header('Cache-Control', 'no-store');

      if (format === 'ndjson') {
        const body = filtered.map((item) => JSON.stringify(item)).join('\n');
        return rep
          .header('Content-Type', 'application/x-ndjson; charset=utf-8')
          .header('Content-Disposition', 'attachment; filename="purrmission-audit-export.ndjson"')
          .send(body.length > 0 ? `${body}\n` : '');
      }

      return rep.send({
        scopeType,
        scopeId,
        projection,
        exportedAt: new Date().toISOString(),
        count: filtered.length,
        items: filtered,
      });
    }
  );
}
