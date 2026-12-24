import { formatTimestamp } from '../../api/vault.api.js';
import type { AuditEventDTO } from '../../api/vault.api.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import {
  extractRedactedPayloadEntries,
  formatAuditDecision,
  formatAuditFamily,
} from './auditUtils.js';
import shared from '../vaultShared.module.css';
import styles from './audit.module.css';

export interface AuditCorrelationDialogProps {
  event: AuditEventDTO | null;
  onClose: () => void;
  onFilterByCorrelationId?: (correlationId: string) => void;
}

export function AuditCorrelationDialog({
  event,
  onClose,
  onFilterByCorrelationId,
}: AuditCorrelationDialogProps) {
  const payloadEntries = extractRedactedPayloadEntries(event?.payload);
  const correlationId = event?.correlationId ?? null;

  return (
    <ModalDialog
      open={event !== null}
      title={event ? event.operation || event.eventType : 'Audit event detail'}
      closedBy="any"
      onClose={onClose}
      footer={
        <>
          {correlationId && onFilterByCorrelationId ? (
            <button
              type="button"
              className={shared.buttonPrimary}
              onClick={() => {
                onFilterByCorrelationId(correlationId);
                onClose();
              }}
            >
              Filter by correlation ID
            </button>
          ) : null}
          <button type="button" className={shared.buttonSecondary} onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      {event ? (
        <div className={shared.form}>
          <p className={shared.hint}>
            Redacted audit envelope. Secret values, TOTP codes, recovery keys, and bearer tokens are
            never recorded in audit events.
          </p>

          <dl className={shared.definitionGrid}>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Event ID</dt>
              <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.id}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Correlation ID</dt>
              <dd className={`${shared.definitionValue} ${shared.mono}`}>
                {event.correlationId ?? 'None'}
              </dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Timestamp</dt>
              <dd className={shared.definitionValue}>{formatTimestamp(event.createdAt)}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Event family</dt>
              <dd className={shared.definitionValue}>{formatAuditFamily(event.eventFamily)}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Event type</dt>
              <dd className={shared.definitionValue}>{event.eventType}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Surface</dt>
              <dd className={shared.definitionValue}>{event.surface}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Decision</dt>
              <dd className={shared.definitionValue}>{formatAuditDecision(event.decisionCode)}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Reason code</dt>
              <dd className={shared.definitionValue}>{event.reasonCode}</dd>
            </div>
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Outcome</dt>
              <dd className={shared.definitionValue}>{event.outcomeCode}</dd>
            </div>
            {event.capability ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Capability</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.capability}</dd>
              </div>
            ) : null}
            <div className={shared.definitionItem}>
              <dt className={shared.definitionTerm}>Target</dt>
              <dd className={shared.definitionValue}>
                {event.targetType}
                {event.targetId ? ` (${event.targetId})` : ''}
              </dd>
            </div>
            {event.actorId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Actor Discord ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.actorId}</dd>
              </div>
            ) : null}
            {event.resolverId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Resolver Discord ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.resolverId}</dd>
              </div>
            ) : null}
            {event.projectId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Project ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.projectId}</dd>
              </div>
            ) : null}
            {event.resourceId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Resource ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.resourceId}</dd>
              </div>
            ) : null}
            {event.requestId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Request ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.requestId}</dd>
              </div>
            ) : null}
            {event.grantId ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Grant ID</dt>
                <dd className={`${shared.definitionValue} ${shared.mono}`}>{event.grantId}</dd>
              </div>
            ) : null}
            {typeof event.durationMs === 'number' ? (
              <div className={shared.definitionItem}>
                <dt className={shared.definitionTerm}>Duration</dt>
                <dd className={shared.definitionValue}>{event.durationMs} ms</dd>
              </div>
            ) : null}
          </dl>

          {payloadEntries.length > 0 ? (
            <div className={styles.payloadSection}>
              <h3 className={shared.label}>Redacted payload fields</h3>
              <dl className={styles.payloadList}>
                {payloadEntries.map(([key, value]) => (
                  <div key={key} className={shared.definitionItem}>
                    <dt className={shared.definitionTerm}>{key}</dt>
                    <dd className={shared.definitionValue}>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
        </div>
      ) : null}
    </ModalDialog>
  );
}
