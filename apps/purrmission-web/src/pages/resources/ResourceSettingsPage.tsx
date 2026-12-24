import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  deleteResource,
  deleteResourceCallback,
  getResource,
  listResourceCallbacks,
  registerResourceCallback,
  updateResource,
  verifyResourceCallback,
  type CallbackDestinationDTO,
  type ResourceRecordDTO,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ConfirmDialog,
  ModalDialog,
  ResponsiveTable,
  useToast,
  useViewTransition,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import { formatTimestamp, hasCapabilityOrOmittedFallback } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ApprovalStatusText, ErrorNotice, PageHeader, RecentAuthBanner } from '../ops.shared.js';
import { ResourceSubNav } from './ResourceSubNav.js';

export function ResourceSettingsPage() {
  const { resourceId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [resource, setResource] = useState<ResourceRecordDTO | null>(null);
  const [callbacks, setCallbacks] = useState<readonly CallbackDestinationDTO[]>([]);
  const [name, setName] = useState('');
  const [mode, setMode] = useState('ONE_OF_N');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Callback registration & verification dialogs
  const [registerOpen, setRegisterOpen] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [callbackSecret, setCallbackSecret] = useState('');
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<unknown>(null);

  const [verifyTarget, setVerifyTarget] = useState<CallbackDestinationDTO | null>(null);
  const [verifyToken, setVerifyToken] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<unknown>(null);

  const [deleteCallbackTarget, setDeleteCallbackTarget] = useState<CallbackDestinationDTO | null>(
    null
  );

  // Resource deletion
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [deleteResourceOpen, setDeleteResourceOpen] = useState(false);

  const resourceTarget = useMemo(
    () => ({ type: 'RESOURCE' as const, id: resourceId }),
    [resourceId]
  );

  const loadSettings = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) return;
      setError(null);
      try {
        const fetched = await getResource(api, resourceId, signal);
        setResource(fetched);
        setName(fetched.name);
        setMode(fetched.mode);

        const canViewCallbacks = hasCapabilityOrOmittedFallback(
          fetched.capabilities,
          'callback.destination.view',
          'resource.policy.manage',
          { type: 'RESOURCE', id: resourceId }
        );
        if (canViewCallbacks) {
          try {
            const cbList = await listResourceCallbacks(api, resourceId, signal);
            setCallbacks(cbList);
          } catch {
            if (!signal?.aborted) {
              setCallbacks([]);
            }
          }
        }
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
    void loadSettings(controller.signal);
    return () => controller.abort();
  }, [loadSettings]);

  const canManageCallbacks = hasCapabilityOrOmittedFallback(
    resource?.capabilities,
    'callback.destination.manage',
    'resource.policy.manage',
    resourceTarget
  );

  const canVerifyCallbacks = hasCapabilityOrOmittedFallback(
    resource?.capabilities,
    'callback.destination.verify',
    'resource.policy.manage',
    resourceTarget
  );

  const handleSavePolicy = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateResource(api, resourceId, { name, mode });
      setResource(updated);
      notify({
        message: 'Resource policy settings updated.',
        tone: 'approved',
        durationMs: 4000,
      });
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleRegisterCallback = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !callbackUrl.trim()) return;
    setRegistering(true);
    setRegisterError(null);
    try {
      const created = await registerResourceCallback(api, resourceId, {
        url: callbackUrl,
        secret: callbackSecret.trim() || undefined,
      });
      notify({
        message: `Registered callback destination ${created.url}. Verify it before activation.`,
        tone: 'approved',
        durationMs: 6000,
      });
      setRegisterOpen(false);
      setCallbackUrl('');
      setCallbackSecret('');
      await loadSettings();
      if (created.status === 'PENDING_VERIFICATION') {
        setVerifyTarget(created);
        setVerifyToken(created.verificationToken ?? '');
      }
    } catch (err: unknown) {
      setRegisterError(err);
    } finally {
      setRegistering(false);
    }
  };

  const handleVerifyCallback = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !verifyTarget || !verifyToken.trim()) return;
    setVerifying(true);
    setVerifyError(null);
    try {
      await verifyResourceCallback(api, resourceId, verifyTarget.id, verifyToken);
      notify({
        message: `Verified callback destination ${verifyTarget.url}.`,
        tone: 'approved',
        durationMs: 5000,
      });
      setVerifyTarget(null);
      setVerifyToken('');
      await loadSettings();
    } catch (err: unknown) {
      setVerifyError(err);
    } finally {
      setVerifying(false);
    }
  };

  const handleDeleteCallback = async () => {
    const target = deleteCallbackTarget;
    setDeleteCallbackTarget(null);
    if (!resourceId || !target) return;
    setError(null);
    try {
      await deleteResourceCallback(api, resourceId, target.id);
      notify({
        message: `Removed callback destination ${target.url}.`,
        tone: 'neutral',
        durationMs: 4000,
      });
      await loadSettings();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const handleDeleteResource = async () => {
    setDeleteResourceOpen(false);
    if (!resourceId || !resource || deleteConfirmName.trim() !== resource.name) return;
    setError(null);
    try {
      await deleteResource(api, resourceId);
      notify({
        message: `Deleted resource ${resource.name}.`,
        tone: 'neutral',
        durationMs: 5000,
      });
      void navigateWithTransition('/resources');
    } catch (err: unknown) {
      setError(err);
    }
  };

  const callbackColumns: readonly ResponsiveTableColumn<CallbackDestinationDTO>[] = useMemo(
    () => [
      {
        id: 'url',
        header: 'HTTPS endpoint',
        mono: true,
        render: (row) => row.url,
      },
      {
        id: 'status',
        header: 'Status',
        render: (row) => <ApprovalStatusText status={row.status} />,
      },
      {
        id: 'verified',
        header: 'Verified',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.verifiedAt)}</span>,
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => (
          <div className={styles.buttonRow}>
            {row.status === 'PENDING_VERIFICATION' && canVerifyCallbacks ? (
              <button
                type="button"
                className={`${styles.buttonPrimary} ${styles.buttonCompact}`}
                onClick={() => {
                  setVerifyTarget(row);
                  setVerifyToken('');
                  setVerifyError(null);
                }}
              >
                Verify
              </button>
            ) : null}
            {canManageCallbacks ? (
              <button
                type="button"
                className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                onClick={() => setDeleteCallbackTarget(row)}
              >
                Delete
              </button>
            ) : null}
          </div>
        ),
      },
    ],
    [canManageCallbacks, canVerifyCallbacks]
  );

  const settingsPath = `/resources/${resourceId}/settings`;

  return (
    <section className={styles.view}>
      <PageHeader
        title="Resource settings"
        description="Manage approval quorum policy, verified HTTPS callback destinations, and resource deletion."
        breadcrumbs={[
          { label: 'Resources', to: '/resources' },
          { label: resource?.name ?? resourceId, to: `/resources/${resourceId}` },
          { label: 'Settings' },
        ]}
      />

      <ResourceSubNav resourceId={resourceId} resource={resource} active="settings" />

      <ErrorNotice error={error} onRetry={() => void loadSettings()} />

      {loading ? (
        <p className={styles.loadingState}>Loading resource settings...</p>
      ) : resource ? (
        <>
          <CapabilityGate
            summary={resource.capabilities}
            capability="resource.policy.manage"
            expectedTarget={resourceTarget}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Approval policy</h2>
              <form className={styles.form} onSubmit={(event) => void handleSavePolicy(event)}>
                <div className={styles.formRow}>
                  <div className={styles.field}>
                    <label htmlFor="resource-settings-name" className={styles.label}>
                      Resource name
                    </label>
                    <input
                      id="resource-settings-name"
                      type="text"
                      required
                      maxLength={128}
                      className={styles.input}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </div>
                  <div className={styles.field}>
                    <label htmlFor="resource-settings-mode" className={styles.label}>
                      Approval mode
                    </label>
                    <select
                      id="resource-settings-mode"
                      className={styles.select}
                      value={mode}
                      onChange={(event) => setMode(event.target.value)}
                    >
                      <option value="ONE_OF_N">One of N guardians (ONE_OF_N)</option>
                    </select>
                  </div>
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="submit"
                    disabled={saving || !name.trim()}
                    className={styles.buttonPrimary}
                  >
                    {saving ? 'Saving...' : 'Save policy'}
                  </button>
                </div>
              </form>
            </div>
          </CapabilityGate>

          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Registered HTTPS callback destinations</h2>
                <p className={styles.sectionDescription}>
                  Only verified HTTPS endpoints registered here can receive approval outcome
                  webhooks. Arbitrary request-time callback URLs are blocked.
                </p>
              </div>
              {canManageCallbacks ? (
                <button
                  type="button"
                  className={styles.buttonSecondary}
                  onClick={() => {
                    setRegisterOpen(true);
                    setRegisterError(null);
                  }}
                >
                  Register callback
                </button>
              ) : null}
            </div>

            <ResponsiveTable
              caption="Registered callback destinations"
              hideCaption
              columns={callbackColumns}
              rows={callbacks}
              getRowKey={(row) => row.id}
              emptyMessage="No callback destinations are registered for this resource."
            />
          </div>

          <CapabilityGate
            summary={resource.capabilities}
            capability="resource.delete"
            expectedTarget={resourceTarget}
            requireRecentAuth
            renderDisabled={(reason, requiresRecentAuth) => (
              <div className={styles.surface}>
                <h2 className={styles.sectionTitle}>Delete resource</h2>
                {requiresRecentAuth ? (
                  <RecentAuthBanner reason={reason} returnTo={settingsPath} />
                ) : (
                  <p className={styles.sectionDescription}>{reason}</p>
                )}
              </div>
            )}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Delete resource</h2>
              <p className={styles.sectionDescription}>
                Permanently removes this resource, its stored fields, API credentials, callback
                destinations, and guardian assignments.
              </p>
              <div className={styles.form}>
                <div className={styles.field}>
                  <label htmlFor="resource-delete-confirm" className={styles.label}>
                    Type {resource.name} to confirm deletion
                  </label>
                  <input
                    id="resource-delete-confirm"
                    type="text"
                    className={styles.input}
                    value={deleteConfirmName}
                    onChange={(event) => setDeleteConfirmName(event.target.value)}
                  />
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    disabled={deleteConfirmName.trim() !== resource.name}
                    className={styles.buttonDestructive}
                    onClick={() => setDeleteResourceOpen(true)}
                  >
                    Delete resource
                  </button>
                </div>
              </div>
            </div>
          </CapabilityGate>
        </>
      ) : null}

      <ModalDialog
        open={registerOpen}
        title="Register HTTPS callback destination"
        closedBy={callbackUrl.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setRegisterOpen(false);
          setCallbackUrl('');
          setCallbackSecret('');
          setRegisterError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setRegisterOpen(false);
                setCallbackUrl('');
                setCallbackSecret('');
                setRegisterError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="register-callback-form"
              disabled={registering || !callbackUrl.trim()}
              className={styles.buttonPrimary}
            >
              {registering ? 'Registering...' : 'Register endpoint'}
            </button>
          </>
        }
      >
        <form
          id="register-callback-form"
          className={styles.section}
          onSubmit={(event) => void handleRegisterCallback(event)}
        >
          <ErrorNotice error={registerError} />

          <div className={styles.field}>
            <label htmlFor="callback-url" className={styles.label}>
              HTTPS callback URL
            </label>
            <input
              id="callback-url"
              type="url"
              required
              maxLength={1024}
              className={`${styles.input} ${styles.mono}`}
              placeholder="https://hooks.example.com/purrmission"
              value={callbackUrl}
              onChange={(event) => setCallbackUrl(event.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="callback-secret" className={styles.label}>
              HMAC signing secret (optional, min 16 chars)
            </label>
            <input
              id="callback-secret"
              type="password"
              minLength={16}
              maxLength={256}
              className={`${styles.input} ${styles.mono}`}
              placeholder="Optional webhook signing secret"
              value={callbackSecret}
              onChange={(event) => setCallbackSecret(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(verifyTarget)}
        title="Verify callback destination"
        closedBy="closerequest"
        onClose={() => {
          setVerifyTarget(null);
          setVerifyToken('');
          setVerifyError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setVerifyTarget(null);
                setVerifyToken('');
                setVerifyError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="verify-callback-form"
              disabled={verifying || !verifyToken.trim()}
              className={styles.buttonPrimary}
            >
              {verifying ? 'Verifying...' : 'Complete verification'}
            </button>
          </>
        }
      >
        <form
          id="verify-callback-form"
          className={styles.section}
          onSubmit={(event) => void handleVerifyCallback(event)}
        >
          <p className={styles.sectionDescription}>
            Enter the UUID verification challenge token issued for{' '}
            <span className={styles.mono}>{verifyTarget?.url}</span>.
          </p>

          <ErrorNotice error={verifyError} />

          <div className={styles.field}>
            <label htmlFor="callback-verify-token" className={styles.label}>
              Verification token
            </label>
            <input
              id="callback-verify-token"
              type="text"
              required
              className={`${styles.input} ${styles.mono}`}
              placeholder="00000000-0000-0000-0000-000000000000"
              value={verifyToken}
              onChange={(event) => setVerifyToken(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(deleteCallbackTarget)}
        title="Delete callback destination"
        description={`Remove callback endpoint ${deleteCallbackTarget?.url ?? ''}? Future approval notifications will no longer be delivered to this URL.`}
        confirmLabel="Delete callback"
        destructive
        onConfirm={() => void handleDeleteCallback()}
        onCancel={() => setDeleteCallbackTarget(null)}
      />

      <ConfirmDialog
        open={deleteResourceOpen}
        title="Confirm resource deletion"
        description={`Delete resource ${resource?.name ?? ''} and all stored secret fields, credentials, and guardian records? This cannot be undone.`}
        confirmLabel="Delete resource"
        destructive
        onConfirm={() => void handleDeleteResource()}
        onCancel={() => setDeleteResourceOpen(false)}
      />
    </section>
  );
}
