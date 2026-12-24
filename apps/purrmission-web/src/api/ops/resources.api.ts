import { ApiClient, isApiError, isRecord } from '../client.js';
import type { ExactCapabilitySummaryDTO, MetadataPage } from '../types.js';
import { buildQuery, normalizeCollection } from './shared.js';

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
