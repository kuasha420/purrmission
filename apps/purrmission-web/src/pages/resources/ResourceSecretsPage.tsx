import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  createAccessRequest,
  createResourceField,
  deleteResourceField,
  getRequestDetail,
  getResource,
  listResourceFields,
  revealResourceField,
  type ResourceFieldMetadataDTO,
  type ResourceRecordDTO,
} from '../../api/ops.api.js';
import { parseApprovalStreamEvent, useEventStream } from '../../api/sse.js';
import type { ApprovalStreamEvent } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ConfirmDialog,
  ModalDialog,
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import {
  formatCountdown,
  formatTimestamp,
  resolveSecretActionMode,
  type PendingApprovalNotice,
} from '../ops.helpers.js';
import styles from '../ops.module.css';
import {
  EphemeralSecretCard,
  ErrorNotice,
  PageHeader,
  useEphemeralSecrets,
} from '../ops.shared.js';
import { ResourceSubNav } from './ResourceSubNav.js';

export function ResourceSecretsPage() {
  const { resourceId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { revealed, revealEntries, clearKey } = useEphemeralSecrets();

  const [resource, setResource] = useState<ResourceRecordDTO | null>(null);
  const [fields, setFields] = useState<readonly ResourceFieldMetadataDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Add/update field modal (dirty-form closedby="none")
  const [addOpen, setAddOpen] = useState(false);
  const [fieldName, setFieldName] = useState('');
  const [fieldValue, setFieldValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);

  // Delete field confirm
  const [deleteTarget, setDeleteTarget] = useState<ResourceFieldMetadataDTO | null>(null);

  // Opt-in scoped access request + SSE wait
  const [requestKey, setRequestKey] = useState<string | null>(null);
  const [requestReason, setRequestReason] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState<unknown>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalNotice | null>(null);
  const [approvedRequestId, setApprovedRequestId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) return;
      setError(null);
      try {
        const [res, fieldList] = await Promise.all([
          getResource(api, resourceId, signal),
          listResourceFields(api, resourceId, signal),
        ]);
        setResource(res);
        setFields(fieldList);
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
    if (!pendingApproval) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pendingApproval]);

  const pendingStreamState = useEventStream<ApprovalStreamEvent>({
    url: pendingApproval
      ? `/api/requests/${encodeURIComponent(pendingApproval.requestId)}/stream`
      : '',
    enabled: Boolean(pendingApproval) && !approvedRequestId,
    parseEvent: (raw) => parseApprovalStreamEvent(raw),
    onEvent: (event) => {
      if (!pendingApproval || event.requestId !== pendingApproval.requestId) return;
      if (event.status === 'APPROVED') {
        setApprovedRequestId(event.requestId);
        notify({
          message: `Access request ${event.requestId} was approved. Click redeem to reveal the field.`,
          tone: 'approved',
          durationMs: 7000,
        });
      } else if (event.status !== 'PENDING') {
        notify({
          message: `Access request ${event.requestId} ended with status ${event.status.toLowerCase()}.`,
          tone: 'denied',
          durationMs: 6000,
        });
        setPendingApproval(null);
      }
    },
    isTerminalEvent: (event) => event.status !== 'PENDING',
    poll: async (signal) => {
      if (!pendingApproval) return;
      const detail = await getRequestDetail(api, pendingApproval.requestId, signal);
      if (detail.status === 'APPROVED') {
        setApprovedRequestId(detail.requestId);
      } else if (detail.status !== 'PENDING') {
        setPendingApproval(null);
      }
    },
    pollIntervalMs: 5000,
  });

  const resourceTarget = useMemo(
    () => ({ type: 'RESOURCE' as const, id: resourceId }),
    [resourceId]
  );

  const handleRevealField = useCallback(
    async (field: ResourceFieldMetadataDTO) => {
      if (!resourceId) return;
      setBusyKey(field.key);
      setError(null);
      try {
        const result = await revealResourceField(api, resourceId, { name: field.key });
        if (result.status === 'revealed') {
          revealEntries({ [result.name]: result.value });
          notify({
            message: `Revealed ${result.name}. Auto-clears in 30 seconds.`,
            tone: 'neutral',
            durationMs: 4000,
          });
        } else if (result.status === 'denied') {
          const canRequest =
            result.approvalAvailable ||
            hasExactCapability(resource?.capabilities, 'request.create', resourceTarget);
          if (canRequest) {
            setRequestKey(field.key);
            setRequestReason('');
            setRequestError(null);
          } else {
            notify({
              message: result.message,
              tone: 'denied',
              durationMs: 6000,
            });
          }
        }
      } catch (err: unknown) {
        setError(err);
      } finally {
        setBusyKey(null);
      }
    },
    [api, notify, resource?.capabilities, resourceId, resourceTarget, revealEntries]
  );

  const handleRequestAccess = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !requestKey) return;
    setRequesting(true);
    setRequestError(null);
    try {
      const created = await createAccessRequest(api, {
        resourceId,
        action: 'secret.value.read',
        targetKey: requestKey,
        reason: requestReason.trim() || undefined,
      });
      setPendingApproval({
        requestId: created.requestId,
        expiresAt: created.expiresAt,
        keys: [requestKey],
      });
      setApprovedRequestId(null);
      setRequestKey(null);
      setRequestReason('');
      notify({
        message: `Submitted request ${created.requestId}. Waiting for guardian approval.`,
        tone: 'neutral',
        durationMs: 5000,
      });
    } catch (err: unknown) {
      setRequestError(err);
    } finally {
      setRequesting(false);
    }
  };

  const handleRedeemApproved = async () => {
    if (!resourceId || !pendingApproval || !approvedRequestId) return;
    const key = pendingApproval.keys[0];
    if (!key) return;
    setError(null);
    try {
      const detail = await getRequestDetail(api, approvedRequestId);
      if (!detail.grantId) {
        throw new Error('Grant ID is not available yet for this approved request.');
      }
      const result = await revealResourceField(api, resourceId, {
        name: key,
        grantId: detail.grantId,
      });
      if (result.status === 'revealed') {
        revealEntries({ [result.name]: result.value });
        setPendingApproval(null);
        setApprovedRequestId(null);
        notify({
          message: `Redeemed grant for ${result.name}. Auto-clears in 30 seconds.`,
          tone: 'approved',
          durationMs: 5000,
        });
      }
    } catch (err: unknown) {
      setError(err);
    }
  };

  const resetAddDialog = () => {
    setAddOpen(false);
    setFieldName('');
    setFieldValue('');
    setSaveError(null);
  };

  const handleCreateField = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !fieldName.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      await createResourceField(api, resourceId, {
        name: fieldName,
        value: fieldValue,
      });
      notify({
        message: `Stored secret field ${fieldName.trim()}.`,
        tone: 'approved',
        durationMs: 4000,
      });
      resetAddDialog();
      await loadData();
    } catch (err: unknown) {
      setSaveError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteField = async () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!resourceId || !target) return;
    setError(null);
    try {
      await deleteResourceField(api, resourceId, target.key);
      clearKey(target.key);
      notify({
        message: `Deleted field ${target.key}.`,
        tone: 'neutral',
        durationMs: 4000,
      });
      await loadData();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const columns: readonly ResponsiveTableColumn<ResourceFieldMetadataDTO>[] = useMemo(
    () => [
      {
        id: 'key',
        header: 'Field name',
        mono: true,
        render: (row) => row.key,
      },
      {
        id: 'version',
        header: 'Version',
        mono: true,
        render: (row) => row.version,
      },
      {
        id: 'updatedAt',
        header: 'Updated',
        render: (row) => (
          <span className={styles.tabular}>
            {row.updatedAt ? formatTimestamp(row.updatedAt) : 'Recorded'}
          </span>
        ),
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => {
          const actionResolution = resolveSecretActionMode(
            row.capabilities,
            resource?.capabilities,
            {
              type: 'SECRET',
              resourceId,
              key: row.key,
            }
          );
          const canDeleteRow =
            hasExactCapability(row.capabilities, 'secret.delete') ||
            hasExactCapability(resource?.capabilities, 'secret.delete', resourceTarget);
          const isBusy = busyKey === row.key;

          return (
            <div className={styles.buttonRow}>
              {actionResolution.mode === 'reveal' ? (
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
                  onClick={() => void handleRevealField(row)}
                >
                  {isBusy
                    ? 'Revealing...'
                    : revealed.has(row.key)
                      ? 'Refresh reveal'
                      : 'Reveal value'}
                </button>
              ) : actionResolution.mode === 'request-approval' ? (
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonPrimary} ${styles.buttonCompact}`}
                  onClick={() => {
                    setRequestKey(row.key);
                    setRequestReason('');
                    setRequestError(null);
                  }}
                >
                  Request scoped access
                </button>
              ) : (
                <span className={styles.cellSubtle}>Metadata only</span>
              )}

              {canDeleteRow ? (
                <button
                  type="button"
                  className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                  onClick={() => setDeleteTarget(row)}
                >
                  Delete
                </button>
              ) : null}
            </div>
          );
        },
      },
    ],
    [busyKey, handleRevealField, resource?.capabilities, resourceId, resourceTarget, revealed]
  );

  const isAddDirty = fieldName.trim().length > 0 || fieldValue.length > 0;
  const revealedList = [...revealed.values()];

  return (
    <section className={styles.view}>
      <PageHeader
        title="Resource secrets"
        description="Inspect field metadata and authorize explicit reveals or scoped access requests."
        breadcrumbs={[
          { label: 'Resources', to: '/resources' },
          { label: resource?.name ?? resourceId, to: `/resources/${resourceId}` },
          { label: 'Secrets' },
        ]}
        actions={
          <CapabilityGate
            summary={resource?.capabilities}
            capability="secret.write"
            expectedTarget={resourceTarget}
          >
            <button
              type="button"
              className={styles.buttonPrimary}
              onClick={() => {
                setAddOpen(true);
                setSaveError(null);
              }}
            >
              Add secret field
            </button>
          </CapabilityGate>
        }
      />

      <ResourceSubNav resourceId={resourceId} resource={resource} active="secrets" />

      <ErrorNotice error={error} onRetry={() => void loadData()} />

      {pendingApproval ? (
        <div
          className={`${styles.notice} ${
            approvedRequestId ? styles.noticeApproved : styles.noticeAccent
          }`}
        >
          <div className={styles.noticeBody}>
            <p className={styles.noticeTitle}>
              {approvedRequestId
                ? 'Scoped access request approved'
                : 'Waiting for guardian approval'}
            </p>
            <p className={styles.noticeText}>
              Request <span className={styles.mono}>{pendingApproval.requestId}</span> for{' '}
              <span className={styles.mono}>{pendingApproval.keys.join(', ')}</span>.{' '}
              {approvedRequestId
                ? 'Redeem now to reveal the approved value.'
                : `Expires in ${formatCountdown(pendingApproval.expiresAt, nowMs)} (${pendingStreamState === 'open' ? 'stream connected' : 'polling'}).`}
            </p>
          </div>
          <div className={styles.buttonRow}>
            {approvedRequestId ? (
              <button
                type="button"
                className={styles.buttonPrimary}
                onClick={() => void handleRedeemApproved()}
              >
                Redeem and reveal
              </button>
            ) : null}
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setPendingApproval(null);
                setApprovedRequestId(null);
              }}
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      {revealedList.length > 0 ? (
        <div className={styles.section}>
          <h2 className={styles.sectionTitle}>Revealed values</h2>
          {revealedList.map((entry) => (
            <EphemeralSecretCard key={entry.key} entry={entry} onClear={clearKey} />
          ))}
        </div>
      ) : null}

      {loading ? (
        <p className={styles.loadingState}>Loading resource fields...</p>
      ) : (
        <ResponsiveTable
          caption="Resource secret fields"
          hideCaption
          columns={columns}
          rows={fields}
          getRowKey={(row) => row.key}
          emptyMessage="No secret fields are stored on this resource."
        />
      )}

      <ModalDialog
        open={addOpen}
        title="Add secret field"
        closedBy={isAddDirty ? 'none' : 'closerequest'}
        onClose={resetAddDialog}
        footer={
          <>
            <button type="button" className={styles.buttonSecondary} onClick={resetAddDialog}>
              Cancel
            </button>
            <button
              type="submit"
              form="add-resource-field-form"
              disabled={saving || !fieldName.trim()}
              className={styles.buttonPrimary}
            >
              {saving ? 'Saving...' : 'Save field'}
            </button>
          </>
        }
      >
        <form
          id="add-resource-field-form"
          className={styles.section}
          onSubmit={(event) => void handleCreateField(event)}
        >
          <ErrorNotice error={saveError} />

          <div className={styles.field}>
            <label htmlFor="resource-field-name" className={styles.label}>
              Field name
            </label>
            <input
              id="resource-field-name"
              type="text"
              required
              maxLength={64}
              pattern="[A-Za-z0-9_-]+"
              className={`${styles.input} ${styles.mono}`}
              placeholder="api_signing_secret"
              value={fieldName}
              onChange={(event) => setFieldName(event.target.value)}
            />
            <span className={styles.fieldHint}>
              Letters, numbers, underscores, and hyphens only.
            </span>
          </div>

          <div className={styles.field}>
            <label htmlFor="resource-field-value" className={styles.label}>
              Secret value
            </label>
            <textarea
              id="resource-field-value"
              required
              maxLength={10240}
              className={`${styles.textarea} ${styles.mono}`}
              placeholder="Enter plaintext value"
              value={fieldValue}
              onChange={(event) => setFieldValue(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(requestKey)}
        title="Request scoped access"
        closedBy={requestReason.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setRequestKey(null);
          setRequestReason('');
          setRequestError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setRequestKey(null);
                setRequestReason('');
                setRequestError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="request-field-access-form"
              disabled={requesting || !requestKey}
              className={styles.buttonPrimary}
            >
              {requesting ? 'Submitting...' : 'Submit request'}
            </button>
          </>
        }
      >
        <form
          id="request-field-access-form"
          className={styles.section}
          onSubmit={(event) => void handleRequestAccess(event)}
        >
          <p className={styles.sectionDescription}>
            Request a one-time guardian grant scoped to{' '}
            <span className={styles.mono}>{requestKey}</span>.
          </p>

          <ErrorNotice error={requestError} />

          <div className={styles.field}>
            <label htmlFor="resource-field-reason" className={styles.label}>
              Reason for access (optional)
            </label>
            <textarea
              id="resource-field-reason"
              maxLength={500}
              className={styles.textarea}
              placeholder="Rotating downstream integration credentials."
              value={requestReason}
              onChange={(event) => setRequestReason(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete secret field"
        description={`Delete field ${deleteTarget?.key ?? ''} from ${resource?.name ?? 'this resource'}?`}
        confirmLabel="Delete field"
        destructive
        onConfirm={() => void handleDeleteField()}
        onCancel={() => setDeleteTarget(null)}
      />
    </section>
  );
}
