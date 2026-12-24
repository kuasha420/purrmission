import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { isApiError } from '../../api/client.js';
import type {
  ExactCapabilitySummaryDTO,
  ProjectMetadataDTO,
  ResourceMetadataDTO,
} from '../../api/types.js';
import {
  canExportAuditScope,
  listAccessibleProjectsForAudit,
  listAccessibleResourcesForAudit,
  queryAuditLogs,
  resolveAuditScopeTarget,
} from '../../api/vault.api.js';
import type { AuditEventDTO, AuditScopeKind } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { AuditCorrelationDialog } from './AuditCorrelationDialog.js';
import { AuditExportDialog } from './AuditExportDialog.js';
import { AuditLogTable } from './AuditLogTable.js';
import { AUDIT_DECISION_OPTIONS, AUDIT_FAMILY_OPTIONS } from './auditUtils.js';
import shared from '../vaultShared.module.css';
import styles from './audit.module.css';

function parseScopeParam(raw: string | null): AuditScopeKind {
  if (raw === 'project' || raw === 'resource' || raw === 'own') {
    return raw;
  }
  return 'own';
}

export function AuditExplorerPage() {
  const { api, session } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const scopeRadioName = useId();

  const [scope, setScope] = useState<AuditScopeKind>(() =>
    parseScopeParam(searchParams.get('scope'))
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => searchParams.get('projectId') ?? ''
  );
  const [selectedResourceId, setSelectedResourceId] = useState<string>(
    () => searchParams.get('resourceId') ?? ''
  );
  const [eventFamily, setEventFamily] = useState<string>(
    () => searchParams.get('eventFamily') ?? ''
  );
  const [decisionCode, setDecisionCode] = useState<string>(
    () => searchParams.get('decisionCode') ?? ''
  );
  const [correlationInput, setCorrelationInput] = useState<string>(
    () => searchParams.get('correlationId') ?? ''
  );
  const [correlationId, setCorrelationId] = useState<string>(
    () => searchParams.get('correlationId') ?? ''
  );

  const [projects, setProjects] = useState<readonly ProjectMetadataDTO[]>([]);
  const [resources, setResources] = useState<readonly ResourceMetadataDTO[]>([]);

  const [events, setEvents] = useState<readonly AuditEventDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [projection, setProjection] = useState<string | null>(null);
  const [auditCapabilities, setAuditCapabilities] = useState<ExactCapabilitySummaryDTO | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [selectedEvent, setSelectedEvent] = useState<AuditEventDTO | null>(null);
  const [exportOpen, setExportOpen] = useState(false);

  // Load authorized projects/resources lazily when switching to project/resource scope.
  useEffect(() => {
    const controller = new AbortController();
    if (scope === 'project' && projects.length === 0) {
      void listAccessibleProjectsForAudit(api, controller.signal)
        .then((items) => {
          setProjects(items);
          setSelectedProjectId((current) => current || items[0]?.id || '');
        })
        .catch(() => {
          // Ignore secondary selector failure; user can still enter an authorized ID.
        });
    } else if (scope === 'resource' && resources.length === 0) {
      void listAccessibleResourcesForAudit(api, controller.signal)
        .then((items) => {
          setResources(items);
          setSelectedResourceId((current) => current || items[0]?.id || '');
        })
        .catch(() => {
          // Ignore secondary selector failure.
        });
    }
    return () => controller.abort();
  }, [api, scope, projects.length, resources.length]);

  // Sync non-sensitive filter state into URL search parameters.
  useEffect(() => {
    const next = new URLSearchParams();
    if (scope !== 'own') next.set('scope', scope);
    if (scope === 'project' && selectedProjectId) next.set('projectId', selectedProjectId);
    if (scope === 'resource' && selectedResourceId) next.set('resourceId', selectedResourceId);
    if (eventFamily) next.set('eventFamily', eventFamily);
    if (decisionCode) next.set('decisionCode', decisionCode);
    if (correlationId) next.set('correlationId', correlationId);
    setSearchParams(next, { replace: true });
  }, [
    scope,
    selectedProjectId,
    selectedResourceId,
    eventFamily,
    decisionCode,
    correlationId,
    setSearchParams,
  ]);

  const activeScopeId =
    scope === 'project'
      ? selectedProjectId.trim()
      : scope === 'resource'
        ? selectedResourceId.trim()
        : (session?.discordUserId ?? '');

  const activeTarget = useMemo(
    () => resolveAuditScopeTarget(scope, activeScopeId, session?.discordUserId),
    [scope, activeScopeId, session?.discordUserId]
  );

  // Resolve exact-object capability summary for the active scope (preferring the audit endpoint's
  // own summary, then matching exact project/resource/session capability summaries).
  const activeCapabilitySummary: ExactCapabilitySummaryDTO | null = useMemo(() => {
    if (auditCapabilities) return auditCapabilities;
    if (scope === 'project') {
      return projects.find((item) => item.id === selectedProjectId)?.capabilities ?? null;
    }
    if (scope === 'resource') {
      return resources.find((item) => item.id === selectedResourceId)?.capabilities ?? null;
    }
    return session?.capabilities ?? null;
  }, [
    auditCapabilities,
    scope,
    projects,
    selectedProjectId,
    resources,
    selectedResourceId,
    session?.capabilities,
  ]);

  const loadAudit = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      if (
        (scope === 'project' && !selectedProjectId.trim()) ||
        (scope === 'resource' && !selectedResourceId.trim())
      ) {
        setEvents([]);
        setNextCursor(null);
        setProjection(null);
        setAuditCapabilities(null);
        setLoading(false);
        setErrorMessage(null);
        return;
      }

      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setErrorMessage(null);

      try {
        const page = await queryAuditLogs(
          api,
          {
            scope,
            projectId: scope === 'project' ? selectedProjectId.trim() : undefined,
            resourceId: scope === 'resource' ? selectedResourceId.trim() : undefined,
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
        setAuditCapabilities(page.capabilities ?? null);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        if (!cursor) {
          setEvents([]);
          setNextCursor(null);
          setAuditCapabilities(null);
        }
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load audit events for this scope.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api, scope, selectedProjectId, selectedResourceId, eventFamily, decisionCode, correlationId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAudit(undefined, controller.signal);
    return () => controller.abort();
  }, [loadAudit]);

  useEffect(() => {
    return api.registerCacheInvalidator(() => {
      setEvents([]);
      setNextCursor(null);
      setAuditCapabilities(null);
      setSelectedEvent(null);
    });
  }, [api]);

  const handleCorrelationSubmit = (event: FormEvent) => {
    event.preventDefault();
    setCorrelationId(correlationInput.trim());
  };

  const handleFilterByCorrelationId = (nextId: string) => {
    setCorrelationInput(nextId);
    setCorrelationId(nextId);
  };

  const hasActiveFilters = Boolean(eventFamily || decisionCode || correlationId);
  const exportScopeType =
    scope === 'project' ? 'PROJECT' : scope === 'resource' ? 'RESOURCE' : 'SUBJECT';
  const exportAllowed = canExportAuditScope(activeCapabilitySummary, activeTarget);

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            Audit log
          </h1>
          <p className={shared.summary}>
            Inspect redacted security events across your authorized scopes. Click any event row to
            view structured metadata and pivot by correlation ID.
          </p>
        </div>

        <div className={shared.headerActions}>
          {activeTarget ? (
            <CapabilityGate
              summary={activeCapabilitySummary}
              capability="audit.export"
              expectedTarget={activeTarget}
            >
              <button
                type="button"
                className={shared.buttonPrimary}
                disabled={!activeScopeId}
                onClick={() => setExportOpen(true)}
              >
                Export audit log
              </button>
            </CapabilityGate>
          ) : null}
        </div>
      </div>

      <div className={styles.controlsBar}>
        <div className={styles.scopeRow}>
          <div className={shared.field}>
            <span className={shared.label}>Audit scope</span>
            <div className={shared.segmented} role="radiogroup" aria-label="Audit scope">
              <label className={shared.segmentedOption}>
                <input
                  type="radio"
                  name={scopeRadioName}
                  value="own"
                  checked={scope === 'own'}
                  onChange={() => setScope('own')}
                  className={shared.segmentedInput}
                />
                <span className={shared.segmentedLabel}>Own activity</span>
              </label>
              <label className={shared.segmentedOption}>
                <input
                  type="radio"
                  name={scopeRadioName}
                  value="project"
                  checked={scope === 'project'}
                  onChange={() => setScope('project')}
                  className={shared.segmentedInput}
                />
                <span className={shared.segmentedLabel}>Project</span>
              </label>
              <label className={shared.segmentedOption}>
                <input
                  type="radio"
                  name={scopeRadioName}
                  value="resource"
                  checked={scope === 'resource'}
                  onChange={() => setScope('resource')}
                  className={shared.segmentedInput}
                />
                <span className={shared.segmentedLabel}>Resource</span>
              </label>
            </div>
          </div>

          {scope === 'project' ? (
            <div className={styles.scopeTargetField}>
              <label htmlFor="audit-project-select" className={shared.label}>
                Project
              </label>
              {projects.length > 0 ? (
                <select
                  id="audit-project-select"
                  className={shared.select}
                  value={selectedProjectId}
                  onChange={(event) => setSelectedProjectId(event.target.value)}
                >
                  <option value="">Select a project</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="audit-project-select"
                  type="text"
                  className={`${shared.input} ${shared.mono}`}
                  placeholder="Enter authorized project UUID"
                  value={selectedProjectId}
                  onChange={(event) => setSelectedProjectId(event.target.value)}
                />
              )}
            </div>
          ) : null}

          {scope === 'resource' ? (
            <div className={styles.scopeTargetField}>
              <label htmlFor="audit-resource-select" className={shared.label}>
                Resource
              </label>
              {resources.length > 0 ? (
                <select
                  id="audit-resource-select"
                  className={shared.select}
                  value={selectedResourceId}
                  onChange={(event) => setSelectedResourceId(event.target.value)}
                >
                  <option value="">Select a resource</option>
                  {resources.map((resource) => (
                    <option key={resource.id} value={resource.id}>
                      {resource.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="audit-resource-select"
                  type="text"
                  className={`${shared.input} ${shared.mono}`}
                  placeholder="Enter authorized resource UUID"
                  value={selectedResourceId}
                  onChange={(event) => setSelectedResourceId(event.target.value)}
                />
              )}
            </div>
          ) : null}
        </div>

        <form className={styles.filterGrid} onSubmit={handleCorrelationSubmit}>
          <div className={shared.field}>
            <label htmlFor="audit-family-filter" className={shared.label}>
              Event family
            </label>
            <select
              id="audit-family-filter"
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
            <label htmlFor="audit-decision-filter" className={shared.label}>
              Decision
            </label>
            <select
              id="audit-decision-filter"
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
            <label htmlFor="audit-correlation-filter" className={shared.label}>
              Correlation ID
            </label>
            <input
              id="audit-correlation-filter"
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
            onClick={() => void loadAudit()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className={shared.loadingState}>Loading audit events...</p>
      ) : (
        <>
          <AuditLogTable
            caption="Authorized audit events"
            events={events}
            emptyMessage={
              scope === 'project' && !selectedProjectId
                ? 'Select a project to inspect its audit history.'
                : scope === 'resource' && !selectedResourceId
                  ? 'Select a resource to inspect its audit history.'
                  : 'No audit events match the selected scope and filters.'
            }
            onSelectEvent={setSelectedEvent}
          />

          {nextCursor ? (
            <div className={shared.paginationRow}>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={loadingMore}
                onClick={() => void loadAudit(nextCursor)}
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

      {exportAllowed && activeScopeId ? (
        <AuditExportDialog
          open={exportOpen}
          scopeType={exportScopeType}
          scopeId={activeScopeId}
          eventFamily={eventFamily}
          decisionCode={decisionCode}
          correlationId={correlationId}
          onClose={() => setExportOpen(false)}
        />
      ) : null}
    </section>
  );
}
