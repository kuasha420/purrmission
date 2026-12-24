import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import {
  formatTimestamp,
  getResourceTotp,
  requestResourceTotpAccess,
  revealResourceTotpCode,
  unlinkResourceTotp,
} from '../../api/vault.api.js';
import type { CreatedAccessRequestDTO, ResourceTotpStateDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { evaluateCapabilityGate, hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import { ResourceTotpDelegationDialog } from './ResourceTotpDelegationDialog.js';
import { ResourceTotpLinkDialog } from './ResourceTotpLinkDialog.js';
import { TotpCodeRing } from './TotpCodeRing.js';
import { TOTP_PERIOD_SECONDS, resolveTotpExpiryMs } from './totpTimer.js';
import { useDialogState } from './useDialogState.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

interface RevealedCodeState {
  code: string;
  expiresAtMs: number;
  periodSeconds: number;
}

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

  // Modal dialog open states
  const [linkOpen, openLinkDialog, closeLinkDialog] = useDialogState();
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [delegationOpen, openDelegationDialog, closeDelegationDialog] = useDialogState();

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
      setRequestOpen(false);
      setCreatedRequest(null);
      setRequestError(null);
      setUnlinkOpen(false);
      closeLinkDialog();
      closeDelegationDialog();
    };
  }, [loadResourceTotp, closeLinkDialog, closeDelegationDialog]);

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
              <button type="button" className={shared.buttonPrimary} onClick={openLinkDialog}>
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
                  onClick={openDelegationDialog}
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

      <ResourceTotpLinkDialog
        open={linkOpen}
        resourceId={resourceId}
        onClose={closeLinkDialog}
        onLinked={() => void loadResourceTotp()}
      />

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

      <ResourceTotpDelegationDialog
        open={delegationOpen}
        resourceId={resourceId}
        onClose={closeDelegationDialog}
      />
    </section>
  );
}
