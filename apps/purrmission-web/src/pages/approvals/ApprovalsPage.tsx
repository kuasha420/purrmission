import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelRequest,
  decideRequest,
  listRequests,
  type ApprovalRequestDTO,
} from '../../api/ops.api.js';
import { parseApprovalStreamEvent, useEventStream } from '../../api/sse.js';
import type { ApprovalStreamEvent } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ModalDialog,
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import {
  canRedeemApprovedRequest,
  evaluateApprovalDecisionControl,
  formatActionLabel,
  formatCountdown,
  formatRequestTargetSummary,
  formatTimestamp,
} from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ApprovalStatusText, ErrorNotice, PageHeader } from '../ops.shared.js';
import { GrantRedeemDialog } from './GrantRedeemDialog.js';

type ApprovalsTab = 'queue' | 'own';

function formatStreamState(state: string): string {
  switch (state) {
    case 'open':
      return 'Stream connected';
    case 'polling':
      return 'Polling updates every 5s';
    case 'connecting':
      return 'Connecting stream';
    default:
      return 'Updates paused';
  }
}

export function ApprovalsPage() {
  const { api, session } = useAuth();
  const { notify } = useToast();

  const [activeTab, setActiveTab] = useState<ApprovalsTab>('queue');
  const [queueItems, setQueueItems] = useState<readonly ApprovalRequestDTO[]>([]);
  const [ownItems, setOwnItems] = useState<readonly ApprovalRequestDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [totpApproveTarget, setTotpApproveTarget] = useState<ApprovalRequestDTO | null>(null);
  const [consentIdInput, setConsentIdInput] = useState('');
  const [redeemTarget, setRedeemTarget] = useState<ApprovalRequestDTO | null>(null);

  const loadRequests = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const [queuePage, ownPage] = await Promise.all([
          listRequests(api, { scope: 'queue', limit: 50, signal }),
          listRequests(api, { scope: 'own', limit: 50, signal }),
        ]);
        setQueueItems(queuePage.items);
        setOwnItems(ownPage.items);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadRequests(controller.signal);
    return () => controller.abort();
  }, [loadRequests]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const handleStreamEvent = useCallback(
    (event: ApprovalStreamEvent) => {
      void loadRequests();
      if (event.eventType === 'REQUEST_APPROVED' && event.requesterId === session?.discordUserId) {
        notify({
          message: `Access request ${event.requestId} was approved and is ready to redeem.`,
          tone: 'approved',
          durationMs: 6000,
        });
      } else if (
        event.eventType === 'REQUEST_DENIED' &&
        event.requesterId === session?.discordUserId
      ) {
        notify({
          message: `Access request ${event.requestId} was denied.`,
          tone: 'denied',
          durationMs: 6000,
        });
      }
    },
    [loadRequests, notify, session?.discordUserId]
  );

  const streamState = useEventStream<ApprovalStreamEvent>({
    url: '/api/approvals/stream',
    enabled: Boolean(session),
    parseEvent: (raw) => parseApprovalStreamEvent(raw),
    onEvent: handleStreamEvent,
    poll: async (signal) => {
      await loadRequests(signal);
    },
    pollIntervalMs: 5000,
  });

  const handleDecision = useCallback(
    async (request: ApprovalRequestDTO, decision: 'APPROVE' | 'DENY', consentId?: string) => {
      setBusyId(request.id);
      setError(null);
      try {
        await decideRequest(api, request.id, decision, consentId);
        notify({
          message:
            decision === 'APPROVE'
              ? `Approved request ${request.id}.`
              : `Denied request ${request.id}.`,
          tone: decision === 'APPROVE' ? 'approved' : 'denied',
          durationMs: 5000,
        });
        setTotpApproveTarget(null);
        setConsentIdInput('');
        await loadRequests();
      } catch (err: unknown) {
        setError(err);
      } finally {
        setBusyId(null);
      }
    },
    [api, loadRequests, notify]
  );

  const handleCancel = useCallback(
    async (request: ApprovalRequestDTO) => {
      setBusyId(request.id);
      setError(null);
      try {
        await cancelRequest(api, request.id);
        notify({
          message: `Cancelled request ${request.id}.`,
          tone: 'neutral',
          durationMs: 5000,
        });
        await loadRequests();
      } catch (err: unknown) {
        setError(err);
      } finally {
        setBusyId(null);
      }
    },
    [api, loadRequests, notify]
  );

  const pendingQueueCount = useMemo(
    () => queueItems.filter((item) => item.status === 'PENDING').length,
    [queueItems]
  );

  const activeRows = activeTab === 'queue' ? queueItems : ownItems;

  const columns: readonly ResponsiveTableColumn<ApprovalRequestDTO>[] = useMemo(() => {
    if (activeTab === 'queue') {
      return [
        {
          id: 'target',
          header: 'Target',
          render: (row) => (
            <div className={styles.cellStack}>
              <span className={styles.mono}>{formatRequestTargetSummary(row.target)}</span>
              <span className={`${styles.cellSubtle} ${styles.mono}`}>{row.id}</span>
            </div>
          ),
        },
        {
          id: 'action',
          header: 'Action',
          render: (row) => (
            <div className={styles.cellStack}>
              <span>{formatActionLabel(row.action)}</span>
              {row.reason ? <span className={styles.cellSubtle}>{row.reason}</span> : null}
            </div>
          ),
        },
        {
          id: 'requester',
          header: 'Requester',
          mono: true,
          render: (row) => row.requesterId ?? 'Protected',
        },
        {
          id: 'status',
          header: 'Status',
          render: (row) => <ApprovalStatusText status={row.status} />,
        },
        {
          id: 'expires',
          header: 'Expires',
          render: (row) => (
            <div className={styles.cellStack}>
              <span className={styles.tabular}>
                {row.status === 'PENDING' ? formatCountdown(row.expiresAt, nowMs) : 'Closed'}
              </span>
              <span className={`${styles.cellSubtle} ${styles.tabular}`}>
                {formatTimestamp(row.expiresAt)}
              </span>
            </div>
          ),
        },
        {
          id: 'decision',
          header: 'Decision',
          align: 'end',
          render: (row) => {
            const control = evaluateApprovalDecisionControl(row, session?.discordUserId);
            if (!control.visible) {
              return <span className={styles.cellSubtle}>View only</span>;
            }
            if (control.disabled) {
              return (
                <div className={styles.cellStackEnd}>
                  <div className={styles.buttonRow}>
                    <button
                      type="button"
                      disabled
                      className={`${styles.buttonApprove} ${styles.buttonCompact}`}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled
                      className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                    >
                      Deny
                    </button>
                  </div>
                  {control.reason ? (
                    <span className={styles.inlineReason}>{control.reason}</span>
                  ) : null}
                </div>
              );
            }

            const isBusy = busyId === row.id;
            return (
              <div className={styles.buttonRow}>
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonApprove} ${styles.buttonCompact}`}
                  onClick={() => {
                    if (control.requiresConsentId) {
                      setTotpApproveTarget(row);
                      setConsentIdInput('');
                    } else {
                      void handleDecision(row, 'APPROVE');
                    }
                  }}
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                  onClick={() => void handleDecision(row, 'DENY')}
                >
                  Deny
                </button>
              </div>
            );
          },
        },
      ];
    }

    return [
      {
        id: 'target',
        header: 'Target',
        render: (row) => (
          <div className={styles.cellStack}>
            <span className={styles.mono}>{formatRequestTargetSummary(row.target)}</span>
            <span className={`${styles.cellSubtle} ${styles.mono}`}>{row.id}</span>
          </div>
        ),
      },
      {
        id: 'action',
        header: 'Action',
        render: (row) => formatActionLabel(row.action),
      },
      {
        id: 'status',
        header: 'Status',
        render: (row) => <ApprovalStatusText status={row.status} />,
      },
      {
        id: 'expires',
        header: 'Expires',
        render: (row) => (
          <div className={styles.cellStack}>
            <span className={styles.tabular}>
              {row.status === 'PENDING' || row.status === 'APPROVED'
                ? formatCountdown(row.grant?.expiresAt ?? row.expiresAt, nowMs)
                : 'Closed'}
            </span>
            <span className={`${styles.cellSubtle} ${styles.tabular}`}>
              {formatTimestamp(row.grant?.expiresAt ?? row.expiresAt)}
            </span>
          </div>
        ),
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => {
          const isBusy = busyId === row.id;
          const redeemable = canRedeemApprovedRequest(row, nowMs);
          return (
            <div className={styles.buttonRow}>
              {row.status === 'PENDING' ? (
                <CapabilityGate
                  summary={row.capabilities}
                  capability="request.cancel-own"
                  expectedTarget={{ type: 'APPROVAL_REQUEST', id: row.id }}
                >
                  <button
                    type="button"
                    disabled={isBusy}
                    className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
                    onClick={() => void handleCancel(row)}
                  >
                    Cancel
                  </button>
                </CapabilityGate>
              ) : null}

              {row.status === 'APPROVED' ? (
                <button
                  type="button"
                  disabled={!redeemable}
                  className={`${styles.buttonPrimary} ${styles.buttonCompact}`}
                  onClick={() => setRedeemTarget(row)}
                >
                  {redeemable ? 'Redeem grant' : 'Grant used or expired'}
                </button>
              ) : null}
            </div>
          );
        },
      },
    ];
  }, [activeTab, busyId, handleCancel, handleDecision, nowMs, session?.discordUserId]);

  return (
    <section className={styles.view}>
      <PageHeader
        title="Approvals"
        description="Review guardian approval requests and redeem approved one-time grants."
        actions={
          <button
            type="button"
            className={styles.buttonSecondary}
            onClick={() => void loadRequests()}
          >
            Refresh
          </button>
        }
      />

      <div className={styles.toolbar}>
        <div role="tablist" aria-label="Approval queues" className={styles.segmented}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'queue'}
            className={styles.segmentTab}
            onClick={() => setActiveTab('queue')}
          >
            <span>Guardian queue</span>
            <span className={styles.tabular}>({pendingQueueCount})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'own'}
            className={styles.segmentTab}
            onClick={() => setActiveTab('own')}
          >
            <span>My requests</span>
            <span className={styles.tabular}>({ownItems.length})</span>
          </button>
        </div>

        <div className={styles.toolbarMeta}>
          <span>{formatStreamState(streamState)}</span>
        </div>
      </div>

      <ErrorNotice error={error} onRetry={() => void loadRequests()} />

      {loading ? (
        <p className={styles.loadingState}>Loading approval metadata...</p>
      ) : (
        <ResponsiveTable
          caption={activeTab === 'queue' ? 'Guardian approval queue' : 'Your access requests'}
          hideCaption
          columns={columns}
          rows={activeRows}
          getRowKey={(row) => row.id}
          emptyMessage={
            activeTab === 'queue'
              ? 'No guardian approval requests are currently assigned to you.'
              : 'You have not submitted any access requests.'
          }
        />
      )}

      <ModalDialog
        open={Boolean(totpApproveTarget)}
        title="Approve 2FA access request"
        closedBy="closerequest"
        onClose={() => {
          setTotpApproveTarget(null);
          setConsentIdInput('');
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setTotpApproveTarget(null);
                setConsentIdInput('');
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className={styles.buttonPrimary}
              disabled={!totpApproveTarget || busyId === totpApproveTarget.id}
              onClick={() => {
                if (totpApproveTarget) {
                  void handleDecision(totpApproveTarget, 'APPROVE', consentIdInput);
                }
              }}
            >
              Confirm approval
            </button>
          </>
        }
      >
        <div className={styles.section}>
          <p className={styles.sectionDescription}>
            Delegated 2FA requests may require a delegation consent ID from the TOTP account owner.
            Leave this blank if the linked delegation policy allows guardian approval directly.
          </p>
          <div className={styles.field}>
            <label htmlFor="approval-consent-id" className={styles.label}>
              Delegation consent ID (optional)
            </label>
            <input
              id="approval-consent-id"
              type="text"
              className={`${styles.input} ${styles.mono}`}
              placeholder="UUID consent identifier"
              value={consentIdInput}
              onChange={(event) => setConsentIdInput(event.target.value)}
            />
          </div>
        </div>
      </ModalDialog>

      <GrantRedeemDialog
        request={redeemTarget}
        onClose={() => setRedeemTarget(null)}
        onRedeemed={() => void loadRequests()}
      />
    </section>
  );
}
