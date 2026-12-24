import type { ApiClient } from '../client.js';
import { isRecord } from '../client.js';
import type { ExactCapabilitySummaryDTO } from '../types.js';
import { asExactCapabilitySummary, asNonEmptyString, asNullableString } from './shared.js';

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
