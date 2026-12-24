import type { ApiClient } from './client.js';
import { isApiError } from './client.js';
import type {
  Capability,
  DecisionCode,
  ExactCapabilitySummaryDTO,
  MetadataPage,
  PolicyTarget,
  ProjectMetadataDTO,
  ResourceMetadataDTO,
} from './types.js';
import { hasExactCapability } from '../auth/capabilities.js';

export const TOTP_AUTH_FAMILY_OPTIONS = ['WEB', 'PAWTHY_CLI', 'DISCORD'] as const;
export const TOTP_AUDIENCE_OPTIONS = ['purrmission-web', 'cli', 'purrmission-bot'] as const;

export interface TOTPDelegationPolicyDTO {
  allowDelegation: boolean;
  allowedOperations: readonly 'totp.code.read'[];
  allowedAuthFamilies: readonly string[];
  allowedAudiences: readonly string[];
  maxGrantTtlSeconds: number;
}

export interface TOTPLinkEnvelopeDTO {
  schemaVersion: 1;
  consentId: string;
  resourceId: string;
  initiatingResourceOwnerId: string;
  delegationPolicy: TOTPDelegationPolicyDTO;
  accountOwnerDiscordUserId: string;
  accountVersion: string;
  linkPolicyVersion: string;
  createdAt: string;
}

export interface PersonalTOTPMetadataDTO {
  kind: 'TOTP_ACCOUNT';
  scope: 'PERSONAL';
  id: string;
  accountName: string;
  issuer: string | null;
  accountVersion: string;
  createdAt: string;
  updatedAt: string;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface LinkedTOTPDetailMetadataDTO {
  kind: 'TOTP_ACCOUNT';
  scope: 'LINKED';
  id: string;
  projectId?: string;
  environmentId?: string;
  resourceId: string;
  linked: true;
  accountName: string;
  issuer: string | null;
  accountVersion: string;
  linkVersion: string;
  createdAt: string;
  updatedAt: string;
  delegationEnvelope?: TOTPLinkEnvelopeDTO | null;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface LinkedTOTPExistenceDTO {
  kind: 'TOTP_LINK_STATUS';
  scope: 'LINKED';
  resourceId: string;
  linked: true;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface LinkedTOTPUnlinkedDTO {
  kind: 'TOTP_UNLINKED';
  scope: 'LINKED';
  resourceId: string;
  linked: false;
  capabilities: ExactCapabilitySummaryDTO | null;
}

export type ResourceTotpStateDTO =
  | LinkedTOTPDetailMetadataDTO
  | LinkedTOTPExistenceDTO
  | LinkedTOTPUnlinkedDTO;

export interface CreatePersonalTotpInput {
  accountName: string;
  secret: string;
  issuer?: string;
  backupKey?: string;
}

export interface UpdatePersonalTotpInput {
  accountName?: string;
  issuer?: string | null;
}

export interface TotpCodeRevealDTO {
  code: string;
  remainingSeconds?: number;
  expiresAtUnix?: number;
  periodSeconds?: number;
}

export interface TotpRecoveryRevealDTO {
  recoveryKey: string | null;
}

export interface CreateTotpLinkConsentInput {
  resourceId: string;
  initiatingResourceOwnerId: string;
  delegationPolicy: {
    allowDelegation: boolean;
    allowedOperations?: readonly ['totp.code.read'];
    allowedAuthFamilies?: readonly string[];
    allowedAudiences?: readonly string[];
    maxGrantTtlSeconds?: number;
  };
}

export interface TotpLinkConsentDTO {
  id: string;
  accountId: string;
  resourceId: string;
  ownerDiscordUserId?: string;
  initiatingResourceOwnerId: string;
  accountVersion: string;
  linkPolicyVersion: string;
  delegationPolicy: TOTPDelegationPolicyDTO;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface CreateTotpDelegationConsentInput {
  requesterId: string;
  operation: 'totp.code.read';
  authFamily: string;
  audience: string;
}

export interface TotpDelegationConsentDTO {
  id: string;
  resourceId: string;
  totpAccountId: string;
  operation: string;
  requesterId: string;
  authFamily: string;
  audience: string;
  accountVersion: string;
  linkVersion: string;
  maxGrantExpiresAt: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface LinkResourceTotpInput {
  totpAccountId: string;
  consentId: string;
}

export interface RevealResourceTotpInput {
  grantId?: string;
  consentId?: string;
}

export interface CreateTotpAccessRequestInput {
  resourceId: string;
  reason?: string;
}

export interface CreatedAccessRequestDTO {
  requestId: string;
  status: string;
  resourceId: string;
  expiresAt: string;
}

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

export interface WebSessionInventoryItemDTO {
  id: string;
  discordUserId: string;
  createdAt: string;
  lastSeenAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  recentAuthAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  deviceLabel: string | null;
  current: boolean;
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface WebSessionsResponseDTO {
  items: readonly WebSessionInventoryItemDTO[];
  capabilities?: ExactCapabilitySummaryDTO;
}

/**
 * Strictly sanitized Pawthy CLI token inventory record.
 * Never holds plaintext, prefix, digest, digestKeyId, or hash material.
 */
export interface CliTokenMetadataDTO {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface CliTokensResponseDTO {
  items: readonly CliTokenMetadataDTO[];
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface RotateCliTokenResponseDTO {
  plaintext: string;
  credential: CliTokenMetadataDTO;
}

export interface ParsedOtpauthUriFields {
  accountName: string;
  issuer: string;
  secret: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asExactCapabilitySummary(value: unknown): ExactCapabilitySummaryDTO | undefined {
  if (!isRecord(value)) return undefined;
  if (!isRecord(value.target) || !Array.isArray(value.decisions)) return undefined;
  return value as unknown as ExactCapabilitySummaryDTO;
}

/**
 * Strips every sensitive or unrecognized field from a CLI credential record,
 * keeping strictly non-secret inventory metadata (id, name, timestamps, revocation).
 */
export function sanitizeCliTokenMetadata(raw: unknown): CliTokenMetadataDTO | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  const createdAt = asNonEmptyString(raw.createdAt);
  if (!id || !createdAt) return null;

  const name = asNonEmptyString(raw.name) ?? 'Pawthy CLI token';
  const capabilities = asExactCapabilitySummary(raw.capabilities);

  return {
    id,
    name,
    createdAt,
    expiresAt: asNullableString(raw.expiresAt),
    lastUsedAt: asNullableString(raw.lastUsedAt),
    revokedAt: asNullableString(raw.revokedAt),
    revokedReason: asNullableString(raw.revokedReason),
    ...(capabilities ? { capabilities } : {}),
  };
}

export function sanitizeCliTokenList(raw: unknown): CliTokenMetadataDTO[] {
  const candidates = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.items)
      ? raw.items
      : [];
  const sanitized: CliTokenMetadataDTO[] = [];
  for (const item of candidates) {
    const clean = sanitizeCliTokenMetadata(item);
    if (clean) {
      sanitized.push(clean);
    }
  }
  return sanitized;
}

/**
 * Parses an otpauth://totp/... URI purely in memory so the user can populate
 * the Create Personal TOTP form without copying individual query parameters.
 */
export function parseOtpauthUriInput(rawUri: string): ParsedOtpauthUriFields | null {
  const trimmed = rawUri.trim();
  if (!trimmed.toLowerCase().startsWith('otpauth://')) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'otpauth:' || parsed.hostname.toLowerCase() !== 'totp') {
    return null;
  }

  const secret = parsed.searchParams.get('secret')?.replace(/\s+/g, '') ?? '';
  if (!secret) return null;

  const rawLabel = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const queryIssuer = parsed.searchParams.get('issuer')?.trim() ?? '';

  let accountName = rawLabel.trim();
  let issuer = queryIssuer;

  if (!issuer && accountName.includes(':')) {
    const colonIndex = accountName.indexOf(':');
    const prefix = accountName.slice(0, colonIndex).trim();
    const rest = accountName.slice(colonIndex + 1).trim();
    if (prefix && rest) {
      issuer = prefix;
      accountName = rest;
    }
  }

  if (!accountName) return null;

  return {
    accountName,
    issuer,
    secret,
  };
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

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Not recorded';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(parsed));
}

export function isTimestampExpired(iso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return false;
  return parsed <= nowMs;
}

/**
 * Builds a subject-bound capability summary ONLY for legacy self-inventory endpoints
 * (/api/auth/sessions, /api/auth/credentials) that return raw arrays without an
 * embedded ExactCapabilitySummaryDTO after server-side subject authorization.
 */
export function buildSelfSubjectFallbackSummary(
  subjectId: string,
  capabilities: readonly Capability[]
): ExactCapabilitySummaryDTO {
  return {
    target: { type: 'SUBJECT', id: subjectId },
    decisions: capabilities.map((capability) => ({
      capability,
      allowed: true,
      decisionCode: 'ALLOW',
      reasonCode: 'AUTHENTICATED_SUBJECT',
      authoritySources: ['AUTHENTICATED_SUBJECT'],
      safeExplanation: 'Authorized for your authenticated account.',
    })),
  };
}

// -----------------------------------------------------------------------------
// Personal TOTP API
// -----------------------------------------------------------------------------

export async function listPersonalTotpAccounts(
  api: ApiClient,
  params: { limit?: number; cursor?: string; filter?: string } = {},
  signal?: AbortSignal
): Promise<MetadataPage<PersonalTOTPMetadataDTO>> {
  const search = new URLSearchParams();
  if (params.limit) search.set('limit', String(params.limit));
  if (params.cursor) search.set('cursor', params.cursor);
  if (params.filter?.trim()) search.set('filter', params.filter.trim());
  const qs = search.toString();
  const raw = await api.get<unknown>(`/api/totp${qs ? `?${qs}` : ''}`, { signal });
  if (Array.isArray(raw)) {
    return { items: raw as PersonalTOTPMetadataDTO[], nextCursor: null };
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    return {
      items: raw.items as PersonalTOTPMetadataDTO[],
      nextCursor: asNullableString(raw.nextCursor),
    };
  }
  return { items: [], nextCursor: null };
}

export function createPersonalTotpAccount(
  api: ApiClient,
  input: CreatePersonalTotpInput
): Promise<PersonalTOTPMetadataDTO> {
  const payload: Record<string, string> = {
    accountName: input.accountName.trim(),
    secret: input.secret.replace(/\s+/g, ''),
  };
  if (input.issuer && input.issuer.trim().length > 0) {
    payload.issuer = input.issuer.trim();
  }
  if (input.backupKey && input.backupKey.trim().length > 0) {
    payload.backupKey = input.backupKey.trim();
  }
  return api.post<PersonalTOTPMetadataDTO>('/api/totp', payload);
}

export function getPersonalTotpAccount(
  api: ApiClient,
  accountId: string,
  signal?: AbortSignal
): Promise<PersonalTOTPMetadataDTO> {
  return api.get<PersonalTOTPMetadataDTO>(`/api/totp/${encodeURIComponent(accountId)}`, { signal });
}

export function updatePersonalTotpAccount(
  api: ApiClient,
  accountId: string,
  input: UpdatePersonalTotpInput
): Promise<PersonalTOTPMetadataDTO> {
  return api.patch<PersonalTOTPMetadataDTO>(`/api/totp/${encodeURIComponent(accountId)}`, input);
}

export function deletePersonalTotpAccount(api: ApiClient, accountId: string): Promise<void> {
  return api.delete<void>(`/api/totp/${encodeURIComponent(accountId)}`);
}

export function revealPersonalTotpCode(
  api: ApiClient,
  accountId: string
): Promise<TotpCodeRevealDTO> {
  return api.post<TotpCodeRevealDTO>(`/api/totp/${encodeURIComponent(accountId)}/code`);
}

export function revealPersonalTotpRecoveryKey(
  api: ApiClient,
  accountId: string
): Promise<TotpRecoveryRevealDTO> {
  return api.post<TotpRecoveryRevealDTO>(`/api/totp/${encodeURIComponent(accountId)}/recovery`);
}

export function createTotpLinkConsent(
  api: ApiClient,
  accountId: string,
  input: CreateTotpLinkConsentInput
): Promise<TotpLinkConsentDTO> {
  return api.post<TotpLinkConsentDTO>(
    `/api/totp/${encodeURIComponent(accountId)}/link-consents`,
    input
  );
}

// -----------------------------------------------------------------------------
// Linked Resource 2FA API
// -----------------------------------------------------------------------------

export async function getResourceTotp(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<ResourceTotpStateDTO> {
  const encodedId = encodeURIComponent(resourceId);
  try {
    const raw = await api.get<unknown>(`/api/resources/${encodedId}/2fa`, { signal });
    if (isRecord(raw) && raw.linked === false) {
      return {
        kind: 'TOTP_UNLINKED',
        scope: 'LINKED',
        resourceId,
        linked: false,
        capabilities: asExactCapabilitySummary(raw.capabilities) ?? null,
      };
    }
    if (isRecord(raw) && raw.kind === 'TOTP_ACCOUNT') {
      return raw as unknown as LinkedTOTPDetailMetadataDTO;
    }
    if (isRecord(raw) && raw.kind === 'TOTP_LINK_STATUS') {
      return raw as unknown as LinkedTOTPExistenceDTO;
    }
    if (isRecord(raw) && raw.linked === true) {
      return {
        kind: 'TOTP_LINK_STATUS',
        scope: 'LINKED',
        resourceId,
        linked: true,
        capabilities: asExactCapabilitySummary(raw.capabilities) ?? {
          target: { type: 'RESOURCE', id: resourceId },
          decisions: [],
        },
      };
    }
    return {
      kind: 'TOTP_UNLINKED',
      scope: 'LINKED',
      resourceId,
      linked: false,
      capabilities: isRecord(raw) ? (asExactCapabilitySummary(raw.capabilities) ?? null) : null,
    };
  } catch (error: unknown) {
    // Distinguish unlinked resource (resource exists, no TOTP linked) from hidden/404 resource.
    if (isApiError(error) && error.isNotFound) {
      const resource = await api.get<ResourceMetadataDTO>(`/api/resources/${encodedId}`, {
        signal,
      });
      return {
        kind: 'TOTP_UNLINKED',
        scope: 'LINKED',
        resourceId: resource.id,
        linked: false,
        capabilities: resource.capabilities ?? null,
      };
    }
    throw error;
  }
}

export function revealResourceTotpCode(
  api: ApiClient,
  resourceId: string,
  input?: RevealResourceTotpInput
): Promise<TotpCodeRevealDTO> {
  const body: Record<string, string> = {};
  if (input?.grantId?.trim()) body.grantId = input.grantId.trim();
  if (input?.consentId?.trim()) body.consentId = input.consentId.trim();
  return api.post<TotpCodeRevealDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/2fa/code`,
    Object.keys(body).length > 0 ? body : undefined
  );
}

export function requestResourceTotpAccess(
  api: ApiClient,
  input: CreateTotpAccessRequestInput
): Promise<CreatedAccessRequestDTO> {
  const payload: Record<string, string> = {
    resourceId: input.resourceId,
    action: 'totp.code.read',
  };
  if (input.reason && input.reason.trim().length > 0) {
    payload.reason = input.reason.trim();
  }
  return api.post<CreatedAccessRequestDTO>('/api/requests', payload);
}

export function linkResourceTotp(
  api: ApiClient,
  resourceId: string,
  input: LinkResourceTotpInput
): Promise<{ success: boolean }> {
  return api.post<{ success: boolean }>(
    `/api/resources/${encodeURIComponent(resourceId)}/2fa/link`,
    {
      totpAccountId: input.totpAccountId.trim(),
      consentId: input.consentId.trim(),
    }
  );
}

export function unlinkResourceTotp(api: ApiClient, resourceId: string): Promise<void> {
  return api.delete<void>(`/api/resources/${encodeURIComponent(resourceId)}/2fa/link`);
}

export function createResourceTotpDelegationConsent(
  api: ApiClient,
  resourceId: string,
  input: CreateTotpDelegationConsentInput
): Promise<TotpDelegationConsentDTO> {
  return api.post<TotpDelegationConsentDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/2fa/delegation-consents`,
    input
  );
}

// -----------------------------------------------------------------------------
// Audit Explorer API
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// Account Sessions & Pawthy CLI Tokens API
// -----------------------------------------------------------------------------

export async function listOwnSessions(
  api: ApiClient,
  signal?: AbortSignal
): Promise<WebSessionsResponseDTO> {
  const raw = await api.get<unknown>('/api/auth/sessions', { signal });
  if (Array.isArray(raw)) {
    return { items: raw as WebSessionInventoryItemDTO[] };
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    return {
      items: raw.items as WebSessionInventoryItemDTO[],
      capabilities: asExactCapabilitySummary(raw.capabilities),
    };
  }
  return { items: [] };
}

export function revokeOwnSession(api: ApiClient, sessionId: string): Promise<void> {
  return api.delete<void>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`);
}

export async function listOwnCliTokens(
  api: ApiClient,
  signal?: AbortSignal
): Promise<CliTokensResponseDTO> {
  const raw = await api.get<unknown>('/api/auth/credentials', { signal });
  const items = sanitizeCliTokenList(raw);
  const capabilities = isRecord(raw) ? asExactCapabilitySummary(raw.capabilities) : undefined;
  return {
    items,
    ...(capabilities ? { capabilities } : {}),
  };
}

export async function rotateOwnCliToken(
  api: ApiClient,
  credentialId: string
): Promise<RotateCliTokenResponseDTO> {
  const raw = await api.post<unknown>(
    `/api/auth/credentials/${encodeURIComponent(credentialId)}/rotate`
  );
  if (!isRecord(raw) || typeof raw.plaintext !== 'string' || raw.plaintext.length === 0) {
    throw new Error('Unexpected rotation response from server.');
  }
  const credential = sanitizeCliTokenMetadata(raw.credential);
  if (!credential) {
    throw new Error('Rotated credential metadata was missing.');
  }
  return {
    plaintext: raw.plaintext,
    credential,
  };
}

export function revokeOwnCliToken(api: ApiClient, credentialId: string): Promise<void> {
  return api.delete<void>(`/api/auth/credentials/${encodeURIComponent(credentialId)}`);
}
