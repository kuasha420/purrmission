import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import { linkResourceTotp, listPersonalTotpAccounts } from '../../api/vault.api.js';
import type { PersonalTOTPMetadataDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import shared from '../vaultShared.module.css';

export interface ResourceTotpLinkDialogProps {
  open: boolean;
  resourceId: string;
  onClose: () => void;
  onLinked: () => void;
}

export function ResourceTotpLinkDialog({
  open,
  resourceId,
  onClose,
  onLinked,
}: ResourceTotpLinkDialogProps) {
  const { api } = useAuth();
  const { notify } = useToast();

  const [personalAccounts, setPersonalAccounts] = useState<readonly PersonalTOTPMetadataDTO[]>([]);
  const [linkTotpAccountId, setLinkTotpAccountId] = useState('');
  const [linkConsentId, setLinkConsentId] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLinkTotpAccountId('');
    setLinkConsentId('');
    setLinkError(null);

    const controller = new AbortController();
    void listPersonalTotpAccounts(api, { limit: 100 }, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setPersonalAccounts(page.items);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPersonalAccounts([]);
        }
      });

    return () => {
      controller.abort();
    };
  }, [open, api]);

  const handleClose = () => {
    setLinkError(null);
    onClose();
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
      handleClose();
      notify({
        message: 'Linked personal TOTP account to this resource.',
        tone: 'approved',
        durationMs: 4500,
      });
      onLinked();
    } catch (error: unknown) {
      setLinkError(isApiError(error) ? error.message : 'Unable to link TOTP account.');
    } finally {
      setLinking(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      title="Link personal TOTP account"
      closedBy="closerequest"
      onClose={handleClose}
      footer={
        <>
          <button
            type="button"
            className={shared.buttonSecondary}
            disabled={linking}
            onClick={handleClose}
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
  );
}
