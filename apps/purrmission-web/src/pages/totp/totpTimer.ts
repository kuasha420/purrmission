export const TOTP_PERIOD_SECONDS = 30;
export const RECOVERY_KEY_WIPE_SECONDS = 30;
export const CLI_TOKEN_WIPE_SECONDS = 60;

export interface TotpWindowState {
  remainingSeconds: number;
  expiresAtMs: number;
  periodSeconds: number;
  /** Progress fraction from 1 (full period) down to 0 (expired). */
  progress: number;
  expired: boolean;
}

/**
 * Resolves the active RFC 6238 30-second TOTP expiry boundary in epoch milliseconds.
 * Uses server-supplied expiresAtUnix when provided; otherwise aligns to the wall-clock 30s step.
 */
export function resolveTotpExpiryMs(
  nowMs: number = Date.now(),
  expiresAtUnix?: number | null,
  periodSeconds: number = TOTP_PERIOD_SECONDS
): number {
  if (typeof expiresAtUnix === 'number' && Number.isFinite(expiresAtUnix) && expiresAtUnix > 0) {
    return Math.floor(expiresAtUnix) * 1000;
  }
  const periodMs = periodSeconds * 1000;
  const currentStep = Math.floor(nowMs / periodMs);
  return (currentStep + 1) * periodMs;
}

/**
 * Computes remaining seconds, ring progress, and whether the revealed TOTP code
 * has rolled over its 30-second period and must be wiped from component state.
 */
export function getTotpWindowState(
  expiresAtMs: number,
  nowMs: number = Date.now(),
  periodSeconds: number = TOTP_PERIOD_SECONDS
): TotpWindowState {
  const remainingMs = Math.max(0, expiresAtMs - nowMs);
  const remainingSeconds = remainingMs === 0 ? 0 : Math.ceil(remainingMs / 1000);
  const clampedRemaining = Math.min(periodSeconds, remainingSeconds);
  const expired = remainingMs <= 0 || clampedRemaining <= 0;
  const progress = expired ? 0 : Math.min(1, Math.max(0, remainingMs / (periodSeconds * 1000)));

  return {
    remainingSeconds: expired ? 0 : clampedRemaining,
    expiresAtMs,
    periodSeconds,
    progress,
    expired,
  };
}

/**
 * Returns true when a revealed TOTP code has reached or passed its 30s period rollover.
 */
export function shouldWipeRevealedTotp(
  expiresAtMs: number | null,
  nowMs: number = Date.now()
): boolean {
  if (expiresAtMs === null) return false;
  return nowMs >= expiresAtMs;
}

/**
 * Computes stroke-dashoffset for an SVG countdown ring where 0 is full and circumference is empty.
 */
export function computeRingDashOffset(progress: number, circumference: number): number {
  const clamped = Math.min(1, Math.max(0, progress));
  return circumference * (1 - clamped);
}

/**
 * Formats a 6-digit TOTP code into two readable 3-digit groups for display.
 */
export function formatTotpCodeDisplay(code: string): string {
  const cleaned = code.replace(/\s+/g, '');
  if (cleaned.length === 6) {
    return `${cleaned.slice(0, 3)} ${cleaned.slice(3)}`;
  }
  return cleaned;
}
