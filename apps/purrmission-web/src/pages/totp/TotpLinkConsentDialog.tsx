import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import {
  TOTP_AUDIENCE_OPTIONS,
  TOTP_AUTH_FAMILY_OPTIONS,
  createTotpLinkConsent,
  formatTimestamp,
} from '../../api/vault.api.js';
import type { TotpLinkConsentDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

export interface TotpLinkConsentDialogProps {
  open: boolean;
  accountId: string | null;
  defaultOwnerId: string;
  onClose: () => void;
}

function toggleSelection(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export function TotpLinkConsentDialog({
  open,
  accountId,
  defaultOwnerId,
  onClose,
}: TotpLinkConsentDialogProps) {
  const { api } = useAuth();
  const { notify } = useToast();

  const [consentResourceId, setConsentResourceId] = useState('');
  const [consentOwnerId, setConsentOwnerId] = useState('');
  const [allowDelegation, setAllowDelegation] = useState(false);
  const [selectedFamilies, setSelectedFamilies] = useState<string[]>(['WEB']);
  const [selectedAudiences, setSelectedAudiences] = useState<string[]>(['purrmission-web']);
  const [maxGrantTtl, setMaxGrantTtl] = useState('300');
  const [creatingConsent, setCreatingConsent] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [createdConsent, setCreatedConsent] = useState<TotpLinkConsentDTO | null>(null);

  useEffect(() => {
    if (!open) return;
    setConsentResourceId('');
    setConsentOwnerId(defaultOwnerId);
    setAllowDelegation(false);
    setSelectedFamilies(['WEB']);
    setSelectedAudiences(['purrmission-web']);
    setMaxGrantTtl('300');
    setConsentError(null);
    setCreatedConsent(null);
  }, [open, defaultOwnerId]);

  const handleClose = () => {
    setCreatedConsent(null);
    setConsentError(null);
    onClose();
  };

  const handleCreateConsent = async (event: FormEvent) => {
    event.preventDefault();
    if (!accountId) return;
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
      const consent = await createTotpLinkConsent(api, accountId, {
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

  return (
    <ModalDialog
      open={open}
      title="Create link consent"
      closedBy="closerequest"
      onClose={handleClose}
      footer={
        createdConsent ? (
          <button type="button" className={shared.buttonPrimary} onClick={handleClose}>
            Done
          </button>
        ) : (
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={creatingConsent}
              onClick={handleClose}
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
                    {TOTP_AUTH_FAMILY_OPTIONS.map((family) => (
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
                    {TOTP_AUDIENCE_OPTIONS.map((audience) => (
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
  );
}
