import { useEffect, useState } from 'react';
import { useAuth } from '../../auth/AuthContext.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import {
  TOTP_PERIOD_SECONDS,
  computeRingDashOffset,
  formatTotpCodeDisplay,
  getTotpWindowState,
} from './totpTimer.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

const RING_RADIUS = 26;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface TotpCodeRingProps {
  code: string;
  expiresAtMs: number;
  periodSeconds?: number;
  onExpire: () => void;
  onClear: () => void;
}

/**
 * Renders a revealed 6-digit TOTP code alongside a live 30-second SVG progress ring.
 * Automatically wipes the code at period rollover (0s), on unmount, or on 401/logout.
 */
export function TotpCodeRing({
  code,
  expiresAtMs,
  periodSeconds = TOTP_PERIOD_SECONDS,
  onExpire,
  onClear,
}: TotpCodeRingProps) {
  const { api, status } = useAuth();
  const { notify } = useToast();
  const [windowState, setWindowState] = useState(() =>
    getTotpWindowState(expiresAtMs, Date.now(), periodSeconds)
  );

  // Immediately clear revealed code on 401 / logout / session invalidation.
  useEffect(() => {
    if (status !== 'authenticated') {
      onClear();
      return;
    }
    return api.registerCacheInvalidator(() => {
      onClear();
    });
  }, [api, status, onClear]);

  // Tick smoothly and wipe automatically when the 30-second period rolls over.
  useEffect(() => {
    const evaluate = () => {
      const next = getTotpWindowState(expiresAtMs, Date.now(), periodSeconds);
      if (next.expired) {
        onExpire();
        return true;
      }
      setWindowState(next);
      return false;
    };

    if (evaluate()) return;

    const timer = window.setInterval(() => {
      if (evaluate()) {
        window.clearInterval(timer);
      }
    }, 200);

    return () => {
      window.clearInterval(timer);
    };
  }, [expiresAtMs, periodSeconds, onExpire]);

  const handleCopy = async () => {
    const rawDigits = code.replace(/\s+/g, '');
    try {
      await navigator.clipboard.writeText(rawDigits);
      notify({
        message:
          'Copied 6-digit code to clipboard. Browsers do not clear clipboard contents automatically.',
        tone: 'neutral',
        durationMs: 5000,
      });
    } catch {
      notify({
        message: 'Clipboard access was blocked by the browser. Copy the digits manually.',
        tone: 'denied',
        durationMs: 5000,
      });
    }
  };

  const dashOffset = computeRingDashOffset(windowState.progress, RING_CIRCUMFERENCE);
  const isUrgent = windowState.remainingSeconds <= 5;

  return (
    <div className={styles.codeStage} role="region" aria-label="Revealed two-factor code">
      <div className={styles.codeReadout}>
        <div
          className={styles.ringWrap}
          role="timer"
          aria-live="off"
          aria-label={`${windowState.remainingSeconds} seconds remaining in current 30 second period`}
        >
          <svg className={styles.ringSvg} viewBox="0 0 64 64" aria-hidden="true">
            <circle className={styles.ringTrack} cx="32" cy="32" r={RING_RADIUS} />
            <circle
              className={
                isUrgent ? `${styles.ringProgress} ${styles.ringUrgent}` : styles.ringProgress
              }
              cx="32"
              cy="32"
              r={RING_RADIUS}
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
            />
          </svg>
          <span className={styles.ringSeconds}>{windowState.remainingSeconds}s</span>
        </div>

        <div className={styles.codeDigitsBlock}>
          <span className={styles.codeDigits} data-testid="totp-revealed-code">
            {formatTotpCodeDisplay(code)}
          </span>
          <span className={styles.codeCaption}>
            Clears automatically in {windowState.remainingSeconds}s when the {periodSeconds}s period
            rolls over
          </span>
        </div>
      </div>

      <div className={styles.codeActions}>
        <button type="button" className={shared.buttonPrimary} onClick={() => void handleCopy()}>
          Copy code
        </button>
        <button type="button" className={shared.buttonSecondary} onClick={onClear}>
          Hide code
        </button>
      </div>
    </div>
  );
}
