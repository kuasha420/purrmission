import type { ApiClient } from '../client.js';
import type { ApprovalStatus, ExactCapabilitySummaryDTO, MetadataPage } from '../types.js';
import { buildQuery, buildRevealSecretsPayload, normalizeCollection } from './shared.js';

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
