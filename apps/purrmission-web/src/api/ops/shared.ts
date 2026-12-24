import { isRecord } from '../client.js';
import type { ExactCapabilitySummaryDTO, MetadataPage } from '../types.js';

export interface EnvironmentSecretsRevealInput {
  keys?: readonly string[];
  grantId?: string;
  requestApproval?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

export function normalizeIsoDate(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return '';
}

export function normalizeCollection<T>(raw: unknown): MetadataPage<T> & {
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

export function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && String(value).length > 0) {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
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
