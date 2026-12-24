import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import {
  createResourceTotpDelegationConsent,
  formatTimestamp,
  getResourceTotp,
  linkResourceTotp,
  listPersonalTotpAccounts,
  requestResourceTotpAccess,
  revealResourceTotpCode,
  unlinkResourceTotp,
} from '../../api/vault.api.js';
import type {
  CreatedAccessRequestDTO,
  PersonalTOTPMetadataDTO,
  ResourceTotpStateDTO,
  TotpDelegationConsentDTO,
} from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { evaluateCapabilityGate, hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import { TotpCodeRing } from './TotpCodeRing.js';
import { TOTP_PERIOD_SECONDS, resolveTotpExpiryMs } from './totpTimer.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

interface RevealedCodeState {
  code: string;
  expiresAtMs: number;
  periodSeconds: number;
}

const AUTH_FAMILY_OPTIONS = ['WEB_SESSION', 'PAWTHY_CLI', 'DISCORD'] as const;
const AUDIENCE_OPTIONS = ['purrmission-web', 'cli', 'discord'] as const;

export function ResourceTotpPage() {
  const { resourceId = '' } = useParams();
  const { api, status } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [state, setState] = useState<ResourceTotpStateDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Reveal code state
  const [revealedCode, setRevealedCode] = useState<RevealedCodeState | null>(null);
  const [revealingCode, setRevealingCode] = useState(false);
  const [grantIdInput, setGrantIdInput] = useState('');
  const [consentIdInput, setConsentIdInput] = useState('');

  // Request 2FA access dialog
  const [requestOpen, setRequestOpen] = useState(false);
  const [requestReason, setRequestReason] = useState('');
  const [submittingRequest, setSubmittingRequest] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [createdRequest, setCreatedRequest] = useState<CreatedAccessRequestDTO | null>(null);

  // Link TOTP dialog
  const [linkOpen, setLinkOpen] = useState(false);
  const [personalAccounts, setPersonalAccounts] = useState<readonly PersonalTOTPMetadataDTO[]>([]);
  const [linkTotpAccountId, setLinkTotpAccountId] = useState('');
  const [linkConsentId, setLinkConsentId] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  // Unlink confirmation dialog
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  // Delegation consent dialog
  const [delegationOpen, setDelegationOpen] = useState(false);
  const [delegationRequesterId, setDelegationRequesterId] = useState('');
  const [delegationAuthFamily, setDelegationAuthFamily] = useState<string>('WEB_SESSION');
  const [delegationAudience, setDelegationAudience] = useState<string>('purrmission-web');
  const [creatingDelegation, setCreatingDelegation] = useState(false);
  const [delegationError, setDelegationError] = useState<string | null>(null);
  const [createdDelegation, setCreatedDelegation] = useState<TotpDelegationConsentDTO | null>(null);

  const loadResourceTotp = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) {
        setErrorMessage('Missing resource identifier.');
        setLoading(false);
        return;
      }
      setLoading(true);
      setErrorMessage(null);
      try {
        const result = await getResourceTotp(api, resourceId, signal);
        setState(result);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setState(null);
        setErrorMessage(
          isApiError(error)
            ? error.message
            : 'Unable to load linked 2FA metadata for this resource.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, resourceId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadResourceTotp(controller.signal);
    return () => {
      controller.abort();
      setRevealedCode(null);
    };
  }, [loadResourceTotp]);

  // Auto-wipe revealed code on 401/logout.
  useEffect(() => {
    if (status !== 'authenticated') {
      setRevealedCode(null);
      return;
    }
    return api.registerCacheInvalidator(() => {
      setRevealedCode(null);
      setState(null);
    });
  }, [api, status]);

  const handleReveal = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!resourceId) return;
    setRevealingCode(true);
    try {
      const result = await revealResourceTotpCode(api, resourceId, {
        grantId: grantIdInput.trim() || undefined,
        consentId: consentIdInput.trim() || undefined,
      });
      const periodSeconds = result.periodSeconds ?? TOTP_PERIOD_SECONDS;
      const expiresAtMs = resolveTotpExpiryMs(Date.now(), result.expiresAtUnix, periodSeconds);
      setRevealedCode({
        code: result.code,
        expiresAtMs,
        periodSeconds,
      });
    } catch (error: unknown) {
      notify({
        message: isApiError(error) ? error.message : 'Unable to reveal linked 2FA code.',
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
      message: 'Revealed 2FA code cleared after the 30-second period rolled over.',
      tone: 'neutral',
      durationMs: 4000,
    });
  }, [notify]);

  const handleCodeClear = useCallback(() => {
    setRevealedCode(null);
  }, []);

  const handleRequestAccess = async (event: FormEvent) => {
    event.preventDefault();
    if (!resourceId) return;
    setRequestError(null);
    setSubmittingRequest(true);
    try {
      const created = await requestResourceTotpAccess(api, {
        resourceId,
        reason: requestReason.trim() || undefined,
      });
      setCreatedRequest(created);
      notify({
        message: 'Submitted 2FA access request for guardian approval.',
        tone: 'approved',
        durationMs: 5000,
      });
    } catch (error: unknown) {
      setRequestError(isApiError(error) ? error.message : 'Unable to create 2FA access request.');
    } finally {
      setSubmittingRequest(false);
    }
  };

  const openLinkDialog = async () => {
    setLinkTotpAccountId('');
    setLinkConsentId('');
    setLinkError(null);
    setLinkOpen(true);
    try {
      const page = await listPersonalTotpAccounts(api, { limit: 100 });
      setPersonalAccounts(page.items);
    } catch {
      setPersonalAccounts([]);
    }
  };

  const handleLinkSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!resourceId) return;
    setLinkError(null);

    if (!linkTotpAccountId.trim() || !linkConsentId.trim()) {
      setLinkError('Both personal TOTP account ID and one-time link consent ID are required.');
      return;
    }

    setLinking(true);
    try {
      await linkResourceTotp(api, resourceId, {
        totpAccountId: linkTotpAccountId.trim(),
        consentId: linkConsentId.trim(),
      });
      setLinkOpen(false);
      notify({
        message: 'Linked personal TOTP account to this resource.',
        tone: 'approved',
        durationMs: 4500,
      });
      void loadResourceTotp();
    } catch (error: unknown) {
      setLinkError(isApiError(error) ? error.message : 'Unable to link TOTP account.');
    } finally {
      setLinking(false);
    }
  };

  const handleUnlinkConfirm = async () => {
    if (!resourceId) return;
    setUnlinking(true);
    try {
      await unlinkResourceTotp(api, resourceId);
      setRevealedCode(null);
      setUnlinkOpen(false);
      notify({
        message: 'Unlinked TOTP account from this resource.',
        tone: 'neutral',
        durationMs: 4500,
      });
      void loadResourceTotp();
    } catch (error: unknown) {
      setUnlinkOpen(false);
      notify({
        message: isApiError(error) ? error.message : 'Unable to unlink TOTP account.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setUnlinking(false);
    }
  };

  const handleCreateDelegationConsent = async (event: FormEvent) => {
    event.preventDefault();
    if (!resourceId) return;
    setDelegationError(null);

    if (!delegationRequesterId.trim()) {
      setDelegationError('Requester Discord user ID is required.');
      return;
    }

    setCreatingDelegation(true);
    try {
      const consent = await createResourceTotpDelegationConsent(api, resourceId, {
        requesterId: delegationRequesterId.trim(),
        operation: 'totp.code.read',
        authFamily: delegationAuthFamily,
        audience: delegationAudience,
      });
      setCreatedDelegation(consent);
      notify({
        message: 'Created short-lived delegation consent.',
        tone: 'approved',
        durationMs: 4500,
      });
    } catch (error: unknown) {
      setDelegationError(
        isApiError(error) ? error.message : 'Unable to create delegation consent.'
      );
    } finally {
      setCreatingDelegation(false);
    }
  };

  const handleCopyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      notify({
        message: `Copied ${label} to clipboard.`,
        tone: 'neutral',
        durationMs: 4000,
      });
    } catch {
      notify({
        message: `Clipboard access was blocked. Copy the ${label} manually.`,
        tone: 'denied',
        durationMs: 4000,
      });
    }
  };

  const handleNavigate = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition(to);
  };

  const capabilities = state?.capabilities ?? null;
  const codeReadGate = evaluateCapabilityGate(capabilities, 'totp.code.read');
  const canConsumeGrant = hasExactCapability(capabilities, 'grant.consume');
  const canRequestAccess =
    codeReadGate.status === 'request-approval' ||
    hasExactCapability(capabilities, 'request.create');
  const canManageLink = hasExactCapability(capabilities, 'totp.link.manage');
  const canIssueDelegationConsent =
    state?.linked === true &&
    (hasExactCapability(capabilities, 'totp.account.manage') || canManageLink);

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <Link
            to={`/resources/${encodeURIComponent(resourceId)}`}
            className={shared.backLink}
            onClick={(event) =>
              handleNavigate(event, `/resources/${encodeURIComponent(resourceId)}`)
            }
          >
            Back to resource
          </Link>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            Linked 2FA authenticator
          </h1>
          <p className={shared.summary}>
            Inspect linked two-factor metadata, generate authorized codes, or manage custody link
            and delegation consent for resource <span className={shared.mono}>{resourceId}</span>.
          </p>
        </div>

        <div className={shared.headerActions}>
          {state && !state.linked ? (
            <CapabilityGate summary={capabilities} capability="totp.link.manage">
              <button
                type="button"
                className={shared.buttonPrimary}
                onClick={() => void openLinkDialog()}
              >
                Link personal TOTP
              </button>
            </CapabilityGate>
          ) : null}

          {state && state.linked ? (
            <CapabilityGate summary={capabilities} capability="totp.link.manage">
              <button
                type="button"
                className={shared.buttonDestructive}
                disabled={unlinking}
                onClick={() => setUnlinkOpen(true)}
              >
                Unlink TOTP
              </button>
            </CapabilityGate>
          ) : null}
        </div>
      </div>

      {loading ? (
        <p className={shared.loadingState}>Loading linked 2FA status...</p>
      ) : errorMessage || !state ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage ?? 'Linked 2FA state is unavailable.'}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadResourceTotp()}
          >
            Retry
          </button>
        </div>
      ) : !state.linked ? (
        <div className={shared.surface}>
          <h2 className={shared.sectionTitle}>No authenticator linked</h2>
          <p className={shared.sectionSubtitle}>
            This resource does not have a linked personal TOTP account. Resource owners can link an
            account using a one-time link consent issued by the personal TOTP custody owner.
          </p>
        </div>
      ) : (
        <>
          {state.kind === 'TOTP_ACCOUNT' ? (
            <div className={shared.surface}>
              <h2 className={shared.sectionTitle}>Linked authenticator metadata</h2>
              <dl className={shared.definitionGrid}>
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>Account name</dt>
                  <dd className={shared.definitionValue}>{state.accountName}</dd>
                </div>
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>Issuer</dt>
                  <dd className={shared.definitionValue}>{state.issuer ?? 'Not specified'}</dd>
                </div>
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>TOTP account ID</dt>
                  <dd className={`${shared.definitionValue} ${shared.mono}`}>{state.id}</dd>
                </div>
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>Link version</dt>
                  <dd className={`${shared.definitionValue} ${shared.mono}`}>
                    {state.linkVersion}
                  </dd>
                </div>
                <div className={shared.definitionItem}>
                  <dt className={shared.definitionTerm}>Updated</dt>
                  <dd className={shared.definitionValue}>{formatTimestamp(state.updatedAt)}</dd>
                </div>
              </dl>

              {state.delegationEnvelope ? (
                <div className={styles.policyPanel}>
                  <h3 className={styles.custodyTitle}>Active link delegation envelope</h3>
                  <dl className={shared.definitionGrid}>
                    <div className={shared.definitionItem}>
                      <dt className={shared.definitionTerm}>Third-party delegation</dt>
                      <dd className={shared.definitionValue}>
                        {state.delegationEnvelope.delegationPolicy.allowDelegation
                          ? 'Permitted with delegation consent'
                          : 'Disabled (owner direct use only)'}
                      </dd>
                    </div>
                    <div className={shared.definitionItem}>
                      <dt className={shared.definitionTerm}>Max grant TTL</dt>
                      <dd className={shared.definitionValue}>
                        {state.delegationEnvelope.delegationPolicy.allowDelegation
                          ? `${state.delegationEnvelope.delegationPolicy.maxGrantTtlSeconds}s`
                          : 'Not applicable'}
                      </dd>
                    </div>
                    <div className={shared.definitionItem}>
                      <dt className={shared.definitionTerm}>Allowed auth families</dt>
                      <dd className={shared.definitionValue}>
                        {state.delegationEnvelope.delegationPolicy.allowedAuthFamilies.length > 0
                          ? state.delegationEnvelope.delegationPolicy.allowedAuthFamilies.join(', ')
                          : 'None'}
                      </dd>
                    </div>
                    <div className={shared.definitionItem}>
                      <dt className={shared.definitionTerm}>Allowed audiences</dt>
                      <dd className={shared.definitionValue}>
                        {state.delegationEnvelope.delegationPolicy.allowedAudiences.length > 0
                          ? state.delegationEnvelope.delegationPolicy.allowedAudiences.join(', ')
                          : 'None'}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : null}
            </div>
          ) : (
            <div className={shared.surface}>
              <h2 className={shared.sectionTitle}>Linked authenticator status</h2>
              <p className={shared.sectionSubtitle}>
                A two-factor authenticator is linked to this resource. Account labels, issuers, and
                custody metadata are restricted to the resource owner and TOTP custody owner.
              </p>
            </div>
          )}

          <section className={shared.section}>
            <div className={shared.sectionHeader}>
              <div>
                <h2 className={shared.sectionTitle}>Two-factor code access</h2>
                <p className={shared.sectionSubtitle}>
                  Revealing a linked TOTP code requires direct owner authority or an approved
                  one-time grant matched with valid delegation consent.
                </p>
              </div>
            </div>

            {revealedCode ? (
              <TotpCodeRing
                code={revealedCode.code}
                expiresAtMs={revealedCode.expiresAtMs}
                periodSeconds={revealedCode.periodSeconds}
                onExpire={handleCodeExpire}
                onClear={handleCodeClear}
              />
            ) : codeReadGate.status === 'allow' || canConsumeGrant ? (
              <form className={shared.form} onSubmit={handleReveal}>
                <div className={styles.grantRevealControls}>
                  <div className={shared.field}>
                    <label htmlFor="resource-totp-grant-id" className={shared.label}>
                      Approval grant ID (optional)
                    </label>
                    <input
                      id="resource-totp-grant-id"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      className={`${shared.input} ${shared.mono}`}
                      placeholder="Required for grant-backed reveals"
                      value={grantIdInput}
                      onChange={(event) => setGrantIdInput(event.target.value)}
                    />
                  </div>
                  <div className={shared.field}>
                    <label htmlFor="resource-totp-consent-id" className={shared.label}>
                      Delegation consent ID (optional)
                    </label>
                    <input
                      id="resource-totp-consent-id"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      className={`${shared.input} ${shared.mono}`}
                      placeholder="Optional custody delegation consent ID"
                      value={consentIdInput}
                      onChange={(event) => setConsentIdInput(event.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <button type="submit" className={shared.buttonPrimary} disabled={revealingCode}>
                    {revealingCode ? 'Generating code...' : 'Reveal 6-digit code'}
                  </button>
                </div>
              </form>
            ) : canRequestAccess ? (
              <div className={shared.inlineAlert}>
                <span>
                  {codeReadGate.status === 'request-approval'
                    ? codeReadGate.explanation
                    : 'Direct linked 2FA code generation is not permitted for your role. Request one-time guardian approval instead.'}
                </span>
                <button
                  type="button"
                  className={`${shared.buttonPrimary} ${shared.buttonCompact}`}
                  onClick={() => {
                    setRequestReason('');
                    setRequestError(null);
                    setCreatedRequest(null);
                    setRequestOpen(true);
                  }}
                >
                  Request 2FA access
                </button>
              </div>
            ) : (
              <p className={shared.hint}>
                You do not have permission to generate or request linked 2FA codes for this
                resource.
              </p>
            )}
          </section>

          {canIssueDelegationConsent ? (
            <section className={shared.section}>
              <div className={shared.sectionHeader}>
                <div>
                  <h2 className={shared.sectionTitle}>Delegation consent</h2>
                  <p className={shared.sectionSubtitle}>
                    The personal TOTP custody owner can issue a short-lived delegation consent bound
                    to a specific requester, authentication family, and audience for one-time code
                    access.
                  </p>
                </div>
                <button
                  type="button"
                  className={shared.buttonSecondary}
                  onClick={() => {
                    setDelegationRequesterId('');
                    setDelegationAuthFamily('WEB_SESSION');
                    setDelegationAudience('purrmission-web');
                    setDelegationError(null);
                    setCreatedDelegation(null);
                    setDelegationOpen(true);
                  }}
                >
                  Create delegation consent
                </button>
              </div>
            </section>
          ) : null}
        </>
      )}

      {/* Request 2FA Access Dialog */}
      <ModalDialog
        open={requestOpen}
        title="Request 2FA access"
        closedBy="closerequest"
        onClose={() => {
          setRequestOpen(false);
          setCreatedRequest(null);
          setRequestError(null);
        }}
        footer={
          createdRequest ? (
            <>
              <Link
                to="/requests"
                className={shared.buttonSecondary}
                onClick={(event) => {
                  setRequestOpen(false);
                  handleNavigate(event, '/requests');
                }}
              >
                View my requests
              </Link>
              <button
                type="button"
                className={shared.buttonPrimary}
                onClick={() => {
                  setRequestOpen(false);
                  setCreatedRequest(null);
                }}
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={submittingRequest}
                onClick={() => setRequestOpen(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                form="request-totp-access-form"
                className={shared.buttonPrimary}
                disabled={submittingRequest}
              >
                {submittingRequest ? 'Submitting...' : 'Submit request'}
              </button>
            </>
          )
        }
      >
        {createdRequest ? (
          <div className={shared.form}>
            <p className={shared.hint}>
              Your one-time 2FA code request has been submitted to resource guardians. Once
              approved, return here with the issued grant ID to reveal one code.
            </p>
            <dl className={shared.definitionGrid}>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Request ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>
                  {createdRequest.requestId}
                </dd>
              </div>
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Expires</dt>
                <dd className={shared.definitionValue}>
                  {formatTimestamp(createdRequest.expiresAt)}
                </dd>
              </div>
            </dl>
          </div>
        ) : (
          <form
            id="request-totp-access-form"
            className={shared.form}
            onSubmit={handleRequestAccess}
          >
            <p className={shared.hint}>
              This creates a scoped request for <span className={shared.mono}>totp.code.read</span>{' '}
              on this resource. Approved TOTP grants permit one reveal and expire within 5 minutes.
            </p>

            <div className={shared.field}>
              <label htmlFor="totp-request-reason" className={shared.label}>
                Reason for access (optional)
              </label>
              <textarea
                id="totp-request-reason"
                className={shared.textarea}
                maxLength={500}
                placeholder="Explain why you need a one-time 2FA code for this resource"
                value={requestReason}
                onChange={(event) => setRequestReason(event.target.value)}
              />
            </div>

            {requestError ? (
              <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
                {requestError}
              </div>
            ) : null}
          </form>
        )}
      </ModalDialog>

      {/* Owner Link Personal TOTP Dialog */}
      <ModalDialog
        open={linkOpen}
        title="Link personal TOTP account"
        closedBy="closerequest"
        onClose={() => {
          setLinkOpen(false);
          setLinkError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={linking}
              onClick={() => setLinkOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="link-resource-totp-form"
              className={shared.buttonPrimary}
              disabled={linking}
            >
              {linking ? 'Linking...' : 'Link authenticator'}
            </button>
          </>
        }
      >
        <form id="link-resource-totp-form" className={shared.form} onSubmit={handleLinkSubmit}>
          <p className={shared.hint}>
            Provide the personal TOTP account ID and the one-time link consent ID created by the
            account custody owner.
          </p>

          {personalAccounts.length > 0 ? (
            <div className={shared.field}>
              <label htmlFor="link-select-personal-totp" className={shared.label}>
                Select from your personal TOTP accounts (optional)
              </label>
              <select
                id="link-select-personal-totp"
                className={shared.select}
                value={
                  personalAccounts.some((acc) => acc.id === linkTotpAccountId)
                    ? linkTotpAccountId
                    : ''
                }
                onChange={(event) => {
                  if (event.target.value) {
                    setLinkTotpAccountId(event.target.value);
                  }
                }}
              >
                <option value="">Choose an account or paste a UUID below</option>
                {personalAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.accountName}
                    {acc.issuer ? ` (${acc.issuer})` : ''}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className={shared.field}>
            <label htmlFor="link-totp-account-id" className={shared.label}>
              TOTP account ID
            </label>
            <input
              id="link-totp-account-id"
              type="text"
              required
              autoComplete="off"
              spellCheck={false}
              className={`${shared.input} ${shared.mono}`}
              placeholder="Personal TOTP account UUID"
              value={linkTotpAccountId}
              onChange={(event) => setLinkTotpAccountId(event.target.value)}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="link-totp-consent-id" className={shared.label}>
              One-time link consent ID
            </label>
            <input
              id="link-totp-consent-id"
              type="text"
              required
              autoComplete="off"
              spellCheck={false}
              className={`${shared.input} ${shared.mono}`}
              placeholder="Link consent UUID"
              value={linkConsentId}
              onChange={(event) => setLinkConsentId(event.target.value)}
            />
          </div>

          {linkError ? (
            <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
              {linkError}
            </div>
          ) : null}
        </form>
      </ModalDialog>

      {/* Unlink Confirmation Dialog */}
      <ConfirmDialog
        open={unlinkOpen}
        title="Unlink TOTP account"
        description="Unlink the personal TOTP account from this resource? Outstanding delegation consents and grants for this link will be invalidated. The personal TOTP account itself will not be deleted."
        confirmLabel={unlinking ? 'Unlinking...' : 'Unlink authenticator'}
        destructive
        onConfirm={() => void handleUnlinkConfirm()}
        onCancel={() => setUnlinkOpen(false)}
      />

      {/* Create Delegation Consent Dialog */}
      <ModalDialog
        open={delegationOpen}
        title="Create delegation consent"
        closedBy="closerequest"
        onClose={() => {
          setDelegationOpen(false);
          setCreatedDelegation(null);
          setDelegationError(null);
        }}
        footer={
          createdDelegation ? (
            <button
              type="button"
              className={shared.buttonPrimary}
              onClick={() => {
                setDelegationOpen(false);
                setCreatedDelegation(null);
              }}
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={creatingDelegation}
                onClick={() => setDelegationOpen(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                form="delegation-consent-form"
                className={shared.buttonPrimary}
                disabled={creatingDelegation}
              >
                {creatingDelegation ? 'Creating...' : 'Create delegation consent'}
              </button>
            </>
          )
        }
      >
        {createdDelegation ? (
          <div className={shared.form}>
            <p className={shared.hint}>
              Provide this short-lived delegation consent ID to the deciding guardian or approval
              workflow before it expires.
            </p>
            <div className={styles.secretRevealBox}>
              <span className={shared.definitionTerm}>Delegation consent ID</span>
              <span className={styles.secretRevealValue}>{createdDelegation.id}</span>
              <div className={styles.secretRevealFooter}>
                <span>Expires: {formatTimestamp(createdDelegation.expiresAt)}</span>
                <button
                  type="button"
                  className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
                  onClick={() => void handleCopyText(createdDelegation.id, 'delegation consent ID')}
                >
                  Copy consent ID
                </button>
              </div>
            </div>
          </div>
        ) : (
          <form
            id="delegation-consent-form"
            className={shared.form}
            onSubmit={handleCreateDelegationConsent}
          >
            <p className={shared.hint}>
              Delegation consent authorizes one upcoming{' '}
              <span className={shared.mono}>totp.code.read</span> approval grant for the specified
              requester and surface.
            </p>

            <div className={shared.field}>
              <label htmlFor="delegation-requester-id" className={shared.label}>
                Requester Discord user ID
              </label>
              <input
                id="delegation-requester-id"
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                className={`${shared.input} ${shared.mono}`}
                placeholder="Discord user snowflake"
                value={delegationRequesterId}
                onChange={(event) => setDelegationRequesterId(event.target.value)}
              />
            </div>

            <div className={shared.field}>
              <label htmlFor="delegation-auth-family" className={shared.label}>
                Authentication family
              </label>
              <select
                id="delegation-auth-family"
                className={shared.select}
                value={delegationAuthFamily}
                onChange={(event) => setDelegationAuthFamily(event.target.value)}
              >
                {AUTH_FAMILY_OPTIONS.map((family) => (
                  <option key={family} value={family}>
                    {family}
                  </option>
                ))}
              </select>
            </div>

            <div className={shared.field}>
              <label htmlFor="delegation-audience" className={shared.label}>
                Audience
              </label>
              <select
                id="delegation-audience"
                className={shared.select}
                value={delegationAudience}
                onChange={(event) => setDelegationAudience(event.target.value)}
              >
                {AUDIENCE_OPTIONS.map((audience) => (
                  <option key={audience} value={audience}>
                    {audience}
                  </option>
                ))}
              </select>
            </div>

            {delegationError ? (
              <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
                {delegationError}
              </div>
            ) : null}
          </form>
        )}
      </ModalDialog>
    </section>
  );
}
