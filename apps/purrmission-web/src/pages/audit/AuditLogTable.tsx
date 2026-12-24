import { formatTimestamp } from '../../api/vault.api.js';
import type { AuditEventDTO } from '../../api/vault.api.js';
import { ResponsiveTable } from '../../components/primitives/ResponsiveTable.js';
import type { ResponsiveTableColumn } from '../../components/primitives/ResponsiveTable.js';
import { formatAuditDecision, formatAuditFamily } from './auditUtils.js';
import shared from '../vaultShared.module.css';
import styles from './audit.module.css';

export interface AuditLogTableProps {
  events: readonly AuditEventDTO[];
  caption: string;
  emptyMessage?: string;
  onSelectEvent: (event: AuditEventDTO) => void;
}

function decisionClassName(decision: string): string {
  switch (decision) {
    case 'ALLOW':
      return shared.statusApproved;
    case 'DENY':
      return shared.statusDenied;
    case 'APPROVAL_REQUIRED':
      return shared.statusAccent;
    default:
      return shared.statusMuted;
  }
}

export function AuditLogTable({
  events,
  caption,
  emptyMessage = 'No audit events recorded for this scope and filter selection.',
  onSelectEvent,
}: AuditLogTableProps) {
  const columns: readonly ResponsiveTableColumn<AuditEventDTO>[] = [
    {
      id: 'event',
      header: 'Event',
      render: (row) => (
        <button type="button" className={styles.rowTrigger} onClick={() => onSelectEvent(row)}>
          <span>{row.operation || row.eventType}</span>
          <span className={shared.mutedMeta}>{formatAuditFamily(row.eventFamily)}</span>
        </button>
      ),
    },
    {
      id: 'decision',
      header: 'Decision',
      render: (row) => (
        <button type="button" className={styles.cellTrigger} onClick={() => onSelectEvent(row)}>
          <span className={decisionClassName(row.decisionCode)}>
            {formatAuditDecision(row.decisionCode)}
          </span>
          <span className={shared.mutedMeta}>{row.reasonCode}</span>
        </button>
      ),
    },
    {
      id: 'outcome',
      header: 'Outcome',
      render: (row) => (
        <button type="button" className={styles.cellTrigger} onClick={() => onSelectEvent(row)}>
          <span>{row.outcomeCode}</span>
          <span className={shared.mutedMeta}>{row.surface}</span>
        </button>
      ),
    },
    {
      id: 'correlationId',
      header: 'Correlation ID',
      mono: true,
      render: (row) => (
        <button
          type="button"
          className={`${styles.cellTrigger} ${styles.correlationCell}`}
          title={row.correlationId ?? 'Not recorded'}
          onClick={() => onSelectEvent(row)}
        >
          {row.correlationId ?? 'None'}
        </button>
      ),
    },
    {
      id: 'createdAt',
      header: 'Timestamp',
      align: 'end',
      render: (row) => (
        <button
          type="button"
          className={`${styles.cellTrigger} ${shared.tabular}`}
          style={{ textAlign: 'end' }}
          onClick={() => onSelectEvent(row)}
        >
          {formatTimestamp(row.createdAt)}
        </button>
      ),
    },
  ];

  return (
    <ResponsiveTable
      caption={caption}
      hideCaption
      columns={columns}
      rows={events}
      getRowKey={(row) => row.id}
      emptyMessage={emptyMessage}
    />
  );
}
