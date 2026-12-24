import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import { revealPersonalTotpRecoveryKey } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { RECOVERY_KEY_WIPE_SECONDS } from './totpTimer.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

export interface TotpRecoveryDialogProps {
  open: boolean;
  accountId: string | null;
  currentPath: string;
  onClose: () => void;
}

export function TotpRecoveryDialog({
  open,
  accountId,
  currentPath,
  onClose,
}: TotpRecoveryDialogProps) {
  const { api, status, startRecentAuth } = useAuth();
  const { notify } = useToast();

  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [revealingRecovery, setRevealingRecovery] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryNeedsRecentAuth, setRecoveryNeedsRecentAuth] = useState(false);
  const [revealedRecoveryKey, setRevealedRecoveryKey] = useState<string | null>(null);
  const [recoverySecondsLeft, setRecoverySecondsLeft] = useState(0);

  const clearRecoverySecret = useCallback(() => {
    setRevealedRecoveryKey(null);
    setRecoverySecondsLeft(0);
    setRecoveryConfirmed(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    setRecoveryConfirmed(false);
    setRecoveryError(null);
    setRecoveryNeedsRecentAuth(false);
    setRevealedRecoveryKey(null);
    setRecoverySecondsLeft(0);
  }, [open]);

  // Clear revealed recovery key on unmount.
  useEffect(() => {
    return () => {
      clearRecoverySecret();
    };
  }, [clearRecoverySecret]);

  // Wipe revealed recovery key immediately on 401 or logout.
  useEffect(() => {
    if (status !== 'authenticated') {
      clearRecoverySecret();
      return;
    }
    return api.registerCacheInvalidator(() => {
      clearRecoverySecret();
    });
  }, [api, status, clearRecoverySecret]);

  // 30-second auto-wipe countdown for revealed recovery key.
  useEffect(() => {
    if (revealedRecoveryKey === null) return;
    if (recoverySecondsLeft <= 0) {
      setRevealedRecoveryKey(null);
      setRecoveryConfirmed(false);
      return;
    }
    const timer = window.setInterval(() => {
      setRecoverySecondsLeft((prev) => {
        if (prev <= 1) {
          setRevealedRecoveryKey(null);
          setRecoveryConfirmed(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [revealedRecoveryKey, recoverySecondsLeft]);

  const handleClose = () => {
    clearRecoverySecret();
    setRecoveryError(null);
    setRecoveryNeedsRecentAuth(false);
    onClose();
  };

  const handleRevealRecovery = async (event: FormEvent) => {
    event.preventDefault();
    if (!accountId || !recoveryConfirmed) return;
    setRecoveryError(null);
    setRecoveryNeedsRecentAuth(false);
    setRevealingRecovery(true);

    try {
      const result = await revealPersonalTotpRecoveryKey(api, accountId);
      if (!result.recoveryKey) {
        setRecoveryError('No backup recovery key is stored for this personal TOTP account.');
        return;
      }
      setRevealedRecoveryKey(result.recoveryKey);
      setRecoverySecondsLeft(RECOVERY_KEY_WIPE_SECONDS);
    } catch (error: unknown) {
      if (isApiError(error) && error.code === 'RECENT_AUTH_REQUIRED') {
        setRecoveryNeedsRecentAuth(true);
        setRecoveryError(
          'Your last Discord sign-in confirmation is older than 5 minutes. Confirm your sign-in to reveal the recovery key.'
        );
      } else {
        setRecoveryError(isApiError(error) ? error.message : 'Unable to reveal recovery key.');
      }
    } finally {
      setRevealingRecovery(false);
    }
  };

  const handleCopyRecoveryKey = async () => {
    if (!revealedRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(revealedRecoveryKey);
      notify({
        message:
          'Recovery key copied to clipboard. Clear your clipboard manually after storing it safely.',
        tone: 'neutral',
        durationMs: 6000,
      });
    } catch {
      notify({
        message: 'Clipboard access was blocked. Copy the recovery key manually.',
        tone: 'denied',
        durationMs: 5000,
      });
    }
  };

  return (
    <ModalDialog
      open={open}
      title="Reveal backup recovery key"
      closedBy="closerequest"
      onClose={handleClose}
      footer={
        revealedRecoveryKey !== null ? (
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              onClick={() => void handleCopyRecoveryKey()}
            >
              Copy recovery key
            </button>
            <button type="button" className={shared.buttonPrimary} onClick={handleClose}>
              Hide and close
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={revealingRecovery}
              onClick={handleClose}
            >
              Cancel
            </button>
            {recoveryNeedsRecentAuth ? (
              <button
                type="button"
                className={shared.buttonPrimary}
                onClick={() => startRecentAuth(currentPath)}
              >
                Confirm recent sign-in
              </button>
            ) : (
              <button
                type="submit"
                form="recovery-reveal-form"
                className={shared.buttonDestructive}
                disabled={!recoveryConfirmed || revealingRecovery}
              >
                {revealingRecovery ? 'Revealing...' : 'Reveal recovery key'}
              </button>
            )}
          </>
        )
      }
    >
      {revealedRecoveryKey !== null ? (
        <div className={shared.form}>
          <div className={`${shared.inlineAlert} ${shared.inlineAlertWarning}`}>
            <span>
              Clipboard exposure warning: copying this key places plaintext recovery material on
              your system clipboard until overwritten.
            </span>
          </div>

          <div className={styles.secretRevealBox}>
            <span className={shared.definitionTerm}>Backup recovery key</span>
            <span className={styles.secretRevealValue} data-testid="totp-recovery-key">
              {revealedRecoveryKey}
            </span>
            <div className={styles.secretRevealFooter}>
              <span>Clears automatically in {recoverySecondsLeft}s</span>
            </div>
          </div>
        </div>
      ) : (
        <form id="recovery-reveal-form" className={shared.form} onSubmit={handleRevealRecovery}>
          <div className={`${shared.inlineAlert} ${shared.inlineAlertWarning}`}>
            <span>
              Revealing a backup recovery key is durably audited. Copying it exposes plaintext
              material to your system clipboard. The displayed value clears after 30 seconds.
            </span>
          </div>

          <label className={shared.checkboxRow}>
            <input
              type="checkbox"
              checked={recoveryConfirmed}
              onChange={(event) => setRecoveryConfirmed(event.target.checked)}
            />
            <span>
              I confirm I am in a private environment and understand the clipboard exposure risk.
            </span>
          </label>

          {recoveryError ? (
            <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
              {recoveryError}
            </div>
          ) : null}
        </form>
      )}
    </ModalDialog>
  );
}
