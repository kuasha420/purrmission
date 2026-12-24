import type {
  ApprovalRequestDTO,
  ApprovalRequestTargetDTO,
  EnvironmentSecretsRevealResult,
} from '../api/ops.api.js';
import type { Capability, ExactCapabilitySummaryDTO, PolicyTarget } from '../api/types.js';
import {
  evaluateCapabilityGate,
  findCapabilityDecision,
  hasExactCapability,
  isApprovalAvailable,
} from '../auth/capabilities.js';

export const SECRET_REVEAL_TTL_MS = 30_000;
export const CLIPBOARD_EXPOSURE_WARNING =
  'Copied to your system clipboard. Other local apps can read clipboard contents until overwritten.';

export interface EphemeralSecretEntry {
  key: string;
  value: string;
  revealedAtMs: number;
  expiresAtMs: number;
}

export function createEphemeralSecretEntry(
  key: string,
  value: string,
  nowMs: number = Date.now(),
  ttlMs: number = SECRET_REVEAL_TTL_MS
): EphemeralSecretEntry {
  return {
    key,
    value,
    revealedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

export function getRemainingSecretSeconds(
  entry: Pick<EphemeralSecretEntry, 'expiresAtMs'>,
  nowMs: number = Date.now()
): number {
  const remainingMs = entry.expiresAtMs - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

/**
 * Removes any revealed secrets whose 30s TTL has elapsed.
 * Returns the original map reference when nothing expired to avoid unnecessary re-renders.
 */
export function pruneExpiredSecrets(
  entries: ReadonlyMap<string, EphemeralSecretEntry>,
  nowMs: number = Date.now()
): Map<string, EphemeralSecretEntry> {
  const next = new Map<string, EphemeralSecretEntry>();
  for (const [key, entry] of entries.entries()) {
    if (entry.expiresAtMs > nowMs) {
      next.set(key, entry);
    }
  }
  return next;
}

export interface SecretAutoClearController {
  set: (key: string, value: string, nowMs?: number) => EphemeralSecretEntry;
  get: (key: string, nowMs?: number) => EphemeralSecretEntry | null;
  clearKey: (key: string) => void;
  clearAll: () => void;
  entries: (nowMs?: number) => EphemeralSecretEntry[];
  dispose: () => void;
}

export function createSecretAutoClearController(
  options: {
    ttlMs?: number;
    onChange?: (entries: readonly EphemeralSecretEntry[]) => void;
    now?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  } = {}
): SecretAutoClearController {
  const ttlMs = options.ttlMs ?? SECRET_REVEAL_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb, delay) => setTimeout(cb, delay));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  const store = new Map<string, EphemeralSecretEntry>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const emit = () => {
    const active = pruneExpiredSecrets(store, now());
    store.clear();
    for (const [key, value] of active.entries()) {
      store.set(key, value);
    }
    options.onChange?.([...store.values()]);
  };

  const clearTimerFor = (key: string) => {
    const existing = timers.get(key);
    if (existing !== undefined) {
      clearTimer(existing);
      timers.delete(key);
    }
  };

  const clearKey = (key: string) => {
    clearTimerFor(key);
    if (store.delete(key)) {
      emit();
    }
  };

  const clearAll = () => {
    for (const handle of timers.values()) {
      clearTimer(handle);
    }
    timers.clear();
    if (store.size > 0) {
      store.clear();
      emit();
    }
  };

  const set = (key: string, value: string, nowMs: number = now()): EphemeralSecretEntry => {
    clearTimerFor(key);
    const entry = createEphemeralSecretEntry(key, value, nowMs, ttlMs);
    store.set(key, entry);
    const handle = setTimer(() => {
      timers.delete(key);
      store.delete(key);
      emit();
    }, ttlMs);
    timers.set(key, handle);
    emit();
    return entry;
  };

  const get = (key: string, nowMs: number = now()): EphemeralSecretEntry | null => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      clearKey(key);
      return null;
    }
    return entry;
  };

  const entries = (nowMs: number = now()): EphemeralSecretEntry[] => {
    return [...pruneExpiredSecrets(store, nowMs).values()];
  };

  return {
    set,
    get,
    clearKey,
    clearAll,
    entries,
    dispose: clearAll,
  };
}

// ---------------------------------------------------------------------------
// Self-Approval & Approval Decision Gating
// ---------------------------------------------------------------------------

export interface ApprovalDecisionControlState {
  visible: boolean;
  disabled: boolean;
  reason: string | null;
  isSelfApproval: boolean;
  requiresConsentId: boolean;
}

export function evaluateApprovalDecisionControl(
  request: ApprovalRequestDTO,
  currentUserId: string | null | undefined
): ApprovalDecisionControlState {
  const requiresConsentId =
    request.action === 'totp.code.read' || request.target.kind === 'TOTP_ACCOUNT';
  const expectedTarget: PolicyTarget = { type: 'APPROVAL_REQUEST', id: request.id };

  const decision = findCapabilityDecision(request.capabilities, 'request.decide', expectedTarget);
  const isSelfRequester =
    Boolean(currentUserId && request.requesterId && request.requesterId === currentUserId) ||
    decision?.reasonCode === 'SELF_APPROVAL_FORBIDDEN';

  if (request.status !== 'PENDING') {
    const canSeeQueue =
      hasExactCapability(request.capabilities, 'request.queue.view', expectedTarget) ||
      decision !== null;
    return {
      visible: canSeeQueue,
      disabled: true,
      reason: `Request is already ${request.status.toLowerCase()}.`,
      isSelfApproval: isSelfRequester,
      requiresConsentId,
    };
  }

  if (isSelfRequester) {
    return {
      visible: true,
      disabled: true,
      reason:
        decision?.reasonCode === 'SELF_APPROVAL_FORBIDDEN' && decision.safeExplanation
          ? decision.safeExplanation
          : 'Self-approval is disabled. Another guardian must decide your request.',
      isSelfApproval: true,
      requiresConsentId,
    };
  }

  const gate = evaluateCapabilityGate(request.capabilities, 'request.decide', {
    expectedTarget,
  });

  if (gate.status === 'allow') {
    return {
      visible: true,
      disabled: false,
      reason: null,
      isSelfApproval: false,
      requiresConsentId,
    };
  }

  if (gate.status === 'disabled') {
    return {
      visible: true,
      disabled: true,
      reason: gate.reason,
      isSelfApproval: gate.decision.reasonCode === 'SELF_APPROVAL_FORBIDDEN',
      requiresConsentId,
    };
  }

  return {
    visible: false,
    disabled: true,
    reason: gate.status === 'request-approval' ? gate.explanation : gate.reason,
    isSelfApproval: false,
    requiresConsentId,
  };
}

export function canRedeemApprovedRequest(
  request: ApprovalRequestDTO,
  nowMs: number = Date.now()
): boolean {
  if (request.status !== 'APPROVED') return false;
  if (!request.grant) return true;
  if (request.grant.consumedAt !== null || request.grant.revokedAt !== null) return false;
  const grantExpiry = Date.parse(request.grant.expiresAt);
  if (!Number.isNaN(grantExpiry) && grantExpiry <= nowMs) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Secret Reveal / Opt-In Approval Resolution
// ---------------------------------------------------------------------------

export type SecretActionMode = 'reveal' | 'request-approval' | 'hidden';

export function resolveSecretActionMode(
  secretSummary: ExactCapabilitySummaryDTO | null | undefined,
  parentSummary: ExactCapabilitySummaryDTO | null | undefined,
  expectedSecretTarget?: PolicyTarget
): { mode: SecretActionMode; explanation: string } {
  if (hasExactCapability(secretSummary, 'secret.value.read', expectedSecretTarget)) {
    return { mode: 'reveal', explanation: 'Direct reveal authorized.' };
  }

  if (isApprovalAvailable(secretSummary, 'secret.value.read', expectedSecretTarget)) {
    const decision = findCapabilityDecision(
      secretSummary,
      'secret.value.read',
      expectedSecretTarget
    );
    return {
      mode: 'request-approval',
      explanation:
        decision?.safeExplanation ||
        'Direct secret reveal is denied. Request scoped guardian approval.',
    };
  }

  if (hasExactCapability(parentSummary, 'secret.value.read')) {
    return { mode: 'reveal', explanation: 'Direct reveal authorized.' };
  }

  if (
    isApprovalAvailable(parentSummary, 'secret.value.read') ||
    hasExactCapability(parentSummary, 'request.create')
  ) {
    return {
      mode: 'request-approval',
      explanation: 'Direct secret reveal is denied. Request scoped guardian approval.',
    };
  }

  return {
    mode: 'hidden',
    explanation: 'Secret reveal and access requests are unavailable on this object.',
  };
}

export interface PendingApprovalNotice {
  requestId: string;
  expiresAt: string;
  keys: readonly string[];
}

export function extractPendingApprovalNotice(
  result: EnvironmentSecretsRevealResult
): PendingApprovalNotice | null {
  if (result.status !== 'pending') return null;
  return {
    requestId: result.requestId,
    expiresAt: result.expiresAt,
    keys: result.keys,
  };
}

// ---------------------------------------------------------------------------
// Collection Capability Resolution (project.create / resource.create)
// ---------------------------------------------------------------------------

/**
 * Resolves global creation capability from server-provided summary when present.
 * Falls back to authenticated-subject creation eligibility only when the server
 * has not yet attached a global summary to the collection or session response.
 */
export function resolveCollectionCreateSummary(
  capability: 'project.create' | 'resource.create',
  collectionSummary: ExactCapabilitySummaryDTO | null | undefined,
  sessionSummary: ExactCapabilitySummaryDTO | null | undefined,
  isAuthenticated: boolean
): ExactCapabilitySummaryDTO | null {
  if (findCapabilityDecision(collectionSummary, capability)) {
    return collectionSummary ?? null;
  }
  if (findCapabilityDecision(sessionSummary, capability)) {
    return sessionSummary ?? null;
  }
  if (!isAuthenticated) {
    return null;
  }
  return {
    target: { type: 'GLOBAL' },
    decisions: [
      {
        capability,
        allowed: true,
        decisionCode: 'ALLOW',
        reasonCode: 'AUTHENTICATED_SUBJECT',
        authoritySources: ['AUTHENTICATED_SUBJECT'],
        safeExplanation: 'Authenticated user may create a new record subject to server quota.',
      },
    ],
  };
}

/**
 * Resolves a capability against a summary, optionally falling back to a parent
 * management capability only when the specific capability decision is omitted
 * from the DTO summary (never overriding an explicit server DENY).
 */
export function hasCapabilityOrOmittedFallback(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  primary: Capability,
  omittedFallback: Capability,
  expectedTarget?: PolicyTarget
): boolean {
  const explicit = findCapabilityDecision(summary, primary, expectedTarget);
  if (explicit) {
    return explicit.allowed && explicit.decisionCode === 'ALLOW';
  }
  return hasExactCapability(summary, omittedFallback, expectedTarget);
}

// ---------------------------------------------------------------------------
// Formatting & Display Helpers (Zero Em-Dashes, Tabular-Nums Friendly)
// ---------------------------------------------------------------------------

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return 'Never';
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCountdown(expiresAt: string, nowMs: number = Date.now()): string {
  const targetMs = Date.parse(expiresAt);
  if (Number.isNaN(targetMs)) return 'Unknown';
  const diffSeconds = Math.floor((targetMs - nowMs) / 1000);
  if (diffSeconds <= 0) return 'Expired';
  const hours = Math.floor(diffSeconds / 3600);
  const minutes = Math.floor((diffSeconds % 3600) / 60);
  const seconds = diffSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  }
  return `${pad(minutes)}m ${pad(seconds)}s`;
}

export function formatRequestTargetSummary(target: ApprovalRequestTargetDTO): string {
  switch (target.kind) {
    case 'SECRET':
      return target.targetKey;
    case 'SECRET_BUNDLE':
      if (target.canonicalKeySet.length === 0) return 'Secret bundle';
      if (target.canonicalKeySet.length <= 3) {
        return target.canonicalKeySet.join(', ');
      }
      return `${target.canonicalKeySet.slice(0, 2).join(', ')} (+${target.canonicalKeySet.length - 2} more)`;
    case 'TOTP_ACCOUNT':
      return `TOTP account ${target.totpAccountId}`;
    case 'RESOURCE':
      return `Resource ${target.resourceId}`;
  }
}

export function formatActionLabel(action: string): string {
  switch (action) {
    case 'secret.value.read':
      return 'Reveal secret';
    case 'totp.code.read':
      return 'Generate 2FA code';
    case 'resource.view':
      return 'View resource';
    default:
      return action;
  }
}

export function slugifyEnvironmentName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export async function copySensitiveText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
