import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import type { ExactCapabilitySummaryDTO, PolicyTarget } from '../../api/types.js';
import { canExportAuditScope, queryResourceAuditLogs } from '../../api/vault.api.js';
import type { AuditEventDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import { AuditCorrelationDialog } from './AuditCorrelationDialog.js';
import { AuditExportDialog } from './AuditExportDialog.js';
import { AuditLogTable } from './AuditLogTable.js';
import { AUDIT_DECISION_OPTIONS, AUDIT_FAMILY_OPTIONS } from './auditUtils.js';
import shared from '../vaultShared.module.css';
import styles from './audit.module.css';

export function ResourceAuditPage() {
  const { resourceId = '' } = useParams();
  const { api } = useAuth();
  const { navigateWithTransition } = useViewTransition();

  const [eventFamily, setEventFamily] = useState('');
  const [decisionCode, setDecisionCode] = useState('');
  const [correlationInput, setCorrelationInput] = useState('');
  const [correlationId, setCorrelationId] = useState('');

  const [events, setEvents] = useState<readonly AuditEventDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [projection, setProjection] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<ExactCapabilitySummaryDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [selectedEvent, setSelectedEvent] = useState<AuditEventDTO | null>(null);
  const [exportOpen, setExportOpen] = useState(false);

  const expectedTarget: PolicyTarget = { type: 'RESOURCE', id: resourceId };

  const loadResourceAudit = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      if (!resourceId) {
        setErrorMessage('Missing resource identifier.');
        setLoading(false);
        return;
      }

      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setErrorMessage(null);

      try {
        const page = await queryResourceAuditLogs(
          api,
          resourceId,
          {
            eventFamily: eventFamily || undefined,
            decisionCode: decisionCode || undefined,
            correlationId: correlationId || undefined,
            limit: 50,
            cursor,
          },
          signal
        );
        setEvents((prev) => (cursor ? [...prev, ...page.items] : page.items));
        setNextCursor(page.nextCursor);
        setProjection(page.projection ?? null);
        setCapabilities(page.capabilities ?? null);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        if (!cursor) {
          setEvents([]);
          setNextCursor(null);
          setCapabilities(null);
        }
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load audit events for this resource.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api, resourceId, eventFamily, decisionCode, correlationId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadResourceAudit(undefined, controller.signal);
    return () => controller.abort();
  }, [loadResourceAudit]);

  useEffect(() => {
    return api.registerCacheInvalidator(() => {
      setEvents([]);
      setNextCursor(null);
      setCapabilities(null);
      setSelectedEvent(null);
    });
  }, [api]);

  const handleFilterSubmit = (event: FormEvent) => {
    event.preventDefault();
    setCorrelationId(correlationInput.trim());
  };

  const handleFilterByCorrelationId = (nextId: string) => {
    setCorrelationInput(nextId);
    setCorrelationId(nextId);
  };

  const handleBackClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition(`/resources/${encodeURIComponent(resourceId)}`);
  };

  const hasActiveFilters = Boolean(eventFamily || decisionCode || correlationId);
  const exportAllowed = canExportAuditScope(capabilities, expectedTarget);

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <Link
            to={`/resources/${encodeURIComponent(resourceId)}`}
            className={shared.backLink}
            onClick={handleBackClick}
          >
            Back to resource
          </Link>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            Resource audit log
          </h1>
          <p className={shared.summary}>
            Review authorization, reveal, and approval events scoped to resource{' '}
            <span className={shared.mono}>{resourceId}</span>.
          </p>
        </div>

        <div className={shared.headerActions}>
          <CapabilityGate
            summary={capabilities}
            capability="audit.export"
            expectedTarget={expectedTarget}
          >
            <button
              type="button"
              className={shared.buttonPrimary}
              onClick={() => setExportOpen(true)}
            >
              Export resource audit
            </button>
          </CapabilityGate>
        </div>
      </div>

      <div className={styles.controlsBar}>
        <form className={styles.filterGrid} onSubmit={handleFilterSubmit}>
          <div className={shared.field}>
            <label htmlFor="resource-audit-family" className={shared.label}>
              Event family
            </label>
            <select
              id="resource-audit-family"
              className={shared.select}
              value={eventFamily}
              onChange={(event) => setEventFamily(event.target.value)}
            >
              <option value="">All event families</option>
              {AUDIT_FAMILY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className={shared.field}>
            <label htmlFor="resource-audit-decision" className={shared.label}>
              Decision
            </label>
            <select
              id="resource-audit-decision"
              className={shared.select}
              value={decisionCode}
              onChange={(event) => setDecisionCode(event.target.value)}
            >
              <option value="">All decisions</option>
              {AUDIT_DECISION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className={shared.field}>
            <label htmlFor="resource-audit-correlation" className={shared.label}>
              Correlation ID
            </label>
            <input
              id="resource-audit-correlation"
              type="text"
              autoComplete="off"
              spellCheck={false}
              className={`${shared.input} ${shared.mono}`}
              placeholder="Filter by request correlation ID"
              value={correlationInput}
              onChange={(event) => setCorrelationInput(event.target.value)}
            />
          </div>

          <div className={styles.filterActions}>
            <button type="submit" className={shared.buttonSecondary}>
              Apply
            </button>
            {hasActiveFilters ? (
              <button
                type="button"
                className={shared.buttonGhost}
                onClick={() => {
                  setEventFamily('');
                  setDecisionCode('');
                  setCorrelationInput('');
                  setCorrelationId('');
                }}
              >
                Reset
              </button>
            ) : null}
          </div>
        </form>
      </div>

      {projection ? (
        <p className={styles.projectionNote}>Active audit projection: {projection}</p>
      ) : null}

      {errorMessage ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadResourceAudit()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className={shared.loadingState}>Loading resource audit events...</p>
      ) : (
        <>
          <AuditLogTable
            caption={`Audit events for resource ${resourceId}`}
            events={events}
            onSelectEvent={setSelectedEvent}
          />

          {nextCursor ? (
            <div className={shared.paginationRow}>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={loadingMore}
                onClick={() => void loadResourceAudit(nextCursor)}
              >
                {loadingMore ? 'Loading older events...' : 'Load older events'}
              </button>
            </div>
          ) : null}
        </>
      )}

      <AuditCorrelationDialog
        event={selectedEvent}
        onClose={() => setSelectedEvent(null)}
        onFilterByCorrelationId={handleFilterByCorrelationId}
      />

      {exportAllowed ? (
        <AuditExportDialog
          open={exportOpen}
          scopeType="RESOURCE"
          scopeId={resourceId}
          eventFamily={eventFamily}
          decisionCode={decisionCode}
          correlationId={correlationId}
          onClose={() => setExportOpen(false)}
        />
      ) : null}
    </section>
  );
}
