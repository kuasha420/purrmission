import { useCallback, useEffect, useState } from 'react';
import {
  redeemApprovedGrant,
  type ApprovalRequestDTO,
  type GrantRedemptionResult,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog, useToast } from '../../components/primitives/index.js';
import {
  createEphemeralSecretEntry,
  formatActionLabel,
  formatRequestTargetSummary,
  type EphemeralSecretEntry,
} from '../ops.helpers.js';
import styles from '../ops.module.css';
import { EphemeralSecretCard, ErrorNotice } from '../ops.shared.js';

export interface GrantRedeemDialogProps {
  request: ApprovalRequestDTO | null;
  onClose: () => void;
  onRedeemed?: () => void;
}

export function GrantRedeemDialog({ request, onClose, onRedeemed }: GrantRedeemDialogProps) {
  const { api } = useAuth();
  const { notify } = useToast();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [revealedEntries, setRevealedEntries] = useState<EphemeralSecretEntry[]>([]);

  const clearAndClose = useCallback(() => {
    setRevealedEntries([]);
    setError(null);
    setSubmitting(false);
    onClose();
  }, [onClose]);

  useEffect(() => {
    const unsubscribe = api.registerCacheInvalidator(() => {
      setRevealedEntries([]);
    });
    return () => {
      unsubscribe();
      setRevealedEntries([]);
    };
  }, [api]);

  useEffect(() => {
    if (!request) {
      setRevealedEntries([]);
      setError(null);
      setSubmitting(false);
    }
  }, [request]);

  const handleRedeem = async () => {
    if (!request) return;
    setSubmitting(true);
    setError(null);
    try {
      const result: GrantRedemptionResult = await redeemApprovedGrant(api, request);
      const nowMs = Date.now();
      const nextEntries: EphemeralSecretEntry[] = [];

      if (result.kind === 'secrets') {
        for (const [key, value] of Object.entries(result.secrets)) {
          nextEntries.push(createEphemeralSecretEntry(key, value, nowMs));
        }
      } else if (result.kind === 'field') {
        nextEntries.push(createEphemeralSecretEntry(result.name, result.value, nowMs));
      } else if (result.kind === 'totp') {
        const ttlMs =
          typeof result.remainingSeconds === 'number' && result.remainingSeconds > 0
            ? Math.min(30_000, result.remainingSeconds * 1000)
            : 30_000;
        nextEntries.push(createEphemeralSecretEntry('TOTP code', result.code, nowMs, ttlMs));
      }

      setRevealedEntries(nextEntries);
      onRedeemed?.();
      notify({
        message: 'One-time grant redeemed. Revealed values clear automatically after 30 seconds.',
        tone: 'approved',
        durationMs: 6000,
      });
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleClearKey = useCallback((key: string) => {
    setRevealedEntries((prev) => prev.filter((item) => item.key !== key));
  }, []);

  return (
    <ModalDialog
      open={Boolean(request)}
      title="Redeem one-time approval grant"
      closedBy={revealedEntries.length > 0 ? 'none' : 'closerequest'}
      onClose={clearAndClose}
      footer={
        revealedEntries.length > 0 ? (
          <button type="button" className={styles.buttonPrimary} onClick={clearAndClose}>
            Clear and close
          </button>
        ) : (
          <>
            <button type="button" className={styles.buttonSecondary} onClick={clearAndClose}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.buttonPrimary}
              disabled={submitting || !request}
              onClick={() => void handleRedeem()}
            >
              {submitting ? 'Redeeming...' : 'Redeem grant'}
            </button>
          </>
        )
      }
    >
      {request ? (
        <div className={styles.section}>
          <p className={styles.sectionDescription}>
            Redeeming sends a single POST reveal bound to this exact grant and consumes it
            immediately. Values are held in memory only and cleared after 30 seconds.
          </p>

          <dl className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Action</dt>
              <dd className={styles.metaValue}>{formatActionLabel(request.action)}</dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Target</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>
                {formatRequestTargetSummary(request.target)}
              </dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Request ID</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>{request.id}</dd>
            </div>
            {request.grant ? (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Grant ID</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>{request.grant.id}</dd>
              </div>
            ) : null}
          </dl>

          <ErrorNotice error={error} />

          {revealedEntries.map((entry) => (
            <EphemeralSecretCard key={entry.key} entry={entry} onClear={handleClearKey} />
          ))}
        </div>
      ) : null}
    </ModalDialog>
  );
}
