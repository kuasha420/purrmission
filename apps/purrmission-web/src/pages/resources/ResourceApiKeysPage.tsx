import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  getResource,
  listResourceCredentials,
  mintResourceCredential,
  mintServiceCredential,
  RESOURCE_SERVICE_SCOPES,
  revokeResourceCredential,
  rotateResourceCredential,
  type MintedCredentialDTO,
  type ResourceCredentialDTO,
  type ResourceRecordDTO,
  type ResourceServiceScope,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ConfirmDialog,
  ModalDialog,
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import { formatTimestamp } from '../ops.helpers.js';
import styles from '../ops.module.css';
import {
  ApprovalStatusText,
  ErrorNotice,
  OneTimeCredentialDialog,
  PageHeader,
  RecentAuthBanner,
} from '../ops.shared.js';
import { ResourceSubNav } from './ResourceSubNav.js';

export function ResourceApiKeysPage() {
  const { resourceId = '' } = useParams();
  const { api, isRecentAuthValid } = useAuth();
  const { notify } = useToast();

  const [resource, setResource] = useState<ResourceRecordDTO | null>(null);
  const [credentials, setCredentials] = useState<readonly ResourceCredentialDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  // Mint API key modal
  const [mintKeyOpen, setMintKeyOpen] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyTtlSeconds, setKeyTtlSeconds] = useState('');
  const [mintingKey, setMintingKey] = useState(false);
  const [mintKeyError, setMintKeyError] = useState<unknown>(null);

  // Mint scoped service credential modal
  const [mintServiceOpen, setMintServiceOpen] = useState(false);
  const [serviceName, setServiceName] = useState('');
  const [serviceKeyName, setServiceKeyName] = useState('');
  const [serviceTtlSeconds, setServiceTtlSeconds] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<readonly ResourceServiceScope[]>([
    'resource.view',
    'secret.metadata.read',
  ]);
  const [mintingService, setMintingService] = useState(false);
  const [mintServiceError, setMintServiceError] = useState<unknown>(null);

  // Rotate / Revoke confirmation dialogs & one-time plaintext display
  const [rotateTarget, setRotateTarget] = useState<ResourceCredentialDTO | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ResourceCredentialDTO | null>(null);
  const [revealedCredential, setRevealedCredential] = useState<MintedCredentialDTO | null>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) return;
      setError(null);
      try {
        const [res, creds] = await Promise.all([
          getResource(api, resourceId, signal),
          listResourceCredentials(api, resourceId, signal),
        ]);
        setResource(res);
        setCredentials(creds);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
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
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  useEffect(() => {
    const unsubscribe = api.registerCacheInvalidator(() => {
      setRevealedCredential(null);
    });
    return () => {
      unsubscribe();
      setRevealedCredential(null);
    };
  }, [api]);

  const resourceTarget = useMemo(
    () => ({ type: 'RESOURCE' as const, id: resourceId }),
    [resourceId]
  );

  const recentAuthFresh = isRecentAuthValid();
  const pagePath = `/resources/${resourceId}/api-keys`;

  const handleMintKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !keyName.trim()) return;
    setMintingKey(true);
    setMintKeyError(null);
    try {
      const parsedTtl = keyTtlSeconds.trim() ? Number(keyTtlSeconds) : undefined;
      const minted = await mintResourceCredential(api, resourceId, {
        name: keyName,
        expiresInSeconds: parsedTtl,
      });
      setMintKeyOpen(false);
      setKeyName('');
      setKeyTtlSeconds('');
      setRevealedCredential(minted);
      await loadData();
    } catch (err: unknown) {
      setMintKeyError(err);
    } finally {
      setMintingKey(false);
    }
  };

  const handleMintService = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !resourceId ||
      !serviceName.trim() ||
      !serviceKeyName.trim() ||
      selectedScopes.length === 0
    ) {
      return;
    }
    setMintingService(true);
    setMintServiceError(null);
    try {
      const parsedTtl = serviceTtlSeconds.trim() ? Number(serviceTtlSeconds) : undefined;
      const minted = await mintServiceCredential(api, resourceId, {
        serviceName,
        name: serviceKeyName,
        scopes: selectedScopes,
        expiresInSeconds: parsedTtl,
      });
      setMintServiceOpen(false);
      setServiceName('');
      setServiceKeyName('');
      setServiceTtlSeconds('');
      setRevealedCredential(minted);
      await loadData();
    } catch (err: unknown) {
      setMintServiceError(err);
    } finally {
      setMintingService(false);
    }
  };

  const handleConfirmRotate = async () => {
    const target = rotateTarget;
    setRotateTarget(null);
    if (!resourceId || !target) return;
    setError(null);
    try {
      const rotated = await rotateResourceCredential(api, resourceId, target.id);
      setRevealedCredential(rotated);
      notify({
        message: `Rotated credential ${target.name}. Save the new plaintext key now.`,
        tone: 'approved',
        durationMs: 6000,
      });
      await loadData();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const handleConfirmRevoke = async () => {
    const target = revokeTarget;
    setRevokeTarget(null);
    if (!resourceId || !target) return;
    setError(null);
    try {
      await revokeResourceCredential(api, resourceId, target.id);
      notify({
        message: `Revoked credential ${target.name}.`,
        tone: 'neutral',
        durationMs: 5000,
      });
      await loadData();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const toggleScope = (scope: ResourceServiceScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope]
    );
  };

  const columns: readonly ResponsiveTableColumn<ResourceCredentialDTO>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Credential',
        render: (row) => (
          <div className={styles.cellStack}>
            <span>{row.name}</span>
            <span className={`${styles.cellSubtle} ${styles.mono}`}>{row.id}</span>
          </div>
        ),
      },
      {
        id: 'type',
        header: 'Type',
        render: (row) => (
          <div className={styles.cellStack}>
            <span>
              {row.type === 'SERVICE_CREDENTIAL' ? 'Service credential' : 'Resource API key'}
            </span>
            {row.scopes.length > 0 ? (
              <span className={`${styles.cellSubtle} ${styles.mono}`}>
                {row.scopes.slice(0, 3).join(', ')}
                {row.scopes.length > 3 ? ` (+${row.scopes.length - 3})` : ''}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'status',
        header: 'Status',
        render: (row) => <ApprovalStatusText status={row.revokedAt ? 'REVOKED' : 'ACTIVE'} />,
      },
      {
        id: 'lastUsed',
        header: 'Last used',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.lastUsedAt)}</span>,
      },
      {
        id: 'expiresAt',
        header: 'Expires',
        render: (row) => (
          <span className={styles.tabular}>
            {row.expiresAt ? formatTimestamp(row.expiresAt) : 'No expiry'}
          </span>
        ),
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => {
          if (row.revokedAt) {
            return <span className={styles.cellSubtle}>Revoked</span>;
          }
          return (
            <div className={styles.buttonRow}>
              <CapabilityGate
                summary={resource?.capabilities}
                capability="resource.api-key.rotate"
                expectedTarget={resourceTarget}
                requireRecentAuth
                renderDisabled={() => (
                  <button
                    type="button"
                    disabled
                    className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
                    title="Confirm recent sign-in to rotate credentials"
                  >
                    Rotate
                  </button>
                )}
              >
                <button
                  type="button"
                  className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
                  onClick={() => setRotateTarget(row)}
                >
                  Rotate
                </button>
              </CapabilityGate>

              <CapabilityGate
                summary={resource?.capabilities}
                capability="resource.api-key.revoke"
                expectedTarget={resourceTarget}
                requireRecentAuth
                renderDisabled={() => (
                  <button
                    type="button"
                    disabled
                    className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                    title="Confirm recent sign-in to revoke credentials"
                  >
                    Revoke
                  </button>
                )}
              >
                <button
                  type="button"
                  className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                  onClick={() => setRevokeTarget(row)}
                >
                  Revoke
                </button>
              </CapabilityGate>
            </div>
          );
        },
      },
    ],
    [resource?.capabilities, resourceTarget]
  );

  return (
    <section className={styles.view}>
      <PageHeader
        title="Resource API keys"
        description="List, mint, rotate, and revoke hashed credentials bound to this resource."
        breadcrumbs={[
          { label: 'Resources', to: '/resources' },
          { label: resource?.name ?? resourceId, to: `/resources/${resourceId}` },
          { label: 'API keys' },
        ]}
        actions={
          <CapabilityGate
            summary={resource?.capabilities}
            capability="resource.api-key.mint"
            expectedTarget={resourceTarget}
            requireRecentAuth
          >
            <div className={styles.buttonRow}>
              <button
                type="button"
                className={styles.buttonSecondary}
                onClick={() => {
                  setMintServiceOpen(true);
                  setMintServiceError(null);
                }}
              >
                Mint service credential
              </button>
              <button
                type="button"
                className={styles.buttonPrimary}
                onClick={() => {
                  setMintKeyOpen(true);
                  setMintKeyError(null);
                }}
              >
                Mint API key
              </button>
            </div>
          </CapabilityGate>
        }
      />

      <ResourceSubNav resourceId={resourceId} resource={resource} active="api-keys" />

      {!recentAuthFresh ? (
        <RecentAuthBanner
          reason="Minting, rotating, or revoking resource credentials requires Discord identity confirmation within the last 5 minutes."
          returnTo={pagePath}
        />
      ) : null}

      <ErrorNotice error={error} onRetry={() => void loadData()} />

      {loading ? (
        <p className={styles.loadingState}>Loading resource credentials...</p>
      ) : (
        <ResponsiveTable
          caption="Resource API keys and service credentials"
          hideCaption
          columns={columns}
          rows={credentials}
          getRowKey={(row) => row.id}
          emptyMessage="No credentials have been minted for this resource."
        />
      )}

      <ModalDialog
        open={mintKeyOpen}
        title="Mint resource API key"
        closedBy={keyName.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setMintKeyOpen(false);
          setKeyName('');
          setKeyTtlSeconds('');
          setMintKeyError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setMintKeyOpen(false);
                setKeyName('');
                setKeyTtlSeconds('');
                setMintKeyError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="mint-api-key-form"
              disabled={mintingKey || !keyName.trim()}
              className={styles.buttonPrimary}
            >
              {mintingKey ? 'Minting...' : 'Mint API key'}
            </button>
          </>
        }
      >
        <form
          id="mint-api-key-form"
          className={styles.section}
          onSubmit={(event) => void handleMintKey(event)}
        >
          <ErrorNotice error={mintKeyError} />
          <div className={styles.field}>
            <label htmlFor="api-key-name" className={styles.label}>
              Key label
            </label>
            <input
              id="api-key-name"
              type="text"
              required
              maxLength={128}
              className={styles.input}
              placeholder="CI deploy hook"
              value={keyName}
              onChange={(event) => setKeyName(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="api-key-ttl" className={styles.label}>
              Expiry in seconds (optional, 60 to 31536000)
            </label>
            <input
              id="api-key-ttl"
              type="number"
              min={60}
              max={31536000}
              className={`${styles.input} ${styles.tabular}`}
              placeholder="Leave empty for no expiry"
              value={keyTtlSeconds}
              onChange={(event) => setKeyTtlSeconds(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={mintServiceOpen}
        title="Mint scoped service credential"
        closedBy={
          serviceName.trim().length > 0 || serviceKeyName.trim().length > 0
            ? 'none'
            : 'closerequest'
        }
        onClose={() => {
          setMintServiceOpen(false);
          setServiceName('');
          setServiceKeyName('');
          setServiceTtlSeconds('');
          setMintServiceError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setMintServiceOpen(false);
                setServiceName('');
                setServiceKeyName('');
                setServiceTtlSeconds('');
                setMintServiceError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="mint-service-cred-form"
              disabled={
                mintingService ||
                !serviceName.trim() ||
                !serviceKeyName.trim() ||
                selectedScopes.length === 0
              }
              className={styles.buttonPrimary}
            >
              {mintingService ? 'Minting...' : 'Mint service credential'}
            </button>
          </>
        }
      >
        <form
          id="mint-service-cred-form"
          className={styles.section}
          onSubmit={(event) => void handleMintService(event)}
        >
          <ErrorNotice error={mintServiceError} />

          <div className={styles.formRow}>
            <div className={styles.field}>
              <label htmlFor="service-cred-service-name" className={styles.label}>
                Service identity
              </label>
              <input
                id="service-cred-service-name"
                type="text"
                required
                maxLength={128}
                className={styles.input}
                placeholder="billing-worker"
                value={serviceName}
                onChange={(event) => setServiceName(event.target.value)}
              />
            </div>

            <div className={styles.field}>
              <label htmlFor="service-cred-key-name" className={styles.label}>
                Credential label
              </label>
              <input
                id="service-cred-key-name"
                type="text"
                required
                maxLength={128}
                className={styles.input}
                placeholder="Worker read key"
                value={serviceKeyName}
                onChange={(event) => setServiceKeyName(event.target.value)}
              />
            </div>
          </div>

          <div className={styles.field}>
            <span className={styles.label}>Permitted scopes (select at least one)</span>
            <div className={styles.checkboxGrid}>
              {RESOURCE_SERVICE_SCOPES.map((scope) => (
                <label key={scope} className={styles.checkboxOption}>
                  <input
                    type="checkbox"
                    checked={selectedScopes.includes(scope)}
                    onChange={() => toggleScope(scope)}
                  />
                  <span className={styles.mono}>{scope}</span>
                </label>
              ))}
            </div>
          </div>

          <div className={styles.field}>
            <label htmlFor="service-cred-ttl" className={styles.label}>
              Expiry in seconds (optional)
            </label>
            <input
              id="service-cred-ttl"
              type="number"
              min={60}
              max={31536000}
              className={`${styles.input} ${styles.tabular}`}
              placeholder="86400"
              value={serviceTtlSeconds}
              onChange={(event) => setServiceTtlSeconds(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(rotateTarget)}
        title="Rotate credential"
        description={`Rotating ${rotateTarget?.name ?? ''} mints a replacement key and immediately revokes the previous secret.`}
        confirmLabel="Rotate key"
        destructive
        onConfirm={() => void handleConfirmRotate()}
        onCancel={() => setRotateTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Revoke credential"
        description={`Revoke ${revokeTarget?.name ?? ''} (${revokeTarget?.id ?? ''})? Callers using this credential will immediately receive 401 responses.`}
        confirmLabel="Revoke credential"
        destructive
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />

      <OneTimeCredentialDialog
        open={Boolean(revealedCredential)}
        title="One-time credential secret"
        label={revealedCredential?.credential.name ?? 'Credential'}
        plaintext={revealedCredential?.plaintext ?? null}
        onClose={() => setRevealedCredential(null)}
      />
    </section>
  );
}
