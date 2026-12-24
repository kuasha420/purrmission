import type { ApiClient } from '../client.js';
import { isApiError, isRecord } from '../client.js';
import type { ExactCapabilitySummaryDTO, MetadataPage, ResourceMetadataDTO } from '../types.js';
import { asExactCapabilitySummary, asNullableString } from './shared.js';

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

export interface ParsedOtpauthUriFields {
  accountName: string;
  issuer: string;
  secret: string;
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
