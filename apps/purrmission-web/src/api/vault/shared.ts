import { isRecord } from '../client.js';
import type { Capability, ExactCapabilitySummaryDTO } from '../types.js';
import { formatTimestamp as formatTimestampWithOptions } from '../../utils/format.js';

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function asExactCapabilitySummary(value: unknown): ExactCapabilitySummaryDTO | undefined {
  if (!isRecord(value)) return undefined;
  if (!isRecord(value.target) || !Array.isArray(value.decisions)) return undefined;
  return value as unknown as ExactCapabilitySummaryDTO;
}

export function formatTimestamp(iso: string | null | undefined): string {
  return formatTimestampWithOptions(iso, { emptyLabel: 'Not recorded', includeSeconds: true });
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
