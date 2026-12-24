import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import {
  deleteEnvironment,
  getProject,
  listEnvironments,
  updateEnvironment,
  type EnvironmentRecordDTO,
  type ProjectRecordDTO,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, useToast, useViewTransition } from '../../components/primitives/index.js';
import { formatTimestamp } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader, SectionSubNav } from '../ops.shared.js';

export function EnvironmentDetailPage() {
  const { projectId = '', envId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [project, setProject] = useState<ProjectRecordDTO | null>(null);
  const [environment, setEnvironment] = useState<EnvironmentRecordDTO | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const loadEnvironment = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId || !envId) return;
      setError(null);
      try {
        const [proj, envPage] = await Promise.all([
          getProject(api, projectId, signal),
          listEnvironments(api, projectId, signal),
        ]);
        const matched = envPage.items.find((item) => item.id === envId) ?? null;
        setProject(proj);
        setEnvironment(matched);
        if (matched) {
          setName(matched.name);
          setSlug(matched.slug);
        }
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, envId, projectId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadEnvironment(controller.signal);
    return () => controller.abort();
  }, [loadEnvironment]);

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

  const envTarget = useMemo(() => ({ type: 'ENVIRONMENT' as const, id: envId }), [envId]);

  const subNavItems = useMemo(
    () => [
      {
        label: 'Overview',
        to: `/projects/${projectId}/environments/${envId}`,
        active: true,
      },
      {
        label: 'Secrets',
        to: `/projects/${projectId}/environments/${envId}/secrets`,
        active: false,
      },
      ...(environment?.resourceId
        ? [
            {
              label: 'Linked resource',
              to: `/resources/${environment.resourceId}`,
              active: false,
            },
          ]
        : []),
    ],
    [envId, environment?.resourceId, projectId]
  );

  const handleUpdate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !envId || !name.trim() || !slug.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateEnvironment(api, projectId, envId, { name, slug });
      setEnvironment(updated);
      notify({
        message: `Updated environment ${updated.name}.`,
        tone: 'approved',
        durationMs: 4000,
      });
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleteDialogOpen(false);
    if (!projectId || !envId) return;
    setError(null);
    try {
      await deleteEnvironment(api, projectId, envId);
      notify({
        message: `Deleted environment ${environment?.name ?? envId} and its linked resource.`,
        tone: 'neutral',
        durationMs: 5000,
      });
      void navigateWithTransition(`/projects/${projectId}`);
    } catch (err: unknown) {
      setError(err);
    }
  };

  return (
    <section className={styles.view}>
      <PageHeader
        title={environment?.name ?? 'Environment overview'}
        description="Inspect environment metadata, linked protected resource, and lifecycle controls."
        breadcrumbs={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name ?? projectId, to: `/projects/${projectId}` },
          { label: environment?.name ?? envId },
        ]}
        actions={
          <Link
            to={`/projects/${projectId}/environments/${envId}/secrets`}
            className={styles.buttonPrimary}
            onClick={(event) =>
              handleLinkClick(event, `/projects/${projectId}/environments/${envId}/secrets`)
            }
          >
            Open secrets
          </Link>
        }
      />

      <SectionSubNav label="Environment sections" items={subNavItems} />

      <ErrorNotice error={error} onRetry={() => void loadEnvironment()} />

      {loading ? (
        <p className={styles.loadingState}>Loading environment metadata...</p>
      ) : !environment ? (
        <div className={styles.notice}>
          <p className={styles.noticeText}>
            Environment record was not found or is not accessible.
          </p>
        </div>
      ) : (
        <>
          <div className={styles.surface}>
            <h2 className={styles.sectionTitle}>Environment metadata</h2>
            <dl className={styles.metaGrid}>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Environment ID</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>{environment.id}</dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Slug</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>{environment.slug}</dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Linked resource</dt>
                <dd className={`${styles.metaValue} ${styles.mono}`}>
                  {environment.resourceId ? (
                    <Link
                      to={`/resources/${environment.resourceId}`}
                      className={styles.rowLink}
                      onClick={(event) =>
                        handleLinkClick(event, `/resources/${environment.resourceId}`)
                      }
                    >
                      {environment.resourceId}
                    </Link>
                  ) : (
                    'None'
                  )}
                </dd>
              </div>
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Updated</dt>
                <dd className={styles.metaValue}>{formatTimestamp(environment.updatedAt)}</dd>
              </div>
            </dl>
          </div>

          <CapabilityGate
            summary={environment.capabilities}
            capability="environment.update"
            expectedTarget={envTarget}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Update environment</h2>
              <form className={styles.form} onSubmit={(event) => void handleUpdate(event)}>
                <div className={styles.formRow}>
                  <div className={styles.field}>
                    <label htmlFor="env-edit-name" className={styles.label}>
                      Environment name
                    </label>
                    <input
                      id="env-edit-name"
                      type="text"
                      required
                      maxLength={128}
                      className={styles.input}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </div>
                  <div className={styles.field}>
                    <label htmlFor="env-edit-slug" className={styles.label}>
                      Slug
                    </label>
                    <input
                      id="env-edit-slug"
                      type="text"
                      required
                      maxLength={64}
                      pattern="[a-z0-9-]+"
                      className={`${styles.input} ${styles.mono}`}
                      value={slug}
                      onChange={(event) => setSlug(event.target.value.toLowerCase())}
                    />
                  </div>
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="submit"
                    disabled={saving || !name.trim() || !slug.trim()}
                    className={styles.buttonPrimary}
                  >
                    {saving ? 'Saving...' : 'Save environment'}
                  </button>
                </div>
              </form>
            </div>
          </CapabilityGate>

          <CapabilityGate
            summary={environment.capabilities}
            capability="environment.delete"
            expectedTarget={envTarget}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Delete environment</h2>
              <p className={styles.sectionDescription}>
                Deletes this environment along with its linked protected resource, secrets, and
                pending approval requests atomically.
              </p>
              <div className={styles.buttonRow}>
                <button
                  type="button"
                  className={styles.buttonDestructive}
                  onClick={() => setDeleteDialogOpen(true)}
                >
                  Delete environment
                </button>
              </div>
            </div>
          </CapabilityGate>
        </>
      )}

      <ConfirmDialog
        open={deleteDialogOpen}
        title="Delete environment and linked resource"
        description={`Deleting ${environment?.name ?? 'this environment'} (${environment?.slug ?? ''}) permanently removes the linked resource${environment?.resourceId ? ` (${environment.resourceId})` : ''}, all stored environment secrets, and active grants.`}
        confirmLabel="Delete environment"
        destructive
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteDialogOpen(false)}
      />
    </section>
  );
}
