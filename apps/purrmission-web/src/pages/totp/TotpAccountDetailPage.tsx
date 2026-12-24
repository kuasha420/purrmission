import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import {
  createTotpLinkConsent,
  deletePersonalTotpAccount,
  formatTimestamp,
  getPersonalTotpAccount,
  revealPersonalTotpCode,
  revealPersonalTotpRecoveryKey,
  updatePersonalTotpAccount,
} from '../../api/vault.api.js';
import type { PersonalTOTPMetadataDTO, TotpLinkConsentDTO } from '../../api/vault.api.js';
import type { PolicyTarget } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import { TotpCodeRing } from './TotpCodeRing.js';
import {
  RECOVERY_KEY_WIPE_SECONDS,
  TOTP_PERIOD_SECONDS,
  resolveTotpExpiryMs,
} from './totpTimer.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

const AUTH_FAMILY_OPTIONS = ['WEB_SESSION', 'PAWTHY_CLI', 'DISCORD'] as const;
const AUDIENCE_OPTIONS = ['purrmission-web', 'cli', 'discord'] as const;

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

  // Create Link Consent dialog state
  const [consentOpen, setConsentOpen] = useState(false);
  const [consentResourceId, setConsentResourceId] = useState('');
  const [consentOwnerId, setConsentOwnerId] = useState('');
  const [allowDelegation, setAllowDelegation] = useState(false);
  const [selectedFamilies, setSelectedFamilies] = useState<string[]>(['WEB_SESSION']);
  const [selectedAudiences, setSelectedAudiences] = useState<string[]>(['purrmission-web']);
  const [maxGrantTtl, setMaxGrantTtl] = useState('300');
  const [creatingConsent, setCreatingConsent] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [createdConsent, setCreatedConsent] = useState<TotpLinkConsentDTO | null>(null);

  // Recovery key reveal dialog state (recent-auth gated + explicit confirmation + 30s auto-wipe)
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [revealingRecovery, setRevealingRecovery] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryNeedsRecentAuth, setRecoveryNeedsRecentAuth] = useState(false);
  const [revealedRecoveryKey, setRevealedRecoveryKey] = useState<string | null>(null);
  const [recoverySecondsLeft, setRecoverySecondsLeft] = useState(0);

  // Rename / update dialog state
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editIssuer, setEditIssuer] = useState('');
  const [editDirtyWarning, setEditDirtyWarning] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Delete confirmation dialog state
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const expectedTarget: PolicyTarget = { type: 'TOTP_ACCOUNT', id: accountId };

  const clearEphemeralSecrets = useCallback(() => {
    setRevealedCode(null);
    setRevealedRecoveryKey(null);
    setRecoverySecondsLeft(0);
    setRecoveryConfirmed(false);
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
    };
  }, [loadAccount, clearEphemeralSecrets]);

  // Wipe revealed TOTP codes and recovery keys immediately on 401 or logout.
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

  const openConsentDialog = () => {
    setConsentResourceId('');
    setConsentOwnerId(session?.discordUserId ?? '');
    setAllowDelegation(false);
    setSelectedFamilies(['WEB_SESSION']);
    setSelectedAudiences(['purrmission-web']);
    setMaxGrantTtl('300');
    setConsentError(null);
    setCreatedConsent(null);
    setConsentOpen(true);
  };

  const toggleSelection = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  const handleCreateConsent = async (event: FormEvent) => {
    event.preventDefault();
    if (!account) return;
    setConsentError(null);

    const trimmedResourceId = consentResourceId.trim();
    const trimmedOwnerId = consentOwnerId.trim();
    if (!trimmedResourceId || !trimmedOwnerId) {
      setConsentError('Resource ID and initiating resource owner Discord ID are required.');
      return;
    }

    let delegationPolicy: {
      allowDelegation: boolean;
      allowedOperations?: readonly ['totp.code.read'];
      allowedAuthFamilies?: readonly string[];
      allowedAudiences?: readonly string[];
      maxGrantTtlSeconds?: number;
    } = { allowDelegation: false };

    if (allowDelegation) {
      const parsedTtl = Number(maxGrantTtl);
      if (!Number.isInteger(parsedTtl) || parsedTtl < 1 || parsedTtl > 300) {
        setConsentError('Maximum grant TTL must be a whole number between 1 and 300 seconds.');
        return;
      }
      if (selectedFamilies.length === 0 || selectedAudiences.length === 0) {
        setConsentError(
          'Select at least one allowed authentication family and one allowed audience.'
        );
        return;
      }
      delegationPolicy = {
        allowDelegation: true,
        allowedOperations: ['totp.code.read'],
        allowedAuthFamilies: selectedFamilies,
        allowedAudiences: selectedAudiences,
        maxGrantTtlSeconds: parsedTtl,
      };
    }

    setCreatingConsent(true);
    try {
      const consent = await createTotpLinkConsent(api, account.id, {
        resourceId: trimmedResourceId,
        initiatingResourceOwnerId: trimmedOwnerId,
        delegationPolicy,
      });
      setCreatedConsent(consent);
      notify({
        message: 'Created one-time link consent.',
        tone: 'approved',
        durationMs: 4500,
      });
    } catch (error: unknown) {
      setConsentError(isApiError(error) ? error.message : 'Unable to create link consent.');
    } finally {
      setCreatingConsent(false);
    }
  };

  const handleRevealRecovery = async (event: FormEvent) => {
    event.preventDefault();
    if (!account || !recoveryConfirmed) return;
    setRecoveryError(null);
    setRecoveryNeedsRecentAuth(false);
    setRevealingRecovery(true);

    try {
      const result = await revealPersonalTotpRecoveryKey(api, account.id);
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

  const handleCopyConsentId = async (consentId: string) => {
    try {
      await navigator.clipboard.writeText(consentId);
      notify({
        message: 'Copied link consent ID to clipboard.',
        tone: 'neutral',
        durationMs: 4000,
      });
    } catch {
      notify({
        message: 'Clipboard access was blocked. Copy the consent ID manually.',
        tone: 'denied',
        durationMs: 4000,
      });
    }
  };

  const openEditDialog = () => {
    if (!account) return;
    setEditName(account.accountName);
    setEditIssuer(account.issuer ?? '');
    setEditError(null);
    setEditDirtyWarning(false);
    setEditOpen(true);
  };

  const isEditDirty =
    account !== null &&
    (editName.trim() !== account.accountName || editIssuer.trim() !== (account.issuer ?? ''));

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!account) return;
    setEditError(null);

    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError('Account name cannot be empty.');
      return;
    }

    setSavingEdit(true);
    try {
      const updated = await updatePersonalTotpAccount(api, account.id, {
        accountName: trimmedName,
        issuer: editIssuer.trim() ? editIssuer.trim() : null,
      });
      setAccount(updated);
      setEditOpen(false);
      setEditDirtyWarning(false);
      notify({
        message: `Updated "${updated.accountName}".`,
        tone: 'approved',
        durationMs: 4000,
      });
    } catch (error: unknown) {
      setEditError(isApiError(error) ? error.message : 'Unable to update TOTP account.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!account) return;
    setDeleting(true);
    try {
      await deletePersonalTotpAccount(api, account.id);
      clearEphemeralSecrets();
      setDeleteOpen(false);
      notify({
        message: `Deleted personal TOTP account "${account.accountName}".`,
        tone: 'neutral',
        durationMs: 4500,
      });
      void navigateWithTransition('/totp');
    } catch (error: unknown) {
      setDeleteOpen(false);
      notify({
        message: isApiError(error) ? error.message : 'Unable to delete TOTP account.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setDeleting(false);
    }
  };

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
              <button
                type="button"
                className={shared.buttonDestructive}
                disabled={deleting}
                onClick={() => setDeleteOpen(true)}
              >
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
                  onClick={() => {
                    setRecoveryConfirmed(false);
                    setRecoveryError(null);
                    setRecoveryNeedsRecentAuth(false);
                    setRevealedRecoveryKey(null);
                    setRecoverySecondsLeft(0);
                    setRecoveryOpen(true);
                  }}
                >
                  Reveal recovery key
                </button>
              </div>
            </CapabilityGate>
          </section>
        </>
      )}

      {/* Create Link Consent Dialog */}
      <ModalDialog
        open={consentOpen}
        title="Create link consent"
        closedBy="closerequest"
        onClose={() => {
          setConsentOpen(false);
          setCreatedConsent(null);
          setConsentError(null);
        }}
        footer={
          createdConsent ? (
            <button
              type="button"
              className={shared.buttonPrimary}
              onClick={() => {
                setConsentOpen(false);
                setCreatedConsent(null);
              }}
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={creatingConsent}
                onClick={() => setConsentOpen(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                form="totp-link-consent-form"
                className={shared.buttonPrimary}
                disabled={creatingConsent}
              >
                {creatingConsent ? 'Creating consent...' : 'Create consent'}
              </button>
            </>
          )
        }
      >
        {createdConsent ? (
          <div className={shared.form}>
            <p className={shared.hint}>
              Share this one-time link consent ID with the initiating resource owner before it
              expires. It is consumed atomically when the resource link is created.
            </p>
            <div className={styles.secretRevealBox}>
              <span className={shared.definitionTerm}>Link consent ID</span>
              <span className={styles.secretRevealValue}>{createdConsent.id}</span>
              <div className={styles.secretRevealFooter}>
                <span>Expires: {formatTimestamp(createdConsent.expiresAt)}</span>
                <button
                  type="button"
                  className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
                  onClick={() => void handleCopyConsentId(createdConsent.id)}
                >
                  Copy consent ID
                </button>
              </div>
            </div>
            <dl className={shared.definitionGrid}>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Delegation</dt>
                <dd className={shared.definitionValue}>
                  {createdConsent.delegationPolicy.allowDelegation ? 'Permitted' : 'Owner only'}
                </dd>
              </div>
              {createdConsent.delegationPolicy.allowDelegation ? (
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>Max grant TTL</dt>
                  <dd className={shared.definitionValue}>
                    {createdConsent.delegationPolicy.maxGrantTtlSeconds}s
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : (
          <form id="totp-link-consent-form" className={shared.form} onSubmit={handleCreateConsent}>
            <p className={shared.hint}>
              Link consent binds this authenticator seed version to one target resource and one
              initiating resource owner.
            </p>

            <div className={shared.field}>
              <label htmlFor="consent-resource-id" className={shared.label}>
                Target resource ID
              </label>
              <input
                id="consent-resource-id"
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                className={`${shared.input} ${shared.mono}`}
                placeholder="Resource UUID"
                value={consentResourceId}
                onChange={(event) => setConsentResourceId(event.target.value)}
              />
            </div>

            <div className={shared.field}>
              <label htmlFor="consent-owner-id" className={shared.label}>
                Initiating resource owner Discord ID
              </label>
              <input
                id="consent-owner-id"
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                className={`${shared.input} ${shared.mono}`}
                placeholder="Discord user snowflake"
                value={consentOwnerId}
                onChange={(event) => setConsentOwnerId(event.target.value)}
              />
            </div>

            <div className={styles.policyPanel}>
              <label className={shared.checkboxRow}>
                <input
                  type="checkbox"
                  checked={allowDelegation}
                  onChange={(event) => setAllowDelegation(event.target.checked)}
                />
                <span>
                  Allow third-party delegation requests (still requires per-grant delegation consent
                  and guardian approval)
                </span>
              </label>

              {allowDelegation ? (
                <>
                  <div className={shared.field}>
                    <span className={shared.label}>Allowed authentication families</span>
                    <div className={shared.checkboxGroup}>
                      {AUTH_FAMILY_OPTIONS.map((family) => (
                        <label key={family} className={shared.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={selectedFamilies.includes(family)}
                            onChange={() =>
                              setSelectedFamilies((prev) => toggleSelection(prev, family))
                            }
                          />
                          <span>{family}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className={shared.field}>
                    <span className={shared.label}>Allowed audiences</span>
                    <div className={shared.checkboxGroup}>
                      {AUDIENCE_OPTIONS.map((audience) => (
                        <label key={audience} className={shared.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={selectedAudiences.includes(audience)}
                            onChange={() =>
                              setSelectedAudiences((prev) => toggleSelection(prev, audience))
                            }
                          />
                          <span>{audience}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className={shared.field}>
                    <label htmlFor="consent-max-ttl" className={shared.label}>
                      Maximum grant TTL (seconds, 1 to 300)
                    </label>
                    <input
                      id="consent-max-ttl"
                      type="number"
                      min={1}
                      max={300}
                      step={1}
                      required
                      className={`${shared.input} ${shared.tabular}`}
                      value={maxGrantTtl}
                      onChange={(event) => setMaxGrantTtl(event.target.value)}
                    />
                  </div>
                </>
              ) : null}
            </div>

            {consentError ? (
              <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
                {consentError}
              </div>
            ) : null}
          </form>
        )}
      </ModalDialog>

      {/* Recovery Key Reveal Dialog */}
      <ModalDialog
        open={recoveryOpen}
        title="Reveal backup recovery key"
        closedBy="closerequest"
        onClose={() => {
          setRecoveryOpen(false);
          setRevealedRecoveryKey(null);
          setRecoverySecondsLeft(0);
          setRecoveryConfirmed(false);
          setRecoveryError(null);
          setRecoveryNeedsRecentAuth(false);
        }}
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
              <button
                type="button"
                className={shared.buttonPrimary}
                onClick={() => {
                  setRevealedRecoveryKey(null);
                  setRecoverySecondsLeft(0);
                  setRecoveryConfirmed(false);
                  setRecoveryOpen(false);
                }}
              >
                Hide and close
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={revealingRecovery}
                onClick={() => setRecoveryOpen(false)}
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

      {/* Rename / Update Account Dialog */}
      <ModalDialog
        open={editOpen}
        title="Rename personal TOTP account"
        closedBy={isEditDirty ? 'none' : 'closerequest'}
        onCancel={(event) => {
          if (isEditDirty) {
            event.preventDefault();
            setEditDirtyWarning(true);
          }
        }}
        onClose={() => {
          setEditOpen(false);
          setEditDirtyWarning(false);
          setEditError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={savingEdit}
              onClick={() => {
                setEditOpen(false);
                setEditDirtyWarning(false);
              }}
            >
              {isEditDirty ? 'Discard changes' : 'Cancel'}
            </button>
            <button
              type="submit"
              form="edit-totp-form"
              className={shared.buttonPrimary}
              disabled={savingEdit}
            >
              {savingEdit ? 'Saving...' : 'Save changes'}
            </button>
          </>
        }
      >
        <form id="edit-totp-form" className={shared.form} onSubmit={handleSaveEdit}>
          <div className={shared.field}>
            <label htmlFor="edit-totp-name" className={shared.label}>
              Account name
            </label>
            <input
              id="edit-totp-name"
              type="text"
              required
              className={shared.input}
              value={editName}
              onChange={(event) => {
                setEditName(event.target.value);
                setEditDirtyWarning(false);
              }}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="edit-totp-issuer" className={shared.label}>
              Issuer (optional)
            </label>
            <input
              id="edit-totp-issuer"
              type="text"
              className={shared.input}
              value={editIssuer}
              onChange={(event) => {
                setEditIssuer(event.target.value);
                setEditDirtyWarning(false);
              }}
            />
          </div>

          {editError ? (
            <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
              {editError}
            </div>
          ) : null}

          {editDirtyWarning ? (
            <p className={shared.dirtyGuard} role="status">
              Save your changes or click Discard changes to close.
            </p>
          ) : null}
        </form>
      </ModalDialog>

      {/* Delete Personal TOTP Confirmation */}
      <ConfirmDialog
        open={deleteOpen}
        title="Delete personal TOTP account"
        description={
          account
            ? `Delete "${account.accountName}" permanently? Any linked resource will lose access to this authenticator and this action cannot be undone.`
            : 'Delete this personal TOTP account permanently?'
        }
        confirmLabel={deleting ? 'Deleting...' : 'Delete account'}
        destructive
        onConfirm={() => void handleDeleteConfirm()}
        onCancel={() => setDeleteOpen(false)}
      />
    </section>
  );
}
