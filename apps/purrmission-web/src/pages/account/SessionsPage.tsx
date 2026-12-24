import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { isApiError } from '../../api/client.js';
import type { ExactCapabilitySummaryDTO } from '../../api/types.js';
import {
  buildSelfSubjectFallbackSummary,
  formatTimestamp,
  isTimestampExpired,
  listOwnSessions,
  revokeOwnSession,
} from '../../api/vault.api.js';
import type { WebSessionInventoryItemDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { isRecentAuthFresh } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog } from '../../components/primitives/ModalDialog.js';
import { ResponsiveTable } from '../../components/primitives/ResponsiveTable.js';
import type { ResponsiveTableColumn } from '../../components/primitives/ResponsiveTable.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import shared from '../vaultShared.module.css';
import styles from './account.module.css';

type SessionFilter = 'active' | 'all' | 'revoked';

function isSessionActive(item: WebSessionInventoryItemDTO, nowMs: number): boolean {
  if (item.revokedAt) return false;
  if (isTimestampExpired(item.idleExpiresAt, nowMs)) return false;
  if (isTimestampExpired(item.absoluteExpiresAt, nowMs)) return false;
  return true;
}

export function SessionsPage() {
  const { api, session, refreshSession, startRecentAuth } = useAuth();
  const { notify } = useToast();
  const filterGroupName = useId();

  const [sessions, setSessions] = useState<readonly WebSessionInventoryItemDTO[]>([]);
  const [responseCapabilities, setResponseCapabilities] =
    useState<ExactCapabilitySummaryDTO | null>(null);
  const [filter, setFilter] = useState<SessionFilter>('active');
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<WebSessionInventoryItemDTO | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadSessions = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        const result = await listOwnSessions(api, signal);
        setSessions(result.items);
        setResponseCapabilities(result.capabilities ?? null);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setSessions([]);
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load your browser sessions.'
        );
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
    void loadSessions(controller.signal);
    return () => controller.abort();
  }, [loadSessions]);

  useEffect(() => {
    return api.registerCacheInvalidator(() => {
      setSessions([]);
      setResponseCapabilities(null);
      setRevokeTarget(null);
    });
  }, [api]);

  const subjectId = session?.discordUserId ?? '';
  const subjectTarget = useMemo(
    () => (subjectId ? ({ type: 'SUBJECT', id: subjectId } as const) : undefined),
    [subjectId]
  );

  const effectiveCapabilities: ExactCapabilitySummaryDTO | null = useMemo(() => {
    if (responseCapabilities) return responseCapabilities;
    if (session?.capabilities) return session.capabilities;
    if (!subjectId) return null;
    return buildSelfSubjectFallbackSummary(subjectId, ['session.view-own', 'session.revoke-own']);
  }, [responseCapabilities, session?.capabilities, subjectId]);

  const nowMs = Date.now();
  const filteredSessions = useMemo(() => {
    if (filter === 'all') return sessions;
    if (filter === 'active') {
      return sessions.filter((item) => isSessionActive(item, nowMs));
    }
    return sessions.filter((item) => !isSessionActive(item, nowMs));
  }, [sessions, filter, nowMs]);

  const recentAuthFresh = isRecentAuthFresh(session?.recentAuthAt ?? null);

  const handleRevokeConfirm = async () => {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevoking(true);
    try {
      await revokeOwnSession(api, target.id);
      setRevokeTarget(null);
      if (target.current) {
        api.purgeSensitiveState();
        notify({
          message: 'Revoked your current web session. Sign in again to continue.',
          tone: 'neutral',
          durationMs: 4500,
        });
        await refreshSession();
        return;
      }
      notify({
        message: 'Revoked web session and any child web bearer tokens.',
        tone: 'approved',
        durationMs: 4500,
      });
      void loadSessions();
    } catch (error: unknown) {
      setRevokeTarget(null);
      notify({
        message: isApiError(error) ? error.message : 'Unable to revoke web session.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setRevoking(false);
    }
  };

  const columns: readonly ResponsiveTableColumn<WebSessionInventoryItemDTO>[] = [
    {
      id: 'session',
      header: 'Session',
      render: (row) => (
        <div className={styles.sessionLabel}>
          <span>{row.deviceLabel ?? 'Web browser session'}</span>
          {row.current ? <span className={styles.currentSessionNote}>Current session</span> : null}
          <span className={`${shared.mutedMeta} ${shared.mono}`}>{row.id}</span>
        </div>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      render: (row) => {
        if (row.revokedAt) {
          return (
            <div>
              <span className={shared.statusDenied}>Revoked</span>
              <span className={shared.mutedMeta}>
                {row.revokedReason
                  ? `${row.revokedReason} (${formatTimestamp(row.revokedAt)})`
                  : formatTimestamp(row.revokedAt)}
              </span>
            </div>
          );
        }
        if (!isSessionActive(row, nowMs)) {
          return <span className={shared.statusMuted}>Expired</span>;
        }
        return <span className={shared.statusApproved}>Active</span>;
      },
    },
    {
      id: 'lastSeenAt',
      header: 'Last seen',
      render: (row) => <span className={shared.tabular}>{formatTimestamp(row.lastSeenAt)}</span>,
    },
    {
      id: 'idleExpiresAt',
      header: 'Idle expiry',
      render: (row) => <span className={shared.tabular}>{formatTimestamp(row.idleExpiresAt)}</span>,
    },
    {
      id: 'absoluteExpiresAt',
      header: 'Absolute expiry',
      render: (row) => (
        <span className={shared.tabular}>{formatTimestamp(row.absoluteExpiresAt)}</span>
      ),
    },
    {
      id: 'recentAuthAt',
      header: 'Recent sign-in',
      render: (row) => <span className={shared.tabular}>{formatTimestamp(row.recentAuthAt)}</span>,
    },
    {
      id: 'actions',
      header: 'Action',
      align: 'end',
      render: (row) => {
        if (!isSessionActive(row, nowMs)) {
          return <span className={shared.statusMuted}>Inactive</span>;
        }
        return (
          <CapabilityGate
            summary={row.capabilities ?? effectiveCapabilities}
            capability="session.revoke-own"
            expectedTarget={row.capabilities ? undefined : subjectTarget}
          >
            <div className={shared.tableActions}>
              <button
                type="button"
                className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
                disabled={revoking}
                onClick={() => setRevokeTarget(row)}
              >
                Revoke
              </button>
            </div>
          </CapabilityGate>
        );
      },
    },
  ];

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            Web sessions
          </h1>
          <p className={shared.summary}>
            Review active and revoked browser sessions bound to your Discord account. Revoking a
            session also revokes its child short-lived web bearer tokens.
          </p>
        </div>
      </div>

      <div className={styles.recentAuthPanel}>
        <div className={styles.recentAuthCopy}>
          <h2 className={styles.recentAuthTitle}>Recent sign-in confirmation</h2>
          <p className={styles.recentAuthMeta}>
            Last confirmed: {formatTimestamp(session?.recentAuthAt)} (
            {recentAuthFresh ? 'valid for sensitive actions' : 'confirmation older than 5 minutes'})
          </p>
        </div>

        <button
          type="button"
          className={recentAuthFresh ? shared.buttonSecondary : shared.buttonPrimary}
          onClick={() => startRecentAuth('/account/sessions')}
        >
          Confirm recent sign-in
        </button>
      </div>

      <div className={styles.filterRow}>
        <div className={shared.segmented} role="radiogroup" aria-label="Filter web sessions">
          <label className={shared.segmentedOption}>
            <input
              type="radio"
              name={filterGroupName}
              value="active"
              checked={filter === 'active'}
              onChange={() => setFilter('active')}
              className={shared.segmentedInput}
            />
            <span className={shared.segmentedLabel}>Active</span>
          </label>
          <label className={shared.segmentedOption}>
            <input
              type="radio"
              name={filterGroupName}
              value="all"
              checked={filter === 'all'}
              onChange={() => setFilter('all')}
              className={shared.segmentedInput}
            />
            <span className={shared.segmentedLabel}>All</span>
          </label>
          <label className={shared.segmentedOption}>
            <input
              type="radio"
              name={filterGroupName}
              value="revoked"
              checked={filter === 'revoked'}
              onChange={() => setFilter('revoked')}
              className={shared.segmentedInput}
            />
            <span className={shared.segmentedLabel}>Revoked</span>
          </label>
        </div>

        <span className={styles.countNote}>
          Showing {filteredSessions.length} of {sessions.length} sessions
        </span>
      </div>

      {errorMessage ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadSessions()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className={shared.loadingState}>Loading web sessions...</p>
      ) : (
        <ResponsiveTable
          caption="Web sessions for your account"
          hideCaption
          columns={columns}
          rows={filteredSessions}
          getRowKey={(row) => row.id}
          emptyMessage={
            filter === 'active'
              ? 'No active web sessions found.'
              : filter === 'revoked'
                ? 'No revoked or expired web sessions found.'
                : 'No web sessions recorded.'
          }
        />
      )}

      <ConfirmDialog
        open={revokeTarget !== null}
        title={revokeTarget?.current ? 'Revoke current web session' : 'Revoke web session'}
        description={
          revokeTarget?.current
            ? 'Revoking your current session will sign you out of this browser immediately and invalidate all child web bearer tokens.'
            : 'Revoke this browser session and any child web bearer tokens immediately? The device will have to sign in with Discord again.'
        }
        confirmLabel={revoking ? 'Revoking...' : 'Revoke session'}
        destructive
        onConfirm={() => void handleRevokeConfirm()}
        onCancel={() => setRevokeTarget(null)}
      />
    </section>
  );
}
