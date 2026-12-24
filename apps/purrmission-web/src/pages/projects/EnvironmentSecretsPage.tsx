import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  getProject,
  getRequestDetail,
  listEnvironments,
  listEnvironmentSecrets,
  putEnvironmentSecrets,
  revealEnvironmentSecrets,
  type EnvironmentRecordDTO,
  type ProjectRecordDTO,
} from '../../api/ops.api.js';
import { parseApprovalStreamEvent, useEventStream } from '../../api/sse.js';
import type { ApprovalStreamEvent, SecretMetadataDTO } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import {
  ModalDialog,
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import {
  extractPendingApprovalNotice,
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
  SectionSubNav,
  useEphemeralSecrets,
} from '../ops.shared.js';

export function EnvironmentSecretsPage() {
  const { projectId = '', envId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { revealed, revealEntries, clearKey } = useEphemeralSecrets();

  const [project, setProject] = useState<ProjectRecordDTO | null>(null);
  const [environment, setEnvironment] = useState<EnvironmentRecordDTO | null>(null);
  const [secrets, setSecrets] = useState<readonly SecretMetadataDTO[]>([]);
  const [filterText, setFilterText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Add / update secret modal state (dirty-form guarded with closedby="none")
  const [writeOpen, setWriteOpen] = useState(false);
  const [writeKey, setWriteKey] = useState('');
  const [writeValue, setWriteValue] = useState('');
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState<unknown>(null);

  // Scoped access request modal & live SSE wait state
  const [requestTargetKey, setRequestTargetKey] = useState<string | null>(null);
  const [requestReason, setRequestReason] = useState('');
  const [requestSubmitting, setRequestSubmitting] = useState(false);
  const [requestError, setRequestError] = useState<unknown>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalNotice | null>(null);
  const [approvedRequestId, setApprovedRequestId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId || !envId) return;
      setError(null);
      try {
        const [proj, envPage, secretPage] = await Promise.all([
          getProject(api, projectId, signal),
          listEnvironments(api, projectId, signal),
          listEnvironmentSecrets(api, projectId, envId, {
            filter: filterText.trim() || undefined,
            signal,
          }),
        ]);
        setProject(proj);
        setEnvironment(envPage.items.find((item) => item.id === envId) ?? null);
        setSecrets(secretPage.items);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, envId, filterText, projectId]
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

  const handlePendingStreamEvent = useCallback(
    (event: ApprovalStreamEvent) => {
      if (!pendingApproval || event.requestId !== pendingApproval.requestId) return;
      if (event.status === 'APPROVED') {
        setApprovedRequestId(event.requestId);
        notify({
          message: `Access request ${event.requestId} was approved. Click redeem to reveal the requested key.`,
          tone: 'approved',
          durationMs: 7000,
        });
      } else if (
        event.status === 'DENIED' ||
        event.status === 'EXPIRED' ||
        event.status === 'CANCELLED'
      ) {
        notify({
          message: `Access request ${event.requestId} ended with status ${event.status.toLowerCase()}.`,
          tone: 'denied',
          durationMs: 6000,
        });
        setPendingApproval(null);
      }
    },
    [notify, pendingApproval]
  );

  const pendingStreamState = useEventStream<ApprovalStreamEvent>({
    url: pendingApproval
      ? `/api/requests/${encodeURIComponent(pendingApproval.requestId)}/stream`
      : '',
    enabled: Boolean(pendingApproval) && !approvedRequestId,
    parseEvent: (raw) => parseApprovalStreamEvent(raw),
    onEvent: handlePendingStreamEvent,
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

  const canWriteSecrets = useMemo(() => {
    if (secrets.some((item) => hasExactCapability(item.capabilities, 'secret.write'))) {
      return true;
    }
    return hasExactCapability(environment?.capabilities, 'environment.update');
  }, [environment?.capabilities, secrets]);

  const handleDirectReveal = useCallback(
    async (secret: SecretMetadataDTO) => {
      if (!projectId || !envId) return;
      setBusyKey(secret.key);
      setError(null);
      try {
        const result = await revealEnvironmentSecrets(api, projectId, envId, {
          keys: [secret.key],
        });
        if (result.status === 'revealed') {
          revealEntries(result.secrets);
          notify({
            message: `Revealed ${secret.key}. Clears automatically in 30 seconds.`,
            tone: 'neutral',
            durationMs: 4000,
          });
        } else if (result.status === 'pending') {
          setPendingApproval(extractPendingApprovalNotice(result));
          setApprovedRequestId(null);
        } else if (result.status === 'denied') {
          if (result.approvalAvailable) {
            setRequestTargetKey(secret.key);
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
    [api, envId, notify, projectId, revealEntries]
  );

  const handleSubmitApprovalRequest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !envId || !requestTargetKey) return;
    setRequestSubmitting(true);
    setRequestError(null);
    try {
      const result = await revealEnvironmentSecrets(api, projectId, envId, {
        keys: [requestTargetKey],
        requestApproval: true,
        reason: requestReason.trim() || undefined,
      });
      if (result.status === 'pending') {
        setPendingApproval(extractPendingApprovalNotice(result));
        setApprovedRequestId(null);
        setRequestTargetKey(null);
        setRequestReason('');
        notify({
          message: `Approval request ${result.requestId} submitted. Watching stream for guardian decision.`,
          tone: 'neutral',
          durationMs: 5000,
        });
      } else if (result.status === 'revealed') {
        revealEntries(result.secrets);
        setRequestTargetKey(null);
      } else {
        setRequestError(new Error(result.message));
      }
    } catch (err: unknown) {
      setRequestError(err);
    } finally {
      setRequestSubmitting(false);
    }
  };

  const handleRedeemApproved = async () => {
    if (!projectId || !envId || !pendingApproval || !approvedRequestId) return;
    setError(null);
    try {
      const detail = await getRequestDetail(api, approvedRequestId);
      if (!detail.grantId) {
        throw new Error('Grant ID is not yet available for this approved request.');
      }
      const result = await revealEnvironmentSecrets(api, projectId, envId, {
        keys: pendingApproval.keys,
        grantId: detail.grantId,
      });
      if (result.status === 'revealed') {
        revealEntries(result.secrets);
        setPendingApproval(null);
        setApprovedRequestId(null);
        notify({
          message: 'Redeemed scoped grant. Secret clears automatically after 30 seconds.',
          tone: 'approved',
          durationMs: 5000,
        });
      }
    } catch (err: unknown) {
      setError(err);
    }
  };

  const resetWriteDialog = () => {
    setWriteOpen(false);
    setWriteKey('');
    setWriteValue('');
    setWriteError(null);
  };

  const handleWriteSecret = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedKey = writeKey.trim();
    if (!projectId || !envId || !trimmedKey) return;
    setWriting(true);
    setWriteError(null);
    try {
      await putEnvironmentSecrets(api, projectId, envId, {
        [trimmedKey]: writeValue,
      });
      notify({
        message: `Stored secret ${trimmedKey}.`,
        tone: 'approved',
        durationMs: 4000,
      });
      resetWriteDialog();
      await loadData();
    } catch (err: unknown) {
      setWriteError(err);
    } finally {
      setWriting(false);
    }
  };

  const subNavItems = useMemo(
    () => [
      {
        label: 'Overview',
        to: `/projects/${projectId}/environments/${envId}`,
        active: false,
      },
      {
        label: 'Secrets',
        to: `/projects/${projectId}/environments/${envId}/secrets`,
        active: true,
      },
      ...(environment?.resourceId
        ? [
            {
              label: 'Linked resource',
              to: `/resources/${environment.resourceId}`,
              active: false,
            },
          ]
        : []),
    ],
    [envId, environment?.resourceId, projectId]
  );

  const columns: readonly ResponsiveTableColumn<SecretMetadataDTO>[] = useMemo(
    () => [
      {
        id: 'key',
        header: 'Key',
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
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.updatedAt)}</span>,
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => {
          const actionResolution = resolveSecretActionMode(row.capabilities, undefined, {
            type: 'SECRET',
            resourceId: row.resourceId,
            key: row.key,
          });
          const canEditRow = hasExactCapability(row.capabilities, 'secret.write', {
            type: 'SECRET',
            resourceId: row.resourceId,
            key: row.key,
          });
          const isRevealed = revealed.has(row.key);
          const isBusy = busyKey === row.key;

          return (
            <div className={styles.buttonRow}>
              {actionResolution.mode === 'reveal' ? (
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
                  onClick={() => void handleDirectReveal(row)}
                >
                  {isBusy ? 'Revealing...' : isRevealed ? 'Refresh reveal' : 'Reveal value'}
                </button>
              ) : actionResolution.mode === 'request-approval' ? (
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonPrimary} ${styles.buttonCompact}`}
                  onClick={() => {
                    setRequestTargetKey(row.key);
                    setRequestReason('');
                    setRequestError(null);
                  }}
                >
                  Request scoped access
                </button>
              ) : (
                <span className={styles.cellSubtle}>Metadata only</span>
              )}

              {canEditRow ? (
                <button
                  type="button"
                  className={`${styles.buttonQuiet} ${styles.buttonCompact}`}
                  onClick={() => {
                    setWriteKey(row.key);
                    setWriteValue('');
                    setWriteError(null);
                    setWriteOpen(true);
                  }}
                >
                  Update
                </button>
              ) : null}
            </div>
          );
        },
      },
    ],
    [busyKey, handleDirectReveal, revealed]
  );

  const isWriteDirty = writeKey.trim().length > 0 || writeValue.length > 0;
  const revealedList = [...revealed.values()];

  return (
    <section className={styles.view}>
      <PageHeader
        title="Environment secrets"
        description="Browse secret metadata only. Values remain encrypted until you explicitly reveal or redeem a scoped grant."
        breadcrumbs={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name ?? projectId, to: `/projects/${projectId}` },
          {
            label: environment?.name ?? envId,
            to: `/projects/${projectId}/environments/${envId}`,
          },
          { label: 'Secrets' },
        ]}
        actions={
          canWriteSecrets ? (
            <button
              type="button"
              className={styles.buttonPrimary}
              onClick={() => {
                setWriteKey('');
                setWriteValue('');
                setWriteError(null);
                setWriteOpen(true);
              }}
            >
              Add secret
            </button>
          ) : null
        }
      />

      <SectionSubNav label="Environment sections" items={subNavItems} />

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
              Request <span className={styles.mono}>{pendingApproval.requestId}</span> for keys{' '}
              <span className={styles.mono}>{pendingApproval.keys.join(', ')}</span>.{' '}
              {approvedRequestId
                ? 'Redeem now to decrypt the approved secret bundle.'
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

      <div className={styles.toolbar}>
        <div className={styles.field}>
          <label htmlFor="env-secrets-filter" className="sr-only">
            Filter secret keys
          </label>
          <input
            id="env-secrets-filter"
            type="search"
            className={`${styles.input} ${styles.inputCompact}`}
            placeholder="Filter keys..."
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
        </div>
        <span className={styles.toolbarMeta}>{secrets.length} keys</span>
      </div>

      {loading ? (
        <p className={styles.loadingState}>Loading secret metadata...</p>
      ) : (
        <ResponsiveTable
          caption="Environment secret metadata"
          hideCaption
          columns={columns}
          rows={secrets}
          getRowKey={(row) => row.id}
          emptyMessage="No secrets are stored in this environment."
        />
      )}

      <ModalDialog
        open={writeOpen}
        title={writeKey ? `Set secret ${writeKey}` : 'Add secret'}
        closedBy={isWriteDirty ? 'none' : 'closerequest'}
        onClose={resetWriteDialog}
        footer={
          <>
            <button type="button" className={styles.buttonSecondary} onClick={resetWriteDialog}>
              Cancel
            </button>
            <button
              type="submit"
              form="env-secret-write-form"
              disabled={writing || !writeKey.trim()}
              className={styles.buttonPrimary}
            >
              {writing ? 'Saving...' : 'Save secret'}
            </button>
          </>
        }
      >
        <form
          id="env-secret-write-form"
          className={styles.section}
          onSubmit={(event) => void handleWriteSecret(event)}
        >
          <p className={styles.sectionDescription}>
            Writes the encrypted value via PUT. Existing values are never preloaded into this form.
          </p>

          <ErrorNotice error={writeError} />

          <div className={styles.field}>
            <label htmlFor="env-secret-key" className={styles.label}>
              Secret key
            </label>
            <input
              id="env-secret-key"
              type="text"
              required
              maxLength={250}
              className={`${styles.input} ${styles.mono}`}
              placeholder="DATABASE_URL"
              value={writeKey}
              onChange={(event) => setWriteKey(event.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="env-secret-value" className={styles.label}>
              Secret value
            </label>
            <textarea
              id="env-secret-value"
              required
              maxLength={65536}
              className={`${styles.textarea} ${styles.mono}`}
              placeholder="Enter new plaintext value"
              value={writeValue}
              onChange={(event) => setWriteValue(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(requestTargetKey)}
        title="Request scoped access"
        closedBy={requestReason.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setRequestTargetKey(null);
          setRequestReason('');
          setRequestError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setRequestTargetKey(null);
                setRequestReason('');
                setRequestError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="env-secret-request-form"
              disabled={requestSubmitting || !requestTargetKey}
              className={styles.buttonPrimary}
            >
              {requestSubmitting ? 'Submitting...' : 'Submit request'}
            </button>
          </>
        }
      >
        <form
          id="env-secret-request-form"
          className={styles.section}
          onSubmit={(event) => void handleSubmitApprovalRequest(event)}
        >
          <p className={styles.sectionDescription}>
            Request a one-time guardian approval grant scoped exclusively to{' '}
            <span className={styles.mono}>{requestTargetKey}</span>.
          </p>

          <ErrorNotice error={requestError} />

          <div className={styles.field}>
            <label htmlFor="env-request-reason" className={styles.label}>
              Reason for access (optional)
            </label>
            <textarea
              id="env-request-reason"
              maxLength={500}
              className={styles.textarea}
              placeholder="Investigating production webhook delivery errors."
              value={requestReason}
              onChange={(event) => setRequestReason(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>
    </section>
  );
}
