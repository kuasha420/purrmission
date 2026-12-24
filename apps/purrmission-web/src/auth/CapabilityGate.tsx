import type { ReactNode } from 'react';
import type { Capability, ExactCapabilitySummaryDTO, PolicyTarget } from '../api/types.js';
import { evaluateCapabilityGate } from './capabilities.js';
import { useAuth } from './AuthContext.js';

export interface CapabilityGateProps {
  summary: ExactCapabilitySummaryDTO | null | undefined;
  capability: Capability;
  expectedTarget?: PolicyTarget;
  requireRecentAuth?: boolean;
  temporaryDisableReason?: string | null;
  children: ReactNode;
  renderRequestApproval?: (explanation: string) => ReactNode;
  renderDisabled?: (reason: string, requiresRecentAuth: boolean) => ReactNode;
}

/**
 * Exact-object UI gate backed strictly by server-provided ExactCapabilitySummaryDTO.
 * Hides unauthorized controls completely (never renders protected values hidden via CSS).
 */
export function CapabilityGate({
  summary,
  capability,
  expectedTarget,
  requireRecentAuth = false,
  temporaryDisableReason = null,
  children,
  renderRequestApproval,
  renderDisabled,
}: CapabilityGateProps) {
  const { session } = useAuth();
  const state = evaluateCapabilityGate(summary, capability, {
    expectedTarget,
    requireRecentAuth,
    recentAuthAt: session?.recentAuthAt ?? null,
    temporaryDisableReason,
  });

  switch (state.status) {
    case 'allow':
      return <>{children}</>;
    case 'request-approval':
      return renderRequestApproval ? <>{renderRequestApproval(state.explanation)}</> : null;
    case 'disabled':
      return renderDisabled ? <>{renderDisabled(state.reason, state.requiresRecentAuth)}</> : null;
    case 'hidden':
      return null;
  }
}
