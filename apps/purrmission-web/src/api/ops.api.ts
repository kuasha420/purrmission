import { ApiClient, isApiError } from './client.js';
import type {
  ApprovalStatus,
  ExactCapabilitySummaryDTO,
  MetadataPage,
  SecretMetadataDTO,
} from './types.js';

export type ApprovalRequestTargetDTO =
  | {
      kind: 'SECRET';
      resourceId: string;
      targetKey: string;
      targetVersion: string;
    }
  | {
      kind: 'SECRET_BUNDLE';
      resourceId: string;
      canonicalKeySet: readonly string[];
      canonicalKeyDigest: string;
      targetVersion: string;
    }
  | {
      kind: 'RESOURCE';
      resourceId: string;
      targetVersion: string;
    }
  | {
      kind: 'TOTP_ACCOUNT';
      resourceId: string;
      totpAccountId: string;
      targetVersion: string;
    };

export interface ApprovalGrantMetadataDTO {
  id: string;
  requestId: string;
  expiresAt: string;
  consumedAt: string | null;
  revokedAt: string | null;
}

export interface ApprovalRequestDTO {
  kind?: 'APPROVAL_REQUEST';
  id: string;
  projectId?: string;
  environmentId?: string;
  resourceId: string;
  requesterId?: string;
  status: ApprovalStatus;
  action: 'secret.value.read' | 'totp.code.read' | 'resource.view' | string;
  target: ApprovalRequestTargetDTO;
  grant: ApprovalGrantMetadataDTO | null;
  policyVersion: string;
  reason?: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface RequestDetailDTO {
  requestId: string;
  resourceId: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  grantId: string | null;
}

export type GrantRedemptionResult =
  | {
      kind: 'secrets';
      secrets: Record<string, string>;
    }
  | {
      kind: 'field';
      name: string;
      value: string;
    }
  | {
      kind: 'totp';
      code: string;
      remainingSeconds?: number;
    };

export interface ProjectRecordDTO {
  kind?: 'PROJECT';
  id: string;
  name: string;
  description: string | null;
  ownerId?: string;
  policyVersion?: string;
  createdAt: string;
  updatedAt: string;
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface EnvironmentRecordDTO {
  kind?: 'ENVIRONMENT';
  id: string;
  projectId: string;
  resourceId?: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  capabilities?: ExactCapabilitySummaryDTO;
}

export type ProjectMemberRole = 'WRITER' | 'READER';

export interface ProjectMemberDTO {
  id?: string;
  projectId: string;
  userId: string;
  role: ProjectMemberRole;
  addedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProjectMembersListResult {
  members: readonly ProjectMemberDTO[];
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface EnvironmentSecretsRevealInput {
  keys?: readonly string[];
  grantId?: string;
  requestApproval?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

export type EnvironmentSecretsRevealResult =
  | {
      status: 'revealed';
      secrets: Record<string, string>;
    }
  | {
      status: 'pending';
      requestId: string;
      expiresAt: string;
      keys: readonly string[];
    }
  | {
      status: 'denied';
      approvalAvailable: boolean;
      message: string;
    };

export interface ResourceRecordDTO {
  kind?: 'RESOURCE';
  id: string;
  projectId?: string;
  environmentId?: string;
  name: string;
  mode: string;
  version?: string;
  createdAt: string;
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface ResourceCredentialDTO {
  id: string;
  type: 'RESOURCE_API_KEY' | 'SERVICE_CREDENTIAL' | 'PAWTHY_TOKEN' | string;
  subjectId?: string;
  name: string;
  prefix?: string;
  scopes: readonly string[];
  audience?: string;
  targetType?: string;
  targetId?: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedReason?: string | null;
  lastUsedAt: string | null;
  version?: string;
}

export interface MintedCredentialDTO {
  plaintext: string;
  credential: ResourceCredentialDTO;
}

export interface CreateResourceResultDTO {
  resource: ResourceRecordDTO;
  plaintextApiKey: string;
  credential?: ResourceCredentialDTO;
}

export interface ResourceGuardianDTO {
  id?: string;
  resourceId?: string;
  discordUserId: string;
  role: 'OWNER' | 'GUARDIAN';
  createdAt?: string;
}

export type ResourceGuardiansResponseDTO =
  | {
      scope: 'FULL';
      mode: string;
      guardians: readonly ResourceGuardianDTO[];
      capabilities?: ExactCapabilitySummaryDTO;
    }
  | {
      scope: 'SELF';
      mode: string;
      selfAssignment: ResourceGuardianDTO | null;
      capabilities?: ExactCapabilitySummaryDTO;
    };

export type CallbackDestinationStatus = 'PENDING_VERIFICATION' | 'ACTIVE' | 'DISABLED';

export interface CallbackDestinationDTO {
  id: string;
  resourceId: string;
  url: string;
  status: CallbackDestinationStatus;
  verifiedAt?: string | null;
  verificationToken?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface ResourceFieldMetadataDTO {
  id: string;
  resourceId: string;
  key: string;
  version: string;
  createdAt?: string;
  updatedAt?: string;
  capabilities?: ExactCapabilitySummaryDTO;
}

export type ResourceFieldRevealResult =
  | {
      status: 'revealed';
      name: string;
      value: string;
    }
  | {
      status: 'denied';
      approvalAvailable: boolean;
      message: string;
    };

export type ResourceServiceScope =
  | 'resource.view'
  | 'secret.metadata.read'
  | 'secret.value.read'
  | 'secret.write'
  | 'secret.delete'
  | 'totp.metadata.read'
  | 'request.create'
  | 'request.view-own'
  | 'request.cancel-own';

export const RESOURCE_SERVICE_SCOPES: readonly ResourceServiceScope[] = [
  'resource.view',
  'secret.metadata.read',
  'secret.value.read',
  'secret.write',
  'secret.delete',
  'totp.metadata.read',
  'request.create',
  'request.view-own',
  'request.cancel-own',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeIsoDate(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return '';
}

function normalizeCollection<T>(raw: unknown): MetadataPage<T> & {
  capabilities?: ExactCapabilitySummaryDTO;
} {
  if (Array.isArray(raw)) {
    return { items: raw as T[], nextCursor: null };
  }
  if (isRecord(raw) && Array.isArray(raw.items)) {
    return {
      items: raw.items as T[],
      nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
      capabilities: isRecord(raw.capabilities)
        ? (raw.capabilities as unknown as ExactCapabilitySummaryDTO)
        : undefined,
    };
  }
  return { items: [], nextCursor: null };
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && String(value).length > 0) {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

// ---------------------------------------------------------------------------
// Payload Shapers (exported for unit tests)
// ---------------------------------------------------------------------------

export function buildDecideRequestPayload(
  decision: 'APPROVE' | 'DENY',
  consentId?: string
): { decision: 'APPROVE' | 'DENY'; consentId?: string } {
  const trimmedConsent = consentId?.trim();
  if (decision === 'APPROVE' && trimmedConsent) {
    return { decision, consentId: trimmedConsent };
  }
  return { decision };
}

export function buildRevealSecretsPayload(
  input: EnvironmentSecretsRevealInput
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (input.keys && input.keys.length > 0) {
    const cleaned = input.keys.map((key) => key.trim()).filter((key) => key.length > 0);
    if (cleaned.length > 0) {
      payload.keys = cleaned;
    }
  }
  if (input.grantId && input.grantId.trim().length > 0) {
    payload.grantId = input.grantId.trim();
  }
  if (input.requestApproval === true) {
    payload.requestApproval = true;
  }
  if (input.reason && input.reason.trim().length > 0) {
    payload.reason = input.reason.trim();
  }
  if (input.idempotencyKey && input.idempotencyKey.trim().length > 0) {
    payload.idempotencyKey = input.idempotencyKey.trim();
  }
  return payload;
}

export function buildCreateAccessRequestPayload(input: {
  resourceId: string;
  action: 'secret.value.read' | 'totp.code.read';
  targetKey?: string;
  canonicalKeys?: readonly string[];
  reason?: string;
  idempotencyKey?: string;
  expiresInMs?: number;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    resourceId: input.resourceId.trim(),
    action: input.action,
  };
  if (input.targetKey && input.targetKey.trim().length > 0) {
    payload.targetKey = input.targetKey.trim();
  }
  if (input.canonicalKeys && input.canonicalKeys.length > 0) {
    const cleaned = input.canonicalKeys.map((k) => k.trim()).filter((k) => k.length > 0);
    if (cleaned.length > 0) {
      payload.canonicalKeys = cleaned;
    }
  }
  if (input.reason && input.reason.trim().length > 0) {
    payload.reason = input.reason.trim();
  }
  if (input.idempotencyKey && input.idempotencyKey.trim().length > 0) {
    payload.idempotencyKey = input.idempotencyKey.trim();
  }
  if (typeof input.expiresInMs === 'number' && Number.isFinite(input.expiresInMs)) {
    payload.expiresInMs = Math.round(input.expiresInMs);
  }
  return payload;
}

export function buildMintServiceCredentialPayload(input: {
  serviceName: string;
  name: string;
  scopes: readonly ResourceServiceScope[];
  expiresInSeconds?: number;
}): {
  serviceName: string;
  name: string;
  scopes: ResourceServiceScope[];
  expiresInSeconds?: number;
} {
  const payload: {
    serviceName: string;
    name: string;
    scopes: ResourceServiceScope[];
    expiresInSeconds?: number;
  } = {
    serviceName: input.serviceName.trim(),
    name: input.name.trim(),
    scopes: [...input.scopes],
  };
  if (
    typeof input.expiresInSeconds === 'number' &&
    Number.isFinite(input.expiresInSeconds) &&
    input.expiresInSeconds >= 60
  ) {
    payload.expiresInSeconds = Math.round(input.expiresInSeconds);
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Approvals & Requests API
// ---------------------------------------------------------------------------

export async function listRequests(
  api: ApiClient,
  options: {
    scope: 'queue' | 'own' | 'all';
    status?: ApprovalStatus;
    resourceId?: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }
): Promise<MetadataPage<ApprovalRequestDTO>> {
  const query = buildQuery({
    scope: options.scope,
    status: options.status,
    resourceId: options.resourceId,
    cursor: options.cursor,
    limit: options.limit,
  });
  const raw = await api.get<unknown>(`/api/requests${query}`, {
    signal: options.signal,
    cacheKey: `requests:${options.scope}:${options.status ?? 'all'}:${options.cursor ?? ''}`,
  });
  return normalizeCollection<ApprovalRequestDTO>(raw);
}

export async function getRequestDetail(
  api: ApiClient,
  requestId: string,
  signal?: AbortSignal
): Promise<RequestDetailDTO> {
  return api.get<RequestDetailDTO>(`/api/requests/${encodeURIComponent(requestId)}`, { signal });
}

export async function decideRequest(
  api: ApiClient,
  requestId: string,
  decision: 'APPROVE' | 'DENY',
  consentId?: string
): Promise<{ success: boolean; status: ApprovalStatus }> {
  return api.post<{ success: boolean; status: ApprovalStatus }>(
    `/api/requests/${encodeURIComponent(requestId)}/decide`,
    buildDecideRequestPayload(decision, consentId)
  );
}

export async function cancelRequest(
  api: ApiClient,
  requestId: string
): Promise<{ success: boolean; status: ApprovalStatus }> {
  return api.post<{ success: boolean; status: ApprovalStatus }>(
    `/api/requests/${encodeURIComponent(requestId)}/cancel`
  );
}

export async function createAccessRequest(
  api: ApiClient,
  input: {
    resourceId: string;
    action: 'secret.value.read' | 'totp.code.read';
    targetKey?: string;
    canonicalKeys?: readonly string[];
    reason?: string;
    idempotencyKey?: string;
    expiresInMs?: number;
  }
): Promise<{
  requestId: string;
  status: ApprovalStatus;
  resourceId: string;
  expiresAt: string;
}> {
  return api.post('/api/requests', buildCreateAccessRequestPayload(input));
}

export async function redeemApprovedGrant(
  api: ApiClient,
  request: ApprovalRequestDTO
): Promise<GrantRedemptionResult> {
  let grantId = request.grant?.id ?? null;
  if (!grantId) {
    const detail = await getRequestDetail(api, request.id);
    grantId = detail.grantId;
  }
  if (!grantId) {
    throw new Error('No active approval grant is available for this request.');
  }

  const { target } = request;
  if (target.kind === 'SECRET_BUNDLE' && request.projectId && request.environmentId) {
    const response = await api.post<{ secrets: Record<string, string> }>(
      `/api/projects/${encodeURIComponent(request.projectId)}/environments/${encodeURIComponent(request.environmentId)}/secrets/reveal`,
      buildRevealSecretsPayload({
        keys: target.canonicalKeySet,
        grantId,
      })
    );
    return {
      kind: 'secrets',
      secrets: response.secrets ?? {},
    };
  }

  if (target.kind === 'SECRET') {
    const response = await api.post<{ name: string; value: string }>(
      `/api/resources/${encodeURIComponent(target.resourceId)}/fields/reveal`,
      {
        name: target.targetKey,
        grantId,
      }
    );
    return {
      kind: 'field',
      name: response.name,
      value: response.value,
    };
  }

  if (target.kind === 'TOTP_ACCOUNT') {
    const response = await api.post<{ code: string; remainingSeconds?: number }>(
      `/api/resources/${encodeURIComponent(target.resourceId)}/2fa/code`,
      { grantId }
    );
    return {
      kind: 'totp',
      code: response.code,
      remainingSeconds: response.remainingSeconds,
    };
  }

  if (target.kind === 'SECRET_BUNDLE') {
    const resolvedSecrets: Record<string, string> = {};
    for (const key of target.canonicalKeySet) {
      const response = await api.post<{ name: string; value: string }>(
        `/api/resources/${encodeURIComponent(target.resourceId)}/fields/reveal`,
        {
          name: key,
          grantId,
        }
      );
      resolvedSecrets[response.name] = response.value;
    }
    return {
      kind: 'secrets',
      secrets: resolvedSecrets,
    };
  }

  throw new Error('This approved request does not map to a redeemable secret or TOTP target.');
}

// ---------------------------------------------------------------------------
// Projects, Members, Environments & Environment Secrets API
// ---------------------------------------------------------------------------

export async function listProjects(
  api: ApiClient,
  signal?: AbortSignal
): Promise<MetadataPage<ProjectRecordDTO> & { capabilities?: ExactCapabilitySummaryDTO }> {
  const raw = await api.get<unknown>('/api/projects', {
    signal,
    cacheKey: 'projects:list',
  });
  return normalizeCollection<ProjectRecordDTO>(raw);
}

export async function createProject(
  api: ApiClient,
  input: { name: string; description?: string | null }
): Promise<ProjectRecordDTO> {
  const body: { name: string; description?: string | null } = {
    name: input.name.trim(),
  };
  const trimmedDescription = input.description?.trim();
  if (trimmedDescription) {
    body.description = trimmedDescription;
  }
  return api.post<ProjectRecordDTO>('/api/projects', body);
}

export async function getProject(
  api: ApiClient,
  projectId: string,
  signal?: AbortSignal
): Promise<ProjectRecordDTO> {
  return api.get<ProjectRecordDTO>(`/api/projects/${encodeURIComponent(projectId)}`, {
    signal,
    cacheKey: `project:${projectId}`,
  });
}

export async function updateProject(
  api: ApiClient,
  projectId: string,
  input: { name?: string; description?: string | null }
): Promise<ProjectRecordDTO> {
  const body: { name?: string; description?: string | null } = {};
  if (input.name !== undefined) {
    body.name = input.name.trim();
  }
  if (input.description !== undefined) {
    const trimmed = input.description === null ? null : input.description.trim();
    body.description = trimmed === '' ? null : trimmed;
  }
  return api.patch<ProjectRecordDTO>(`/api/projects/${encodeURIComponent(projectId)}`, body);
}

export async function transferProject(
  api: ApiClient,
  projectId: string,
  newOwnerId: string
): Promise<ProjectRecordDTO> {
  return api.post<ProjectRecordDTO>(`/api/projects/${encodeURIComponent(projectId)}/transfer`, {
    newOwnerId: newOwnerId.trim(),
  });
}

export async function deleteProject(api: ApiClient, projectId: string): Promise<void> {
  await api.delete<void>(`/api/projects/${encodeURIComponent(projectId)}`);
}

export async function listProjectMembers(
  api: ApiClient,
  projectId: string,
  signal?: AbortSignal
): Promise<ProjectMembersListResult> {
  const raw = await api.get<unknown>(`/api/projects/${encodeURIComponent(projectId)}/members`, {
    signal,
    cacheKey: `project:${projectId}:members`,
  });
  if (Array.isArray(raw)) {
    return { members: raw as ProjectMemberDTO[] };
  }
  if (isRecord(raw)) {
    const list = Array.isArray(raw.members)
      ? (raw.members as ProjectMemberDTO[])
      : Array.isArray(raw.items)
        ? (raw.items as ProjectMemberDTO[])
        : [];
    return {
      members: list,
      capabilities: isRecord(raw.capabilities)
        ? (raw.capabilities as unknown as ExactCapabilitySummaryDTO)
        : undefined,
    };
  }
  return { members: [] };
}

export async function addProjectMember(
  api: ApiClient,
  projectId: string,
  input: { userId: string; role: ProjectMemberRole }
): Promise<ProjectMemberDTO> {
  return api.post<ProjectMemberDTO>(`/api/projects/${encodeURIComponent(projectId)}/members`, {
    userId: input.userId.trim(),
    role: input.role,
  });
}

export async function updateProjectMember(
  api: ApiClient,
  projectId: string,
  userId: string,
  role: ProjectMemberRole
): Promise<ProjectMemberDTO> {
  return api.patch<ProjectMemberDTO>(
    `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
    { role }
  );
}

export async function removeProjectMember(
  api: ApiClient,
  projectId: string,
  userId: string
): Promise<void> {
  await api.delete<void>(
    `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`
  );
}

export async function listEnvironments(
  api: ApiClient,
  projectId: string,
  signal?: AbortSignal
): Promise<MetadataPage<EnvironmentRecordDTO>> {
  const raw = await api.get<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/environments`,
    {
      signal,
      cacheKey: `project:${projectId}:environments`,
    }
  );
  return normalizeCollection<EnvironmentRecordDTO>(raw);
}

export async function createEnvironment(
  api: ApiClient,
  projectId: string,
  input: { name: string; slug: string }
): Promise<EnvironmentRecordDTO> {
  return api.post<EnvironmentRecordDTO>(
    `/api/projects/${encodeURIComponent(projectId)}/environments`,
    {
      name: input.name.trim(),
      slug: input.slug.trim().toLowerCase(),
    }
  );
}

export async function updateEnvironment(
  api: ApiClient,
  projectId: string,
  envId: string,
  input: { name?: string; slug?: string }
): Promise<EnvironmentRecordDTO> {
  const body: { name?: string; slug?: string } = {};
  if (input.name !== undefined) {
    body.name = input.name.trim();
  }
  if (input.slug !== undefined) {
    body.slug = input.slug.trim().toLowerCase();
  }
  return api.patch<EnvironmentRecordDTO>(
    `/api/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envId)}`,
    body
  );
}

export async function deleteEnvironment(
  api: ApiClient,
  projectId: string,
  envId: string
): Promise<void> {
  await api.delete<void>(
    `/api/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envId)}`
  );
}

export async function listEnvironmentSecrets(
  api: ApiClient,
  projectId: string,
  envId: string,
  options: { cursor?: string; limit?: number; filter?: string; signal?: AbortSignal } = {}
): Promise<MetadataPage<SecretMetadataDTO>> {
  const query = buildQuery({
    cursor: options.cursor,
    limit: options.limit,
    filter: options.filter,
  });
  const raw = await api.get<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envId)}/secrets${query}`,
    {
      signal: options.signal,
      cacheKey: `env:${envId}:secrets:${options.cursor ?? ''}:${options.filter ?? ''}`,
    }
  );
  return normalizeCollection<SecretMetadataDTO>(raw);
}

export async function putEnvironmentSecrets(
  api: ApiClient,
  projectId: string,
  envId: string,
  secrets: Record<string, string>
): Promise<{ success: boolean }> {
  return api.put<{ success: boolean }>(
    `/api/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envId)}/secrets`,
    { secrets }
  );
}

export async function revealEnvironmentSecrets(
  api: ApiClient,
  projectId: string,
  envId: string,
  input: EnvironmentSecretsRevealInput
): Promise<EnvironmentSecretsRevealResult> {
  try {
    const raw = await api.post<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(envId)}/secrets/reveal`,
      buildRevealSecretsPayload(input)
    );
    if (isRecord(raw) && raw.status === 'PENDING' && typeof raw.requestId === 'string') {
      return {
        status: 'pending',
        requestId: raw.requestId,
        expiresAt: normalizeIsoDate(raw.expiresAt),
        keys: Array.isArray(raw.keys) ? (raw.keys as string[]) : [...(input.keys ?? [])],
      };
    }
    if (isRecord(raw) && isRecord(raw.secrets)) {
      const secrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.secrets)) {
        if (typeof v === 'string') {
          secrets[k] = v;
        }
      }
      return { status: 'revealed', secrets };
    }
    return { status: 'revealed', secrets: {} };
  } catch (error: unknown) {
    if (isApiError(error) && error.isForbidden) {
      const detailsApproval =
        error.details && typeof error.details.approvalAvailable === 'boolean'
          ? error.details.approvalAvailable
          : false;
      const hintIndicatesApproval =
        error.message.toLowerCase().includes('requestapproval') ||
        error.message.toLowerCase().includes('scoped grant');
      return {
        status: 'denied',
        approvalAvailable: detailsApproval || hintIndicatesApproval,
        message: error.message,
      };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Resources, Guardians, Credentials, Callbacks & Resource Fields API
// ---------------------------------------------------------------------------

export async function listResources(
  api: ApiClient,
  options: { cursor?: string; limit?: number; filter?: string; signal?: AbortSignal } = {}
): Promise<MetadataPage<ResourceRecordDTO> & { capabilities?: ExactCapabilitySummaryDTO }> {
  const query = buildQuery({
    cursor: options.cursor,
    limit: options.limit,
    filter: options.filter,
  });
  const raw = await api.get<unknown>(`/api/resources${query}`, {
    signal: options.signal,
    cacheKey: `resources:list:${options.cursor ?? ''}:${options.filter ?? ''}`,
  });
  return normalizeCollection<ResourceRecordDTO>(raw);
}

export async function createResource(
  api: ApiClient,
  input: { name: string }
): Promise<CreateResourceResultDTO> {
  return api.post<CreateResourceResultDTO>('/api/resources', {
    name: input.name.trim(),
  });
}

export async function getResource(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<ResourceRecordDTO> {
  return api.get<ResourceRecordDTO>(`/api/resources/${encodeURIComponent(resourceId)}`, {
    signal,
    cacheKey: `resource:${resourceId}`,
  });
}

export async function updateResource(
  api: ApiClient,
  resourceId: string,
  input: { name?: string; mode?: string }
): Promise<ResourceRecordDTO> {
  const body: { name?: string; mode?: string } = {};
  if (input.name !== undefined) {
    body.name = input.name.trim();
  }
  if (input.mode !== undefined) {
    body.mode = input.mode;
  }
  return api.patch<ResourceRecordDTO>(`/api/resources/${encodeURIComponent(resourceId)}`, body);
}

export async function deleteResource(api: ApiClient, resourceId: string): Promise<void> {
  await api.delete<void>(`/api/resources/${encodeURIComponent(resourceId)}`);
}

export async function getResourceGuardians(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<ResourceGuardiansResponseDTO> {
  return api.get<ResourceGuardiansResponseDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/guardians`,
    {
      signal,
      cacheKey: `resource:${resourceId}:guardians`,
    }
  );
}

export async function addResourceGuardian(
  api: ApiClient,
  resourceId: string,
  discordUserId: string
): Promise<ResourceGuardianDTO> {
  return api.post<ResourceGuardianDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/guardians`,
    { discordUserId: discordUserId.trim() }
  );
}

export async function removeResourceGuardian(
  api: ApiClient,
  resourceId: string,
  discordUserId: string
): Promise<void> {
  await api.delete<void>(
    `/api/resources/${encodeURIComponent(resourceId)}/guardians/${encodeURIComponent(discordUserId)}`
  );
}

export async function listResourceCredentials(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<readonly ResourceCredentialDTO[]> {
  const raw = await api.get<unknown>(
    `/api/resources/${encodeURIComponent(resourceId)}/credentials`,
    {
      signal,
      cacheKey: `resource:${resourceId}:credentials`,
    }
  );
  return normalizeCollection<ResourceCredentialDTO>(raw).items;
}

export async function mintResourceCredential(
  api: ApiClient,
  resourceId: string,
  input: { name: string; expiresInSeconds?: number }
): Promise<MintedCredentialDTO> {
  const body: { name: string; expiresInSeconds?: number } = {
    name: input.name.trim(),
  };
  if (
    typeof input.expiresInSeconds === 'number' &&
    Number.isFinite(input.expiresInSeconds) &&
    input.expiresInSeconds >= 60
  ) {
    body.expiresInSeconds = Math.round(input.expiresInSeconds);
  }
  return api.post<MintedCredentialDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/credentials`,
    body
  );
}

export async function rotateResourceCredential(
  api: ApiClient,
  resourceId: string,
  credentialId: string
): Promise<MintedCredentialDTO> {
  return api.post<MintedCredentialDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/credentials/${encodeURIComponent(credentialId)}/rotate`
  );
}

export async function mintServiceCredential(
  api: ApiClient,
  resourceId: string,
  input: {
    serviceName: string;
    name: string;
    scopes: readonly ResourceServiceScope[];
    expiresInSeconds?: number;
  }
): Promise<MintedCredentialDTO> {
  return api.post<MintedCredentialDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/service-credentials`,
    buildMintServiceCredentialPayload(input)
  );
}

export async function revokeResourceCredential(
  api: ApiClient,
  resourceId: string,
  credentialId: string
): Promise<void> {
  await api.delete<void>(
    `/api/resources/${encodeURIComponent(resourceId)}/credentials/${encodeURIComponent(credentialId)}`
  );
}

export async function listResourceCallbacks(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<readonly CallbackDestinationDTO[]> {
  const raw = await api.get<unknown>(`/api/resources/${encodeURIComponent(resourceId)}/callbacks`, {
    signal,
    cacheKey: `resource:${resourceId}:callbacks`,
  });
  return normalizeCollection<CallbackDestinationDTO>(raw).items;
}

export async function registerResourceCallback(
  api: ApiClient,
  resourceId: string,
  input: { url: string; secret?: string }
): Promise<CallbackDestinationDTO> {
  const body: { url: string; secret?: string } = {
    url: input.url.trim(),
  };
  if (input.secret && input.secret.trim().length > 0) {
    body.secret = input.secret.trim();
  }
  return api.post<CallbackDestinationDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/callbacks`,
    body
  );
}

export async function verifyResourceCallback(
  api: ApiClient,
  resourceId: string,
  callbackId: string,
  verificationToken: string
): Promise<CallbackDestinationDTO> {
  return api.post<CallbackDestinationDTO>(
    `/api/resources/${encodeURIComponent(resourceId)}/callbacks/${encodeURIComponent(callbackId)}/verify`,
    { verificationToken: verificationToken.trim() }
  );
}

export async function deleteResourceCallback(
  api: ApiClient,
  resourceId: string,
  callbackId: string
): Promise<void> {
  await api.delete<void>(
    `/api/resources/${encodeURIComponent(resourceId)}/callbacks/${encodeURIComponent(callbackId)}`
  );
}

export async function listResourceFields(
  api: ApiClient,
  resourceId: string,
  signal?: AbortSignal
): Promise<readonly ResourceFieldMetadataDTO[]> {
  const raw = await api.get<unknown>(`/api/resources/${encodeURIComponent(resourceId)}/fields`, {
    signal,
    cacheKey: `resource:${resourceId}:fields`,
  });
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.items)
      ? raw.items
      : [];

  return list
    .map((entry): ResourceFieldMetadataDTO | null => {
      if (typeof entry === 'string') {
        return {
          id: `${resourceId}:${entry}`,
          resourceId,
          key: entry,
          version: '1',
        };
      }
      if (isRecord(entry)) {
        const key =
          typeof entry.key === 'string'
            ? entry.key
            : typeof entry.name === 'string'
              ? entry.name
              : '';
        if (!key) return null;
        return {
          id: typeof entry.id === 'string' ? entry.id : `${resourceId}:${key}`,
          resourceId: typeof entry.resourceId === 'string' ? entry.resourceId : resourceId,
          key,
          version: typeof entry.version === 'string' ? entry.version : '1',
          createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : undefined,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : undefined,
          capabilities: isRecord(entry.capabilities)
            ? (entry.capabilities as unknown as ExactCapabilitySummaryDTO)
            : undefined,
        };
      }
      return null;
    })
    .filter((item): item is ResourceFieldMetadataDTO => item !== null);
}

export async function createResourceField(
  api: ApiClient,
  resourceId: string,
  input: { name: string; value: string }
): Promise<{ id?: string; name: string }> {
  return api.post<{ id?: string; name: string }>(
    `/api/resources/${encodeURIComponent(resourceId)}/fields`,
    {
      name: input.name.trim(),
      value: input.value,
    }
  );
}

export async function revealResourceField(
  api: ApiClient,
  resourceId: string,
  input: { name: string; grantId?: string }
): Promise<ResourceFieldRevealResult> {
  try {
    const body: { name: string; grantId?: string } = {
      name: input.name.trim(),
    };
    if (input.grantId && input.grantId.trim().length > 0) {
      body.grantId = input.grantId.trim();
    }
    const response = await api.post<{ name: string; value: string }>(
      `/api/resources/${encodeURIComponent(resourceId)}/fields/reveal`,
      body
    );
    return {
      status: 'revealed',
      name: response.name,
      value: response.value,
    };
  } catch (error: unknown) {
    if (isApiError(error) && error.isForbidden) {
      const detailsApproval =
        error.details && typeof error.details.approvalAvailable === 'boolean'
          ? error.details.approvalAvailable
          : false;
      return {
        status: 'denied',
        approvalAvailable: detailsApproval,
        message: error.message,
      };
    }
    throw error;
  }
}

export async function deleteResourceField(
  api: ApiClient,
  resourceId: string,
  name: string
): Promise<void> {
  await api.delete<void>(
    `/api/resources/${encodeURIComponent(resourceId)}/fields/${encodeURIComponent(name)}`
  );
}
