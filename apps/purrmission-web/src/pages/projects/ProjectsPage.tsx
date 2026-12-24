import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link } from 'react-router';
import { listProjects, type ProjectRecordDTO } from '../../api/ops.api.js';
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

export function ProjectsPage() {
  const { api, session } = useAuth();
  const { navigateWithTransition } = useViewTransition();
  const [projects, setProjects] = useState<readonly ProjectRecordDTO[]>([]);
  const [collectionCaps, setCollectionCaps] = useState<ExactCapabilitySummaryDTO | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const loadProjects = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const page = await listProjects(api, signal);
        setProjects(page.items);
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
    [api]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadProjects(controller.signal);
    return () => controller.abort();
  }, [loadProjects]);

  const createSummary = useMemo(
    () =>
      resolveCollectionCreateSummary(
        'project.create',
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

  const columns: readonly ResponsiveTableColumn<ProjectRecordDTO>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Project',
        render: (row) => (
          <div className={styles.cellStack}>
            <Link
              to={`/projects/${row.id}`}
              className={styles.rowLink}
              onClick={(event) => handleLinkClick(event, `/projects/${row.id}`)}
            >
              {row.name}
            </Link>
            <span className={`${styles.cellSubtle} ${styles.mono}`}>{row.id}</span>
          </div>
        ),
      },
      {
        id: 'description',
        header: 'Description',
        render: (row) => (
          <span className={row.description ? undefined : styles.cellSubtle}>
            {row.description ?? 'No description'}
          </span>
        ),
      },
      {
        id: 'updated',
        header: 'Last updated',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.updatedAt)}</span>,
      },
      {
        id: 'open',
        header: 'Details',
        align: 'end',
        render: (row) => (
          <Link
            to={`/projects/${row.id}`}
            className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
            onClick={(event) => handleLinkClick(event, `/projects/${row.id}`)}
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
        title="Projects"
        description="Inspect authorized projects, environments, and secret workspaces."
        actions={
          <CapabilityGate summary={createSummary} capability="project.create">
            <Link
              to="/projects/new"
              className={styles.buttonPrimary}
              onClick={(event) => handleLinkClick(event, '/projects/new')}
            >
              New project
            </Link>
          </CapabilityGate>
        }
      />

      <ErrorNotice error={error} onRetry={() => void loadProjects()} />

      {loading ? (
        <p className={styles.loadingState}>Loading projects...</p>
      ) : (
        <ResponsiveTable
          caption="Accessible projects"
          hideCaption
          columns={columns}
          rows={projects}
          getRowKey={(row) => row.id}
          emptyMessage="No projects are currently accessible for your account."
        />
      )}
    </section>
  );
}
