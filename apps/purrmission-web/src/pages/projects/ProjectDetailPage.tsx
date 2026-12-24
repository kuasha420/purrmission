import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import {
  createEnvironment,
  getProject,
  listEnvironments,
  type EnvironmentRecordDTO,
  type ProjectRecordDTO,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ModalDialog,
  ResponsiveTable,
  useToast,
  useViewTransition,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import { formatTimestamp, slugifyEnvironmentName } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader, SectionSubNav } from '../ops.shared.js';

export function ProjectDetailPage() {
  const { projectId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [project, setProject] = useState<ProjectRecordDTO | null>(null);
  const [environments, setEnvironments] = useState<readonly EnvironmentRecordDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [envName, setEnvName] = useState('');
  const [envSlug, setEnvSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId) return;
      setError(null);
      try {
        const [proj, envPage] = await Promise.all([
          getProject(api, projectId, signal),
          listEnvironments(api, projectId, signal),
        ]);
        setProject(proj);
        setEnvironments(envPage.items);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, projectId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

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

  const resetCreateDialog = () => {
    setCreateOpen(false);
    setEnvName('');
    setEnvSlug('');
    setSlugTouched(false);
    setCreateError(null);
  };

  const handleCreateEnvironment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !envName.trim() || !envSlug.trim()) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createEnvironment(api, projectId, {
        name: envName,
        slug: envSlug,
      });
      notify({
        message: `Created environment ${created.name} with its linked resource.`,
        tone: 'approved',
        durationMs: 5000,
      });
      resetCreateDialog();
      await loadData();
    } catch (err: unknown) {
      setCreateError(err);
    } finally {
      setCreating(false);
    }
  };

  const projectTarget = useMemo(() => ({ type: 'PROJECT' as const, id: projectId }), [projectId]);

  const subNavItems = useMemo(() => {
    const items = [{ label: 'Overview', to: `/projects/${projectId}`, active: true }];
    if (hasExactCapability(project?.capabilities, 'project.members.view', projectTarget)) {
      items.push({ label: 'Members', to: `/projects/${projectId}/members`, active: false });
    }
    if (hasExactCapability(project?.capabilities, 'project.update', projectTarget)) {
      items.push({ label: 'Settings', to: `/projects/${projectId}/settings`, active: false });
    }
    return items;
  }, [project?.capabilities, projectId, projectTarget]);

  const envColumns: readonly ResponsiveTableColumn<EnvironmentRecordDTO>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Environment',
        render: (row) => (
          <Link
            to={`/projects/${projectId}/environments/${row.id}`}
            className={styles.rowLink}
            onClick={(event) =>
              handleLinkClick(event, `/projects/${projectId}/environments/${row.id}`)
            }
          >
            {row.name}
          </Link>
        ),
      },
      {
        id: 'slug',
        header: 'Slug',
        mono: true,
        render: (row) => row.slug,
      },
      {
        id: 'resource',
        header: 'Linked resource',
        mono: true,
        render: (row) =>
          row.resourceId ? (
            <Link
              to={`/resources/${row.resourceId}`}
              className={styles.rowLink}
              onClick={(event) => handleLinkClick(event, `/resources/${row.resourceId}`)}
            >
              {row.resourceId}
            </Link>
          ) : (
            <span className={styles.cellSubtle}>None</span>
          ),
      },
      {
        id: 'updated',
        header: 'Updated',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.updatedAt)}</span>,
      },
      {
        id: 'actions',
        header: 'Actions',
        align: 'end',
        render: (row) => (
          <div className={styles.buttonRow}>
            <Link
              to={`/projects/${projectId}/environments/${row.id}/secrets`}
              className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
              onClick={(event) =>
                handleLinkClick(event, `/projects/${projectId}/environments/${row.id}/secrets`)
              }
            >
              Secrets
            </Link>
            <Link
              to={`/projects/${projectId}/environments/${row.id}`}
              className={`${styles.buttonQuiet} ${styles.buttonCompact}`}
              onClick={(event) =>
                handleLinkClick(event, `/projects/${projectId}/environments/${row.id}`)
              }
            >
              Details
            </Link>
          </div>
        ),
      },
    ],
    [handleLinkClick, projectId]
  );

  const isFormDirty = envName.trim().length > 0 || envSlug.trim().length > 0;

  return (
    <section className={styles.view}>
      <PageHeader
        title={project?.name ?? 'Project overview'}
        description={project?.description ?? 'Inspect environments and scoped policy boundaries.'}
        breadcrumbs={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name ?? projectId },
        ]}
        actions={
          <CapabilityGate
            summary={project?.capabilities}
            capability="environment.create"
            expectedTarget={projectTarget}
          >
            <button
              type="button"
              className={styles.buttonPrimary}
              onClick={() => setCreateOpen(true)}
            >
              New environment
            </button>
          </CapabilityGate>
        }
      />

      <SectionSubNav label="Project sections" items={subNavItems} />

      <ErrorNotice error={error} onRetry={() => void loadData()} />

      {loading ? (
        <p className={styles.loadingState}>Loading project metadata...</p>
      ) : project ? (
        <>
          <div className={styles.surface}>
            <h2 className={styles.sectionTitle}>Project metadata</h2>
            <dl className={styles.metaGrid}>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Project ID</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>{project.id}</dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Policy version</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>
                  {project.policyVersion ?? '1'}
                </dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Created</dt>
                <dd className={styles.metaValue}>{formatTimestamp(project.createdAt)}</dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Last updated</dt>
                <dd className={styles.metaValue}>{formatTimestamp(project.updatedAt)}</dd>
              </div>
            </dl>
          </div>

          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>Environments</h2>
              <span className={styles.toolbarMeta}>{environments.length} total</span>
            </div>

            <ResponsiveTable
              caption="Project environments"
              hideCaption
              columns={envColumns}
              rows={environments}
              getRowKey={(row) => row.id}
              emptyMessage="No environments exist in this project yet."
            />
          </div>
        </>
      ) : null}

      <ModalDialog
        open={createOpen}
        title="Create environment"
        closedBy={isFormDirty ? 'none' : 'closerequest'}
        onClose={resetCreateDialog}
        footer={
          <>
            <button type="button" className={styles.buttonSecondary} onClick={resetCreateDialog}>
              Cancel
            </button>
            <button
              type="submit"
              form="create-environment-form"
              disabled={creating || !envName.trim() || !envSlug.trim()}
              className={styles.buttonPrimary}
            >
              {creating ? 'Creating...' : 'Create environment'}
            </button>
          </>
        }
      >
        <form
          id="create-environment-form"
          className={styles.section}
          onSubmit={(event) => void handleCreateEnvironment(event)}
        >
          <p className={styles.sectionDescription}>
            Creates the environment and its linked protected resource atomically.
          </p>

          <ErrorNotice error={createError} />

          <div className={styles.field}>
            <label htmlFor="env-create-name" className={styles.label}>
              Environment name
            </label>
            <input
              id="env-create-name"
              type="text"
              required
              maxLength={128}
              className={styles.input}
              placeholder="Production"
              value={envName}
              onChange={(event) => {
                const nextName = event.target.value;
                setEnvName(nextName);
                if (!slugTouched) {
                  setEnvSlug(slugifyEnvironmentName(nextName));
                }
              }}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="env-create-slug" className={styles.label}>
              Slug
            </label>
            <input
              id="env-create-slug"
              type="text"
              required
              maxLength={64}
              pattern="[a-z0-9-]+"
              className={`${styles.input} ${styles.mono}`}
              placeholder="production"
              value={envSlug}
              onChange={(event) => {
                setSlugTouched(true);
                setEnvSlug(event.target.value.toLowerCase());
              }}
            />
            <span className={styles.fieldHint}>Lowercase letters, numbers, and hyphens only.</span>
          </div>
        </form>
      </ModalDialog>
    </section>
  );
}
