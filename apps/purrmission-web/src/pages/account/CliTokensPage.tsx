import { useCallback, useEffect, useMemo, useState } from 'react';
import { isApiError } from '../../api/client.js';
import type { ExactCapabilitySummaryDTO } from '../../api/types.js';
import {
  buildSelfSubjectFallbackSummary,
  formatTimestamp,
  isTimestampExpired,
  listOwnCliTokens,
  revokeOwnCliToken,
  rotateOwnCliToken,
} from '../../api/vault.api.js';
import type { CliTokenMetadataDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, ModalDialog } from '../../components/primitives/ModalDialog.js';
import { ResponsiveTable } from '../../components/primitives/ResponsiveTable.js';
import type { ResponsiveTableColumn } from '../../components/primitives/ResponsiveTable.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { CLI_TOKEN_WIPE_SECONDS } from '../totp/totpTimer.js';
import shared from '../vaultShared.module.css';
import styles from './account.module.css';

interface RotatedTokenDisplay {
  plaintext: string;
  credential: CliTokenMetadataDTO;
}

export function CliTokensPage() {
  const { api, session, status } = useAuth();
  const { notify } = useToast();

  const [tokens, setTokens] = useState<readonly CliTokenMetadataDTO[]>([]);
  const [responseCapabilities, setResponseCapabilities] =
    useState<ExactCapabilitySummaryDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Rotate confirmation & one-time plaintext display
  const [rotateTarget, setRotateTarget] = useState<CliTokenMetadataDTO | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotatedToken, setRotatedToken] = useState<RotatedTokenDisplay | null>(null);
  const [plaintextSecondsLeft, setPlaintextSecondsLeft] = useState(0);

  // Revoke confirmation
  const [revokeTarget, setRevokeTarget] = useState<CliTokenMetadataDTO | null>(null);
  const [revoking, setRevoking] = useState(false);

  const clearRotatedPlaintext = useCallback(() => {
    setRotatedToken(null);
    setPlaintextSecondsLeft(0);
  }, []);

  const loadTokens = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        const result = await listOwnCliTokens(api, signal);
        setTokens(result.items);
        setResponseCapabilities(result.capabilities ?? null);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setTokens([]);
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load Pawthy CLI token inventory.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadTokens(controller.signal);
    return () => {
      controller.abort();
      clearRotatedPlaintext();
    };
  }, [loadTokens, clearRotatedPlaintext]);

  // Wipe ephemeral rotated token plaintext immediately on 401/logout.
  useEffect(() => {
    if (status !== 'authenticated') {
      clearRotatedPlaintext();
      return;
    }
    return api.registerCacheInvalidator(() => {
      clearRotatedPlaintext();
      setTokens([]);
      setResponseCapabilities(null);
      setRotateTarget(null);
      setRevokeTarget(null);
    });
  }, [api, status, clearRotatedPlaintext]);

  // Auto-clear one-time rotated token plaintext after countdown expires.
  useEffect(() => {
    if (!rotatedToken) return;
    if (plaintextSecondsLeft <= 0) {
      clearRotatedPlaintext();
      notify({
        message: 'Cleared one-time rotated CLI token from the screen.',
        tone: 'neutral',
        durationMs: 4000,
      });
      return;
    }
    const timer = window.setInterval(() => {
      setPlaintextSecondsLeft((prev) => {
        if (prev <= 1) {
          clearRotatedPlaintext();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [rotatedToken, plaintextSecondsLeft, clearRotatedPlaintext, notify]);

  const subjectId = session?.discordUserId ?? '';
  const subjectTarget = useMemo(
    () => (subjectId ? ({ type: 'SUBJECT', id: subjectId } as const) : undefined),
    [subjectId]
  );

  const effectiveCapabilities: ExactCapabilitySummaryDTO | null = useMemo(() => {
    if (responseCapabilities) return responseCapabilities;
    if (session?.capabilities) return session.capabilities;
    if (!subjectId) return null;
    return buildSelfSubjectFallbackSummary(subjectId, ['token.manage-own']);
  }, [responseCapabilities, session?.capabilities, subjectId]);

  const handleRotateConfirm = async () => {
    if (!rotateTarget) return;
    const target = rotateTarget;
    setRotating(true);
    try {
      const result = await rotateOwnCliToken(api, target.id);
      setRotateTarget(null);
      setRotatedToken(result);
      setPlaintextSecondsLeft(CLI_TOKEN_WIPE_SECONDS);
      notify({
        message: `Rotated CLI token "${target.name}". The previous token is now revoked.`,
        tone: 'approved',
        durationMs: 5000,
      });
      void loadTokens();
    } catch (error: unknown) {
      setRotateTarget(null);
      notify({
        message: isApiError(error) ? error.message : 'Unable to rotate Pawthy CLI token.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setRotating(false);
    }
  };

  const handleRevokeConfirm = async () => {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevoking(true);
    try {
      await revokeOwnCliToken(api, target.id);
      setRevokeTarget(null);
      notify({
        message: `Revoked Pawthy CLI token "${target.name}".`,
        tone: 'neutral',
        durationMs: 4500,
      });
      void loadTokens();
    } catch (error: unknown) {
      setRevokeTarget(null);
      notify({
        message: isApiError(error) ? error.message : 'Unable to revoke Pawthy CLI token.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setRevoking(false);
    }
  };

  const handleCopyPlaintext = async () => {
    if (!rotatedToken) return;
    try {
      await navigator.clipboard.writeText(rotatedToken.plaintext);
      notify({
        message:
          'Copied rotated CLI token to clipboard. Clear your clipboard manually after updating Pawthy.',
        tone: 'neutral',
        durationMs: 6000,
      });
    } catch {
      notify({
        message: 'Clipboard access was blocked. Copy the rotated token manually.',
        tone: 'denied',
        durationMs: 5000,
      });
    }
  };

  const nowMs = Date.now();

  const columns: readonly ResponsiveTableColumn<CliTokenMetadataDTO>[] = [
    {
      id: 'name',
      header: 'Token',
      render: (row) => (
        <div className={styles.sessionLabel}>
          <span>{row.name}</span>
          <span className={`${shared.mutedMeta} ${shared.mono}`}>{row.id}</span>
        </div>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      render: (row) => {
        if (row.revokedAt) {
          return (
            <div>
              <span className={shared.statusDenied}>Revoked</span>
              <span className={shared.mutedMeta}>{formatTimestamp(row.revokedAt)}</span>
            </div>
          );
        }
        if (isTimestampExpired(row.expiresAt, nowMs)) {
          return <span className={shared.statusMuted}>Expired</span>;
        }
        return <span className={shared.statusApproved}>Active</span>;
      },
    },
    {
      id: 'createdAt',
      header: 'Created',
      render: (row) => <span className={shared.tabular}>{formatTimestamp(row.createdAt)}</span>,
    },
    {
      id: 'lastUsedAt',
      header: 'Last used',
      render: (row) => (
        <span className={shared.tabular}>
          {row.lastUsedAt ? formatTimestamp(row.lastUsedAt) : 'Never used'}
        </span>
      ),
    },
    {
      id: 'expiresAt',
      header: 'Expires',
      render: (row) => (
        <span className={shared.tabular}>
          {row.expiresAt ? formatTimestamp(row.expiresAt) : 'No expiry'}
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      align: 'end',
      render: (row) => {
        const active = !row.revokedAt && !isTimestampExpired(row.expiresAt, nowMs);
        if (!active) {
          return <span className={shared.statusMuted}>Inactive</span>;
        }
        return (
          <CapabilityGate
            summary={row.capabilities ?? effectiveCapabilities}
            capability="token.manage-own"
            expectedTarget={row.capabilities ? undefined : subjectTarget}
          >
            <div className={shared.tableActions}>
              <button
                type="button"
                className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
                disabled={rotating || revoking}
                onClick={() => setRotateTarget(row)}
              >
                Rotate
              </button>
              <button
                type="button"
                className={`${shared.buttonDestructive} ${shared.buttonCompact}`}
                disabled={rotating || revoking}
                onClick={() => setRevokeTarget(row)}
              >
                Revoke
              </button>
            </div>
          </CapabilityGate>
        );
      },
    },
  ];

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            CLI tokens
          </h1>
          <p className={shared.summary}>
            Inventory of Pawthy CLI tokens issued to your Discord account. Inventory metadata never
            contains token plaintext, prefixes, or digests.
          </p>
        </div>
      </div>

      {errorMessage ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadTokens()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className={shared.loadingState}>Loading Pawthy CLI tokens...</p>
      ) : (
        <ResponsiveTable
          caption="Pawthy CLI token metadata inventory"
          hideCaption
          columns={columns}
          rows={tokens}
          getRowKey={(row) => row.id}
          emptyMessage="No Pawthy CLI tokens have been issued for your account."
        />
      )}

      {/* Rotate Confirmation Dialog */}
      <ConfirmDialog
        open={rotateTarget !== null}
        title="Rotate Pawthy CLI token"
        description={
          rotateTarget
            ? `Rotate "${rotateTarget.name}"? The existing token will be revoked immediately and replaced with a new token displayed once.`
            : 'Rotate this Pawthy CLI token?'
        }
        confirmLabel={rotating ? 'Rotating...' : 'Rotate token'}
        onConfirm={() => void handleRotateConfirm()}
        onCancel={() => setRotateTarget(null)}
      />

      {/* One-Time Plaintext Rotated Token Dialog */}
      <ModalDialog
        open={rotatedToken !== null}
        title="New Pawthy CLI token"
        closedBy="none"
        showCloseButton={false}
        onClose={clearRotatedPlaintext}
        footer={
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              onClick={() => void handleCopyPlaintext()}
            >
              Copy token
            </button>
            <button type="button" className={shared.buttonPrimary} onClick={clearRotatedPlaintext}>
              I have stored this token
            </button>
          </>
        }
      >
        {rotatedToken ? (
          <div className={shared.form}>
            <div className={`${shared.inlineAlert} ${shared.inlineAlertWarning}`}>
              <span>
                One-time display (Cache-Control: no-store). This token cannot be retrieved again
                after you close this dialog. Copying exposes plaintext to your system clipboard.
              </span>
            </div>

            <div className={styles.tokenPlaintextBox}>
              <span className={shared.definitionTerm}>
                Replacement token for {rotatedToken.credential.name}
              </span>
              <span className={styles.tokenPlaintextValue} data-testid="rotated-cli-token">
                {rotatedToken.plaintext}
              </span>
              <div className={styles.tokenPlaintextFooter}>
                <span>Token ID: {rotatedToken.credential.id}</span>
                <span>Clears automatically in {plaintextSecondsLeft}s</span>
              </div>
            </div>
          </div>
        ) : null}
      </ModalDialog>

      {/* Revoke Confirmation Dialog */}
      <ConfirmDialog
        open={revokeTarget !== null}
        title="Revoke Pawthy CLI token"
        description={
          revokeTarget
            ? `Revoke "${revokeTarget.name}" permanently? Any Pawthy CLI client using this token will lose access immediately.`
            : 'Revoke this Pawthy CLI token permanently?'
        }
        confirmLabel={revoking ? 'Revoking...' : 'Revoke token'}
        destructive
        onConfirm={() => void handleRevokeConfirm()}
        onCancel={() => setRevokeTarget(null)}
      />
    </section>
  );
}
