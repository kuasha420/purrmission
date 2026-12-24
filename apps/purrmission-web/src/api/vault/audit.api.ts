import type { ApiClient } from '../client.js';
import { isRecord } from '../client.js';
import type {
  Capability,
  DecisionCode,
  ExactCapabilitySummaryDTO,
  PolicyTarget,
  ProjectMetadataDTO,
  ResourceMetadataDTO,
} from '../types.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { asExactCapabilitySummary, asNonEmptyString, asNullableString } from './shared.js';

export type AuditScopeKind = 'own' | 'project' | 'resource';

export type AuditEventFamily =
  | 'AUTHENTICATION'
  | 'PROJECT_MEMBERSHIP'
  | 'RESOURCE_CONFIGURATION'
  | 'AUTHORIZATION'
  | 'SECRET_LIFECYCLE'
  | 'TOTP_LIFECYCLE'
  | 'REQUEST_GRANT_LIFECYCLE'
  | 'DELIVERY'
  | 'AUDIT_ACCESS'
  | 'LEGACY';

export interface AuditEventDTO {
  id: string;
  schemaVersion?: number;
  eventFamily: AuditEventFamily | string;
  eventType: string;
  surface: string;
  operation: string;
  outcomeCode: string;
  capability?: Capability | string | null;
  decisionCode: DecisionCode | string;
  reasonCode: string;
  targetType: string;
  targetId?: string | null;
  authoritySources?: readonly string[];
  actorType?: string;
  principalId?: string;
  actorId?: string | null;
  authKind?: string | null;
  resolverType?: string | null;
  resolverId?: string | null;
  resourceId?: string | null;
  projectId?: string | null;
  environmentId?: string | null;
  requestId?: string | null;
  grantId?: string | null;
  correlationId?: string | null;
  causationId?: string | null;
  statusCode?: number | null;
  durationMs?: number | null;
  retentionClass?: string;
  payload?: Record<string, unknown> | null;
  createdAt: string;
}

export interface AuditPageDTO {
  items: readonly AuditEventDTO[];
  nextCursor: string | null;
  projection?: string;
  capabilities?: ExactCapabilitySummaryDTO | null;
}

export interface AuditQueryParams {
  scope?: AuditScopeKind;
  projectId?: string;
  resourceId?: string;
  eventFamily?: string;
  eventType?: string;
  decisionCode?: string;
  correlationId?: string;
  limit?: number;
  cursor?: string;
}

export interface AuditExportRequest {
  scopeType: 'PROJECT' | 'RESOURCE' | 'SUBJECT';
  scopeId: string;
  format: 'json' | 'ndjson';
  eventFamily?: string;
  decisionCode?: string;
  correlationId?: string;
}

export function buildAuditQueryString(params: AuditQueryParams): string {
  const search = new URLSearchParams();
  if (params.scope) search.set('scope', params.scope);
  if (params.projectId) search.set('projectId', params.projectId.trim());
  if (params.resourceId) search.set('resourceId', params.resourceId.trim());
  if (params.eventFamily) search.set('eventFamily', params.eventFamily.trim());
  if (params.eventType) search.set('eventType', params.eventType.trim());
  if (params.decisionCode) search.set('decisionCode', params.decisionCode.trim());
  if (params.correlationId) search.set('correlationId', params.correlationId.trim());
  if (typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0) {
    search.set('limit', String(Math.floor(params.limit)));
  }
  if (params.cursor) search.set('cursor', params.cursor);
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

export function resolveAuditScopeTarget(
  scope: AuditScopeKind,
  scopeId: string | null | undefined,
  subjectId: string | null | undefined
): PolicyTarget | null {
  if (scope === 'own') {
    return subjectId ? { type: 'SUBJECT', id: subjectId } : null;
  }
  const normalizedId = scopeId?.trim() ?? '';
  if (!normalizedId) return null;
  if (scope === 'project') {
    return { type: 'PROJECT', id: normalizedId };
  }
  return { type: 'RESOURCE', id: normalizedId };
}

export function canExportAuditScope(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  target: PolicyTarget | null
): boolean {
  if (!summary || !target) return false;
  return hasExactCapability(summary, 'audit.export', target);
}

function synthesizeAuditExportCapability(
  raw: Record<string, unknown>
): ExactCapabilitySummaryDTO | null {
  if (typeof raw.canExport !== 'boolean' || !isRecord(raw.scope)) {
    return null;
  }
  const scopeType = raw.scope.type;
  const scopeId = asNonEmptyString(raw.scope.id);
  if (
    !scopeId ||
    (scopeType !== 'PROJECT' && scopeType !== 'RESOURCE' && scopeType !== 'SUBJECT')
  ) {
    return null;
  }
  return {
    target: { type: scopeType, id: scopeId },
    decisions: [
      {
        capability: 'audit.export',
        allowed: raw.canExport,
        decisionCode: raw.canExport ? 'ALLOW' : 'DENY',
        reasonCode: raw.canExport ? 'OWNER' : 'NO_ROLE',
        authoritySources: raw.canExport ? ['AUTHENTICATED_SUBJECT'] : [],
        safeExplanation: raw.canExport
          ? 'Authorized to export audit events for this scope.'
          : 'Audit export is not authorized for this scope.',
      },
    ],
  };
}

function normalizeAuditPage(raw: unknown): AuditPageDTO {
  if (Array.isArray(raw)) {
    return {
      items: raw as AuditEventDTO[],
      nextCursor: null,
      capabilities: null,
    };
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    const capabilities =
      asExactCapabilitySummary(raw.capabilities) ?? synthesizeAuditExportCapability(raw);
    return {
      items: raw.items as AuditEventDTO[],
      nextCursor: asNullableString(raw.nextCursor),
      projection: asNonEmptyString(raw.projection) ?? undefined,
      capabilities,
    };
  }
  return { items: [], nextCursor: null, capabilities: null };
}

export async function queryAuditLogs(
  api: ApiClient,
  params: AuditQueryParams,
  signal?: AbortSignal
): Promise<AuditPageDTO> {
  const qs = buildAuditQueryString(params);
  const raw = await api.get<unknown>(`/api/audit${qs}`, { signal });
  return normalizeAuditPage(raw);
}

export async function queryResourceAuditLogs(
  api: ApiClient,
  resourceId: string,
  params: Omit<AuditQueryParams, 'scope' | 'projectId' | 'resourceId'>,
  signal?: AbortSignal
): Promise<AuditPageDTO> {
  const qs = buildAuditQueryString(params);
  const raw = await api.get<unknown>(
    `/api/resources/${encodeURIComponent(resourceId)}/audit${qs}`,
    {
      signal,
    }
  );
  return normalizeAuditPage(raw);
}

export async function exportAuditLogs(
  api: ApiClient,
  input: AuditExportRequest
): Promise<{ content: string; contentType: string; filename: string }> {
  const body: Record<string, string> = {
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    format: input.format,
  };
  if (input.eventFamily) body.eventFamily = input.eventFamily;
  if (input.decisionCode) body.decisionCode = input.decisionCode;
  if (input.correlationId) body.correlationId = input.correlationId;

  const data = await api.post<unknown>('/api/audit/export', body);
  const extension = input.format === 'ndjson' ? 'ndjson' : 'json';
  const contentType =
    input.format === 'ndjson'
      ? 'application/x-ndjson;charset=utf-8'
      : 'application/json;charset=utf-8';
  const filename = `purrmission-audit-${input.scopeType.toLowerCase()}-${input.scopeId}.${extension}`;

  if (typeof data === 'string') {
    return { content: data, contentType, filename };
  }
  if (input.format === 'ndjson') {
    const items =
      isRecord(data) && Array.isArray(data.items)
        ? data.items
        : Array.isArray(data)
          ? data
          : [data];
    const ndjson = items.map((entry) => JSON.stringify(entry)).join('\n');
    return { content: ndjson, contentType, filename };
  }
  return {
    content: JSON.stringify(data ?? { items: [] }, null, 2),
    contentType,
    filename,
  };
}

export async function listAccessibleProjectsForAudit(
  api: ApiClient,
  signal?: AbortSignal
): Promise<readonly ProjectMetadataDTO[]> {
  const raw = await api.get<unknown>('/api/projects', { signal });
  if (Array.isArray(raw)) {
    return raw as ProjectMetadataDTO[];
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    return raw.items as ProjectMetadataDTO[];
  }
  return [];
}

export async function listAccessibleResourcesForAudit(
  api: ApiClient,
  signal?: AbortSignal
): Promise<readonly ResourceMetadataDTO[]> {
  const raw = await api.get<unknown>('/api/resources', { signal });
  if (Array.isArray(raw)) {
    return raw as ResourceMetadataDTO[];
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    return raw.items as ResourceMetadataDTO[];
  }
  return [];
}
