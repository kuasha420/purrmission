import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import {
  TOTP_AUDIENCE_OPTIONS,
  TOTP_AUTH_FAMILY_OPTIONS,
  createResourceTotpDelegationConsent,
  formatTimestamp,
} from '../../api/vault.api.js';
import type { TotpDelegationConsentDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

export interface ResourceTotpDelegationDialogProps {
  open: boolean;
  resourceId: string;
  onClose: () => void;
}

export function ResourceTotpDelegationDialog({
  open,
  resourceId,
  onClose,
}: ResourceTotpDelegationDialogProps) {
  const { api } = useAuth();
  const { notify } = useToast();

  const [delegationRequesterId, setDelegationRequesterId] = useState('');
  const [delegationAuthFamily, setDelegationAuthFamily] = useState<string>('WEB');
  const [delegationAudience, setDelegationAudience] = useState<string>('purrmission-web');
  const [creatingDelegation, setCreatingDelegation] = useState(false);
  const [delegationError, setDelegationError] = useState<string | null>(null);
  const [createdDelegation, setCreatedDelegation] = useState<TotpDelegationConsentDTO | null>(null);

  useEffect(() => {
    if (!open) return;
    setDelegationRequesterId('');
    setDelegationAuthFamily('WEB');
    setDelegationAudience('purrmission-web');
    setDelegationError(null);
    setCreatedDelegation(null);
  }, [open]);

  const handleClose = () => {
    setCreatedDelegation(null);
    setDelegationError(null);
    onClose();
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

  return (
    <ModalDialog
      open={open}
      title="Create delegation consent"
      closedBy="closerequest"
      onClose={handleClose}
      footer={
        createdDelegation ? (
          <button type="button" className={shared.buttonPrimary} onClick={handleClose}>
            Done
          </button>
        ) : (
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={creatingDelegation}
              onClick={handleClose}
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
              {TOTP_AUTH_FAMILY_OPTIONS.map((family) => (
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
              {TOTP_AUDIENCE_OPTIONS.map((audience) => (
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
  );
}
