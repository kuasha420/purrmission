import { useCallback, useEffect, useMemo, useState } from 'react';
import { cancelRequest, listRequests, type ApprovalRequestDTO } from '../../api/ops.api.js';
import { parseApprovalStreamEvent, useEventStream } from '../../api/sse.js';
import type { ApprovalStatus, ApprovalStreamEvent } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import {
  canRedeemApprovedRequest,
  formatActionLabel,
  formatCountdown,
  formatRequestTargetSummary,
  formatTimestamp,
} from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ApprovalStatusText, ErrorNotice, PageHeader } from '../ops.shared.js';
import { GrantRedeemDialog } from './GrantRedeemDialog.js';

type StatusFilter = 'ALL' | ApprovalStatus;

export function RequestsPage() {
  const { api, session } = useAuth();
  const { notify } = useToast();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [items, setItems] = useState<readonly ApprovalRequestDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [redeemTarget, setRedeemTarget] = useState<ApprovalRequestDTO | null>(null);

  const loadOwnRequests = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const page = await listRequests(api, {
          scope: 'own',
          status: statusFilter === 'ALL' ? undefined : statusFilter,
          limit: 50,
          signal,
        });
        setItems(page.items);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, statusFilter]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadOwnRequests(controller.signal);
    return () => controller.abort();
  }, [loadOwnRequests]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const streamState = useEventStream<ApprovalStreamEvent>({
    url: '/api/approvals/stream',
    enabled: Boolean(session),
    parseEvent: (raw) => parseApprovalStreamEvent(raw),
    onEvent: (event) => {
      if (event.requesterId === session?.discordUserId) {
        void loadOwnRequests();
      }
    },
    poll: async (signal) => {
      await loadOwnRequests(signal);
    },
    pollIntervalMs: 5000,
  });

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
        await loadOwnRequests();
      } catch (err: unknown) {
        setError(err);
      } finally {
        setBusyId(null);
      }
    },
    [api, loadOwnRequests, notify]
  );

  const columns: readonly ResponsiveTableColumn<ApprovalRequestDTO>[] = useMemo(
    () => [
      {
        id: 'target',
        header: 'Requested target',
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
        id: 'created',
        header: 'Created',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.createdAt)}</span>,
      },
      {
        id: 'countdown',
        header: 'Time remaining',
        render: (row) => {
          const expiresAt = row.grant?.expiresAt ?? row.expiresAt;
          const active = row.status === 'PENDING' || row.status === 'APPROVED';
          return (
            <span className={styles.tabular}>
              {active ? formatCountdown(expiresAt, nowMs) : 'Closed'}
            </span>
          );
        },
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
    ],
    [busyId, handleCancel, nowMs]
  );

  return (
    <section className={styles.view}>
      <PageHeader
        title="My requests"
        description="Track your pending access requests, expiry countdowns, and one-time approved grants."
        actions={
          <button
            type="button"
            className={styles.buttonSecondary}
            onClick={() => void loadOwnRequests()}
          >
            Refresh
          </button>
        }
      />

      <div className={styles.toolbar}>
        <div className={styles.field}>
          <label htmlFor="requests-status-filter" className="sr-only">
            Filter by request status
          </label>
          <select
            id="requests-status-filter"
            className={`${styles.select} ${styles.inputCompact}`}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
          >
            <option value="ALL">All statuses</option>
            <option value="PENDING">Pending</option>
            <option value="APPROVED">Approved</option>
            <option value="DENIED">Denied</option>
            <option value="EXPIRED">Expired</option>
            <option value="CANCELLED">Cancelled</option>
          </select>
        </div>

        <div className={styles.toolbarMeta}>
          <span>
            {streamState === 'open'
              ? 'Stream connected'
              : streamState === 'polling'
                ? 'Polling updates every 5s'
                : 'Connecting stream'}
          </span>
        </div>
      </div>

      <ErrorNotice error={error} onRetry={() => void loadOwnRequests()} />

      {loading ? (
        <p className={styles.loadingState}>Loading your requests...</p>
      ) : (
        <ResponsiveTable
          caption="Your access requests"
          hideCaption
          columns={columns}
          rows={items}
          getRowKey={(row) => row.id}
          emptyMessage="No access requests match the selected status."
        />
      )}

      <GrantRedeemDialog
        request={redeemTarget}
        onClose={() => setRedeemTarget(null)}
        onRedeemed={() => void loadOwnRequests()}
      />
    </section>
  );
}
