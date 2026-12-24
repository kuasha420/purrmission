import type {
  Capability,
  CapabilityDecisionDTO,
  ExactCapabilitySummaryDTO,
  PolicyTarget,
} from '../api/types.js';

export const RECENT_AUTH_WINDOW_MS = 5 * 60 * 1000;

export function matchesPolicyTarget(left: PolicyTarget, right: PolicyTarget): boolean {
  if (left.type !== right.type) return false;
  switch (left.type) {
    case 'GLOBAL':
      return right.type === 'GLOBAL';
    case 'SECRET':
      return (
        right.type === 'SECRET' && left.resourceId === right.resourceId && left.key === right.key
      );
    default:
      return right.type === left.type && left.id === right.id;
  }
}

export function isRecentAuthFresh(
  recentAuthAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!recentAuthAt) return false;
  const parsed = Date.parse(recentAuthAt);
  if (Number.isNaN(parsed)) return false;
  const ageMs = nowMs - parsed;
  return ageMs >= 0 && ageMs <= RECENT_AUTH_WINDOW_MS;
}

/**
 * Finds the exact capability decision inside an ExactCapabilitySummaryDTO.
 * Never infers permissions from role names and enforces exact target matching when provided.
 */
export function findCapabilityDecision(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  capability: Capability,
  expectedTarget?: PolicyTarget
): CapabilityDecisionDTO | null {
  if (!summary) return null;
  if (expectedTarget && !matchesPolicyTarget(summary.target, expectedTarget)) {
    return null;
  }
  const decision = summary.decisions.find((entry) => entry.capability === capability);
  return decision ?? null;
}

export function hasExactCapability(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  capability: Capability,
  expectedTarget?: PolicyTarget
): boolean {
  const decision = findCapabilityDecision(summary, capability, expectedTarget);
  return decision !== null && decision.allowed && decision.decisionCode === 'ALLOW';
}

export function isApprovalAvailable(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  capability: Capability,
  expectedTarget?: PolicyTarget
): boolean {
  const decision = findCapabilityDecision(summary, capability, expectedTarget);
  return decision !== null && decision.decisionCode === 'APPROVAL_REQUIRED';
}

export type CapabilityGateState =
  | {
      status: 'allow';
      decision: CapabilityDecisionDTO;
    }
  | {
      status: 'request-approval';
      decision: CapabilityDecisionDTO;
      explanation: string;
    }
  | {
      status: 'disabled';
      decision: CapabilityDecisionDTO;
      reason: string;
      requiresRecentAuth: boolean;
    }
  | {
      status: 'hidden';
      reason: string;
    };

export interface EvaluateCapabilityGateOptions {
  expectedTarget?: PolicyTarget;
  requireRecentAuth?: boolean;
  recentAuthAt?: string | null;
  temporaryDisableReason?: string | null;
  nowMs?: number;
}

export function evaluateCapabilityGate(
  summary: ExactCapabilitySummaryDTO | null | undefined,
  capability: Capability,
  options: EvaluateCapabilityGateOptions = {}
): CapabilityGateState {
  const decision = findCapabilityDecision(summary, capability, options.expectedTarget);

  if (!decision) {
    return {
      status: 'hidden',
      reason: 'Capability is not present on this object summary.',
    };
  }

  if (decision.decisionCode === 'APPROVAL_REQUIRED') {
    return {
      status: 'request-approval',
      decision,
      explanation: decision.safeExplanation || 'Approval from a resource guardian is required.',
    };
  }

  if (!decision.allowed || decision.decisionCode !== 'ALLOW') {
    if (decision.reasonCode === 'SELF_APPROVAL_FORBIDDEN') {
      return {
        status: 'disabled',
        decision,
        reason: decision.safeExplanation || 'You cannot approve your own access request.',
        requiresRecentAuth: false,
      };
    }
    return {
      status: 'hidden',
      reason: decision.safeExplanation || 'Action is not permitted.',
    };
  }

  if (options.temporaryDisableReason) {
    return {
      status: 'disabled',
      decision,
      reason: options.temporaryDisableReason,
      requiresRecentAuth: false,
    };
  }

  if (options.requireRecentAuth && !isRecentAuthFresh(options.recentAuthAt, options.nowMs)) {
    return {
      status: 'disabled',
      decision,
      reason: 'Confirm your Discord identity within the last 5 minutes before continuing.',
      requiresRecentAuth: true,
    };
  }

  return {
    status: 'allow',
    decision,
  };
}
