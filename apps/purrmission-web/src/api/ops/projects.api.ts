import { ApiClient, isApiError, isRecord } from '../client.js';
import type { ExactCapabilitySummaryDTO, MetadataPage, SecretMetadataDTO } from '../types.js';
import {
  buildQuery,
  buildRevealSecretsPayload,
  normalizeCollection,
  normalizeIsoDate,
  type EnvironmentSecretsRevealInput,
} from './shared.js';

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
