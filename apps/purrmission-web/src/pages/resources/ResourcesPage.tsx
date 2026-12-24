import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link } from 'react-router';
import { listResources, type ResourceRecordDTO } from '../../api/ops.api.js';
import type { ExactCapabilitySummaryDTO } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ResponsiveTable,
  useViewTransition,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import { formatTimestamp, resolveCollectionCreateSummary } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader } from '../ops.shared.js';

export function ResourcesPage() {
  const { api, session } = useAuth();
  const { navigateWithTransition } = useViewTransition();
  const [resources, setResources] = useState<readonly ResourceRecordDTO[]>([]);
  const [collectionCaps, setCollectionCaps] = useState<ExactCapabilitySummaryDTO | undefined>();
  const [filterText, setFilterText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const loadResources = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const page = await listResources(api, {
          filter: filterText.trim() || undefined,
          signal,
        });
        setResources(page.items);
        setCollectionCaps(page.capabilities);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, filterText]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadResources(controller.signal);
    return () => controller.abort();
  }, [loadResources]);

  const createSummary = useMemo(
    () =>
      resolveCollectionCreateSummary(
        'resource.create',
        collectionCaps,
        session?.capabilities,
        Boolean(session)
      ),
    [collectionCaps, session]
  );

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, to: string) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      void navigateWithTransition(to);
    },
    [navigateWithTransition]
  );

  const columns: readonly ResponsiveTableColumn<ResourceRecordDTO>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Resource',
        render: (row) => (
          <div className={styles.cellStack}>
            <Link
              to={`/resources/${row.id}`}
              className={styles.rowLink}
              onClick={(event) => handleLinkClick(event, `/resources/${row.id}`)}
            >
              {row.name}
            </Link>
            <span className={`${styles.cellSubtle} ${styles.mono}`}>{row.id}</span>
          </div>
        ),
      },
      {
        id: 'mode',
        header: 'Approval mode',
        mono: true,
        render: (row) => row.mode,
      },
      {
        id: 'linkage',
        header: 'Origin',
        render: (row) =>
          row.projectId && row.environmentId ? (
            <Link
              to={`/projects/${row.projectId}/environments/${row.environmentId}`}
              className={styles.rowLink}
              onClick={(event) =>
                handleLinkClick(
                  event,
                  `/projects/${row.projectId}/environments/${row.environmentId}`
                )
              }
            >
              Linked environment
            </Link>
          ) : (
            <span className={styles.cellSubtle}>Standalone</span>
          ),
      },
      {
        id: 'created',
        header: 'Created',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.createdAt)}</span>,
      },
      {
        id: 'open',
        header: 'Details',
        align: 'end',
        render: (row) => (
          <Link
            to={`/resources/${row.id}`}
            className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
            onClick={(event) => handleLinkClick(event, `/resources/${row.id}`)}
          >
            Open
          </Link>
        ),
      },
    ],
    [handleLinkClick]
  );

  return (
    <section className={styles.view}>
      <PageHeader
        title="Resources"
        description="Browse standalone and environment-linked protected resources."
        actions={
          <CapabilityGate summary={createSummary} capability="resource.create">
            <Link
              to="/resources/new"
              className={styles.buttonPrimary}
              onClick={(event) => handleLinkClick(event, '/resources/new')}
            >
              New resource
            </Link>
          </CapabilityGate>
        }
      />

      <div className={styles.toolbar}>
        <div className={styles.field}>
          <label htmlFor="resources-filter" className="sr-only">
            Filter resources
          </label>
          <input
            id="resources-filter"
            type="search"
            className={`${styles.input} ${styles.inputCompact}`}
            placeholder="Filter resources..."
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
        </div>
        <span className={styles.toolbarMeta}>{resources.length} resources</span>
      </div>

      <ErrorNotice error={error} onRetry={() => void loadResources()} />

      {loading ? (
        <p className={styles.loadingState}>Loading resources...</p>
      ) : (
        <ResponsiveTable
          caption="Accessible resources"
          hideCaption
          columns={columns}
          rows={resources}
          getRowKey={(row) => row.id}
          emptyMessage="No protected resources are currently accessible for your account."
        />
      )}
    </section>
  );
}
