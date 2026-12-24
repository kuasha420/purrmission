import { useCallback, useEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import {
  formatTimestamp,
  getPersonalTotpAccount,
  revealPersonalTotpCode,
} from '../../api/vault.api.js';
import type { PersonalTOTPMetadataDTO } from '../../api/vault.api.js';
import type { PolicyTarget } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import { TotpCodeRing } from './TotpCodeRing.js';
import { TotpLinkConsentDialog } from './TotpLinkConsentDialog.js';
import { TotpManageDialogs } from './TotpManageDialogs.js';
import { TotpRecoveryDialog } from './TotpRecoveryDialog.js';
import { TOTP_PERIOD_SECONDS, resolveTotpExpiryMs } from './totpTimer.js';
import { useDialogState } from './useDialogState.js';
import shared from '../vaultShared.module.css';

interface RevealedCodeState {
  code: string;
  expiresAtMs: number;
  periodSeconds: number;
}

export function TotpAccountDetailPage() {
  const { accountId = '' } = useParams();
  const { api, session, status, startRecentAuth } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [account, setAccount] = useState<PersonalTOTPMetadataDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Ephemeral revealed TOTP code state (never persisted, auto-cleared at 0s / unmount / 401 / logout)
  const [revealedCode, setRevealedCode] = useState<RevealedCodeState | null>(null);
  const [revealingCode, setRevealingCode] = useState(false);

  // Modal dialog open states
  const [consentOpen, openConsentDialog, closeConsentDialog] = useDialogState();
  const [recoveryOpen, openRecoveryDialog, closeRecoveryDialog] = useDialogState();
  const [editOpen, openEditDialog, closeEditDialog] = useDialogState();
  const [deleteOpen, openDeleteDialog, closeDeleteDialog] = useDialogState();

  const expectedTarget: PolicyTarget = { type: 'TOTP_ACCOUNT', id: accountId };

  const clearEphemeralSecrets = useCallback(() => {
    setRevealedCode(null);
  }, []);

  const loadAccount = useCallback(
    async (signal?: AbortSignal) => {
      if (!accountId) {
        setErrorMessage('Missing TOTP account identifier.');
        setLoading(false);
        return;
      }
      setLoading(true);
      setErrorMessage(null);
      try {
        const data = await getPersonalTotpAccount(api, accountId, signal);
        setAccount(data);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setAccount(null);
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load this personal TOTP account.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, accountId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAccount(controller.signal);
    return () => {
      controller.abort();
      clearEphemeralSecrets();
      closeRecoveryDialog();
      closeConsentDialog();
      closeEditDialog();
      closeDeleteDialog();
    };
  }, [
    loadAccount,
    clearEphemeralSecrets,
    closeRecoveryDialog,
    closeConsentDialog,
    closeEditDialog,
    closeDeleteDialog,
  ]);

  // Wipe revealed TOTP codes immediately on 401 or logout.
  useEffect(() => {
    if (status !== 'authenticated') {
      clearEphemeralSecrets();
      return;
    }
    return api.registerCacheInvalidator(() => {
      clearEphemeralSecrets();
      setAccount(null);
    });
  }, [api, status, clearEphemeralSecrets]);

  const handleRevealCode = async () => {
    if (!account) return;
    setRevealingCode(true);
    try {
      const result = await revealPersonalTotpCode(api, account.id);
      const periodSeconds = result.periodSeconds ?? TOTP_PERIOD_SECONDS;
      const expiresAtMs = resolveTotpExpiryMs(Date.now(), result.expiresAtUnix, periodSeconds);
      setRevealedCode({
        code: result.code,
        expiresAtMs,
        periodSeconds,
      });
    } catch (error: unknown) {
      notify({
        message: isApiError(error) ? error.message : 'Unable to generate TOTP code.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setRevealingCode(false);
    }
  };

  const handleCodeExpire = useCallback(() => {
    setRevealedCode(null);
    notify({
      message: 'Revealed TOTP code cleared after the 30-second period rolled over.',
      tone: 'neutral',
      durationMs: 4000,
    });
  }, [notify]);

  const handleCodeClear = useCallback(() => {
    setRevealedCode(null);
  }, []);

  const handleBackClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition('/totp');
  };

  const currentPath = `/totp/${encodeURIComponent(accountId)}`;

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <Link to="/totp" className={shared.backLink} onClick={handleBackClick}>
            Back to Personal TOTP
          </Link>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            {account ? account.accountName : 'Personal TOTP account'}
          </h1>
          <p className={shared.summary}>
            Custody metadata, explicit code generation, link consent issuance, and recovery key
            access for this personal authenticator.
          </p>
        </div>

        {account ? (
          <div className={shared.headerActions}>
            <CapabilityGate
              summary={account.capabilities}
              capability="totp.account.manage"
              expectedTarget={expectedTarget}
            >
              <button type="button" className={shared.buttonSecondary} onClick={openEditDialog}>
                Rename account
              </button>
              <button type="button" className={shared.buttonDestructive} onClick={openDeleteDialog}>
                Delete account
              </button>
            </CapabilityGate>
          </div>
        ) : null}
      </div>

      {loading ? (
        <p className={shared.loadingState}>Loading personal TOTP account...</p>
      ) : errorMessage || !account ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage ?? 'Personal TOTP account not found.'}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadAccount()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          <div className={shared.surface}>
            <h2 className={shared.sectionTitle}>Account metadata</h2>
            <dl className={shared.definitionGrid}>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Issuer</dt>
                <dd className={shared.definitionValue}>{account.issuer ?? 'Not specified'}</dd>
              </div>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Account ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{account.id}</dd>
              </div>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Seed version</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>
                  {account.accountVersion}
                </dd>
              </div>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Created</dt>
                <dd className={shared.definitionValue}>{formatTimestamp(account.createdAt)}</dd>
              </div>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Last updated</dt>
                <dd className={shared.definitionValue}>{formatTimestamp(account.updatedAt)}</dd>
              </div>
            </dl>
          </div>

          <section className={shared.section}>
            <div className={shared.sectionHeader}>
              <div>
                <h2 className={shared.sectionTitle}>One-time 6-digit code</h2>
                <p className={shared.sectionSubtitle}>
                  Codes are never preloaded. Reveal generates a live code for the current 30-second
                  window and wipes it automatically when the period rolls over.
                </p>
              </div>
            </div>

            <CapabilityGate
              summary={account.capabilities}
              capability="totp.code.read"
              expectedTarget={expectedTarget}
              renderDisabled={(reason) => <p className={shared.hint}>{reason}</p>}
            >
              {revealedCode ? (
                <TotpCodeRing
                  code={revealedCode.code}
                  expiresAtMs={revealedCode.expiresAtMs}
                  periodSeconds={revealedCode.periodSeconds}
                  onExpire={handleCodeExpire}
                  onClear={handleCodeClear}
                />
              ) : (
                <div>
                  <button
                    type="button"
                    className={shared.buttonPrimary}
                    disabled={revealingCode}
                    onClick={() => void handleRevealCode()}
                  >
                    {revealingCode ? 'Generating code...' : 'Reveal 6-digit code'}
                  </button>
                </div>
              )}
            </CapabilityGate>
          </section>

          <section className={shared.section}>
            <div className={shared.sectionHeader}>
              <div>
                <h2 className={shared.sectionTitle}>Resource link consent</h2>
                <p className={shared.sectionSubtitle}>
                  Issue a one-time consent token authorizing a specific resource owner to link this
                  account to a resource under an explicit delegation policy.
                </p>
              </div>
              <CapabilityGate
                summary={account.capabilities}
                capability="totp.account.manage"
                expectedTarget={expectedTarget}
              >
                <button
                  type="button"
                  className={shared.buttonSecondary}
                  onClick={openConsentDialog}
                >
                  Create link consent
                </button>
              </CapabilityGate>
            </div>
          </section>

          <section className={shared.section}>
            <div className={shared.sectionHeader}>
              <div>
                <h2 className={shared.sectionTitle}>Backup recovery key</h2>
                <p className={shared.sectionSubtitle}>
                  Only the personal TOTP custody owner may view the recovery key. Requires Discord
                  sign-in confirmation within the last 5 minutes and clears automatically after 30
                  seconds.
                </p>
              </div>
            </div>

            <CapabilityGate
              summary={account.capabilities}
              capability="totp.recovery.read"
              expectedTarget={expectedTarget}
              requireRecentAuth
              renderDisabled={(reason, requiresRecentAuth) => (
                <div className={`${shared.inlineAlert} ${shared.inlineAlertWarning}`}>
                  <span>{reason}</span>
                  {requiresRecentAuth ? (
                    <button
                      type="button"
                      className={`${shared.buttonPrimary} ${shared.buttonCompact}`}
                      onClick={() => startRecentAuth(currentPath)}
                    >
                      Confirm recent sign-in
                    </button>
                  ) : null}
                </div>
              )}
            >
              <div>
                <button
                  type="button"
                  className={shared.buttonSecondary}
                  onClick={openRecoveryDialog}
                >
                  Reveal recovery key
                </button>
              </div>
            </CapabilityGate>
          </section>
        </>
      )}

      <TotpLinkConsentDialog
        open={consentOpen}
        accountId={account?.id ?? null}
        defaultOwnerId={session?.discordUserId ?? ''}
        onClose={closeConsentDialog}
      />

      <TotpRecoveryDialog
        open={recoveryOpen}
        accountId={account?.id ?? null}
        currentPath={currentPath}
        onClose={closeRecoveryDialog}
      />

      <TotpManageDialogs
        account={account}
        editOpen={editOpen}
        onEditClose={closeEditDialog}
        onUpdated={setAccount}
        deleteOpen={deleteOpen}
        onDeleteClose={closeDeleteDialog}
        onDeleted={clearEphemeralSecrets}
      />
    </section>
  );
}
