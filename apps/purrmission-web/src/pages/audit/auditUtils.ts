import type { AuditEventFamily } from '../../api/vault.api.js';

export interface AuditFamilyOption {
  value: AuditEventFamily;
  label: string;
}

export const AUDIT_FAMILY_OPTIONS: readonly AuditFamilyOption[] = [
  { value: 'AUTHENTICATION', label: 'Authentication' },
  { value: 'AUTHORIZATION', label: 'Authorization' },
  { value: 'PROJECT_MEMBERSHIP', label: 'Project membership' },
  { value: 'RESOURCE_CONFIGURATION', label: 'Resource configuration' },
  { value: 'SECRET_LIFECYCLE', label: 'Secret lifecycle' },
  { value: 'TOTP_LIFECYCLE', label: 'TOTP lifecycle' },
  { value: 'REQUEST_GRANT_LIFECYCLE', label: 'Approval requests and grants' },
  { value: 'DELIVERY', label: 'Delivery' },
  { value: 'AUDIT_ACCESS', label: 'Audit access' },
  { value: 'LEGACY', label: 'Legacy' },
];

export const AUDIT_DECISION_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'ALLOW', label: 'Allow' },
  { value: 'DENY', label: 'Deny' },
  { value: 'APPROVAL_REQUIRED', label: 'Approval required' },
];

const FAMILY_LABELS = new Map<string, string>(
  AUDIT_FAMILY_OPTIONS.map((option) => [option.value, option.label])
);

export function formatAuditFamily(family: string): string {
  return FAMILY_LABELS.get(family) ?? family.toLowerCase().replace(/_/g, ' ');
}

export function formatAuditDecision(decision: string): string {
  switch (decision) {
    case 'ALLOW':
      return 'Allow';
    case 'DENY':
      return 'Deny';
    case 'APPROVAL_REQUIRED':
      return 'Approval required';
    default:
      return decision;
  }
}

export function formatAuditScalar(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.length > 0 ? value : 'Empty';
  if (Array.isArray(value)) {
    return value.map((item) => formatAuditScalar(item)).join(', ');
  }
  try {
    return JSON.stringify(value);
  } catch {
    return 'Redacted';
  }
}

export function extractRedactedPayloadEntries(
  payload: Record<string, unknown> | null | undefined
): readonly [string, string][] {
  if (!payload) return [];
  return Object.entries(payload).map(([key, value]) => [key, formatAuditScalar(value)]);
}
