import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  deleteProject,
  getProject,
  transferProject,
  updateProject,
  type ProjectRecordDTO,
} from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import { ConfirmDialog, useToast, useViewTransition } from '../../components/primitives/index.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader, RecentAuthBanner, SectionSubNav } from '../ops.shared.js';

export function ProjectSettingsPage() {
  const { projectId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [project, setProject] = useState<ProjectRecordDTO | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [newOwnerId, setNewOwnerId] = useState('');
  const [deleteConfirmName, setDeleteConfirmName] = useState('');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [transferDialogOpen, setTransferDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const loadProject = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId) return;
      setError(null);
      try {
        const fetched = await getProject(api, projectId, signal);
        setProject(fetched);
        setName(fetched.name);
        setDescription(fetched.description ?? '');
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
    void loadProject(controller.signal);
    return () => controller.abort();
  }, [loadProject]);

  const projectTarget = useMemo(() => ({ type: 'PROJECT' as const, id: projectId }), [projectId]);

  const subNavItems = useMemo(() => {
    const items = [{ label: 'Overview', to: `/projects/${projectId}`, active: false }];
    if (hasExactCapability(project?.capabilities, 'project.members.view', projectTarget)) {
      items.push({ label: 'Members', to: `/projects/${projectId}/members`, active: false });
    }
    items.push({ label: 'Settings', to: `/projects/${projectId}/settings`, active: true });
    return items;
  }, [project?.capabilities, projectId, projectTarget]);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateProject(api, projectId, {
        name,
        description: description.trim() ? description : null,
      });
      setProject(updated);
      notify({
        message: 'Project settings updated.',
        tone: 'approved',
        durationMs: 4000,
      });
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmTransfer = async () => {
    setTransferDialogOpen(false);
    if (!projectId || !newOwnerId.trim()) return;
    setError(null);
    try {
      await transferProject(api, projectId, newOwnerId);
      notify({
        message: `Transferred ownership of ${project?.name ?? 'project'} to ${newOwnerId.trim()}.`,
        tone: 'approved',
        durationMs: 6000,
      });
      setNewOwnerId('');
      await loadProject();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleteDialogOpen(false);
    if (!projectId || !project || deleteConfirmName.trim() !== project.name) return;
    setError(null);
    try {
      await deleteProject(api, projectId);
      notify({
        message: `Deleted project ${project.name}.`,
        tone: 'neutral',
        durationMs: 5000,
      });
      void navigateWithTransition('/projects');
    } catch (err: unknown) {
      setError(err);
    }
  };

  const settingsPath = `/projects/${projectId}/settings`;

  return (
    <section className={styles.view}>
      <PageHeader
        title="Project settings"
        description="Update project details, transfer ownership, or delete this project."
        breadcrumbs={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name ?? projectId, to: `/projects/${projectId}` },
          { label: 'Settings' },
        ]}
      />

      <SectionSubNav label="Project sections" items={subNavItems} />

      <ErrorNotice error={error} onRetry={() => void loadProject()} />

      {loading ? (
        <p className={styles.loadingState}>Loading project settings...</p>
      ) : project ? (
        <>
          <CapabilityGate
            summary={project.capabilities}
            capability="project.update"
            expectedTarget={projectTarget}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>General configuration</h2>
              <form className={styles.form} onSubmit={(event) => void handleSave(event)}>
                <div className={styles.field}>
                  <label htmlFor="project-settings-name" className={styles.label}>
                    Project name
                  </label>
                  <input
                    id="project-settings-name"
                    type="text"
                    required
                    maxLength={128}
                    className={styles.input}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>

                <div className={styles.field}>
                  <label htmlFor="project-settings-description" className={styles.label}>
                    Description
                  </label>
                  <textarea
                    id="project-settings-description"
                    maxLength={1024}
                    className={styles.textarea}
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </div>

                <div className={styles.buttonRow}>
                  <button
                    type="submit"
                    disabled={saving || !name.trim()}
                    className={styles.buttonPrimary}
                  >
                    {saving ? 'Saving...' : 'Save changes'}
                  </button>
                </div>
              </form>
            </div>
          </CapabilityGate>

          <CapabilityGate
            summary={project.capabilities}
            capability="project.transfer"
            expectedTarget={projectTarget}
            requireRecentAuth
            renderDisabled={(reason, requiresRecentAuth) => (
              <div className={styles.surface}>
                <h2 className={styles.sectionTitle}>Transfer ownership</h2>
                {requiresRecentAuth ? (
                  <RecentAuthBanner reason={reason} returnTo={settingsPath} />
                ) : (
                  <p className={styles.sectionDescription}>{reason}</p>
                )}
              </div>
            )}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Transfer ownership</h2>
              <p className={styles.sectionDescription}>
                Reassigns canonical project ownership and reconciles linked environment resource
                ownership atomically.
              </p>
              <div className={styles.form}>
                <div className={styles.field}>
                  <label htmlFor="project-transfer-owner" className={styles.label}>
                    New owner Discord user ID
                  </label>
                  <input
                    id="project-transfer-owner"
                    type="text"
                    className={`${styles.input} ${styles.mono}`}
                    placeholder="123456789012345678"
                    value={newOwnerId}
                    onChange={(event) => setNewOwnerId(event.target.value)}
                  />
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    disabled={!newOwnerId.trim()}
                    className={styles.buttonSecondary}
                    onClick={() => setTransferDialogOpen(true)}
                  >
                    Transfer project
                  </button>
                </div>
              </div>
            </div>
          </CapabilityGate>

          <CapabilityGate
            summary={project.capabilities}
            capability="project.delete"
            expectedTarget={projectTarget}
            requireRecentAuth
            renderDisabled={(reason, requiresRecentAuth) => (
              <div className={styles.surface}>
                <h2 className={styles.sectionTitle}>Delete project</h2>
                {requiresRecentAuth ? (
                  <RecentAuthBanner reason={reason} returnTo={settingsPath} />
                ) : (
                  <p className={styles.sectionDescription}>{reason}</p>
                )}
              </div>
            )}
          >
            <div className={styles.surface}>
              <h2 className={styles.sectionTitle}>Delete project</h2>
              <p className={styles.sectionDescription}>
                Permanently deletes this project, all linked environments, protected resources, and
                stored secret values. This cannot be undone.
              </p>
              <div className={styles.form}>
                <div className={styles.field}>
                  <label htmlFor="project-delete-confirm" className={styles.label}>
                    Type {project.name} to enable deletion
                  </label>
                  <input
                    id="project-delete-confirm"
                    type="text"
                    className={styles.input}
                    value={deleteConfirmName}
                    onChange={(event) => setDeleteConfirmName(event.target.value)}
                  />
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    disabled={deleteConfirmName.trim() !== project.name}
                    className={styles.buttonDestructive}
                    onClick={() => setDeleteDialogOpen(true)}
                  >
                    Delete project
                  </button>
                </div>
              </div>
            </div>
          </CapabilityGate>
        </>
      ) : null}

      <ConfirmDialog
        open={transferDialogOpen}
        title="Confirm ownership transfer"
        description={`Transfer ownership of ${project?.name ?? 'this project'} to Discord user ${newOwnerId.trim()}? Stale owner mirrors on linked environment resources will be reconciled automatically.`}
        confirmLabel="Transfer ownership"
        destructive
        onConfirm={() => void handleConfirmTransfer()}
        onCancel={() => setTransferDialogOpen(false)}
      />

      <ConfirmDialog
        open={deleteDialogOpen}
        title="Confirm project deletion"
        description={`Delete project ${project?.name ?? ''} and all linked environments, secrets, and resources? This action is permanent.`}
        confirmLabel="Delete project"
        destructive
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteDialogOpen(false)}
      />
    </section>
  );
}
