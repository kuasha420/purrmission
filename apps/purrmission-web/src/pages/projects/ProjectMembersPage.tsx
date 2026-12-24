import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  addProjectMember,
  getProject,
  listProjectMembers,
  removeProjectMember,
  updateProjectMember,
  type ProjectMemberDTO,
  type ProjectMemberRole,
  type ProjectRecordDTO,
} from '../../api/ops.api.js';
import type { ExactCapabilitySummaryDTO } from '../../api/types.js';
import { useAuth } from '../../auth/AuthContext.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { CapabilityGate } from '../../auth/CapabilityGate.js';
import {
  ConfirmDialog,
  ModalDialog,
  ResponsiveTable,
  useToast,
  type ResponsiveTableColumn,
} from '../../components/primitives/index.js';
import { formatTimestamp } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader, SectionSubNav } from '../ops.shared.js';

export function ProjectMembersPage() {
  const { projectId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();

  const [project, setProject] = useState<ProjectRecordDTO | null>(null);
  const [members, setMembers] = useState<readonly ProjectMemberDTO[]>([]);
  const [memberCaps, setMemberCaps] = useState<ExactCapabilitySummaryDTO | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [newUserId, setNewUserId] = useState('');
  const [newRole, setNewRole] = useState<ProjectMemberRole>('READER');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);

  const [removeTarget, setRemoveTarget] = useState<ProjectMemberDTO | null>(null);

  const loadMembers = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId) return;
      setError(null);
      try {
        const [proj, memberResult] = await Promise.all([
          getProject(api, projectId, signal),
          listProjectMembers(api, projectId, signal),
        ]);
        setProject(proj);
        setMembers(memberResult.members);
        setMemberCaps(memberResult.capabilities);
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
    void loadMembers(controller.signal);
    return () => controller.abort();
  }, [loadMembers]);

  const projectTarget = useMemo(() => ({ type: 'PROJECT' as const, id: projectId }), [projectId]);
  const effectiveCaps = memberCaps ?? project?.capabilities;
  const canManageMembers = hasExactCapability(
    effectiveCaps,
    'project.members.manage',
    projectTarget
  );

  const subNavItems = useMemo(() => {
    const items = [
      { label: 'Overview', to: `/projects/${projectId}`, active: false },
      { label: 'Members', to: `/projects/${projectId}/members`, active: true },
    ];
    if (hasExactCapability(project?.capabilities, 'project.update', projectTarget)) {
      items.push({ label: 'Settings', to: `/projects/${projectId}/settings`, active: false });
    }
    return items;
  }, [project?.capabilities, projectId, projectTarget]);

  const handleAddMember = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !newUserId.trim()) return;
    setAdding(true);
    setAddError(null);
    try {
      await addProjectMember(api, projectId, {
        userId: newUserId,
        role: newRole,
      });
      notify({
        message: `Added member ${newUserId.trim()} as ${newRole.toLowerCase()}.`,
        tone: 'approved',
        durationMs: 5000,
      });
      setAddOpen(false);
      setNewUserId('');
      setNewRole('READER');
      await loadMembers();
    } catch (err: unknown) {
      setAddError(err);
    } finally {
      setAdding(false);
    }
  };

  const handleRoleChange = useCallback(
    async (member: ProjectMemberDTO, nextRole: ProjectMemberRole) => {
      if (!projectId || member.role === nextRole) return;
      setBusyUserId(member.userId);
      setError(null);
      try {
        await updateProjectMember(api, projectId, member.userId, nextRole);
        notify({
          message: `Updated ${member.userId} to ${nextRole.toLowerCase()}.`,
          tone: 'approved',
          durationMs: 4000,
        });
        await loadMembers();
      } catch (err: unknown) {
        setError(err);
      } finally {
        setBusyUserId(null);
      }
    },
    [api, loadMembers, notify, projectId]
  );

  const handleConfirmRemove = async () => {
    const target = removeTarget;
    setRemoveTarget(null);
    if (!projectId || !target) return;
    setBusyUserId(target.userId);
    setError(null);
    try {
      await removeProjectMember(api, projectId, target.userId);
      notify({
        message: `Removed member ${target.userId} from project.`,
        tone: 'neutral',
        durationMs: 4000,
      });
      await loadMembers();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setBusyUserId(null);
    }
  };

  const columns: readonly ResponsiveTableColumn<ProjectMemberDTO>[] = useMemo(
    () => [
      {
        id: 'userId',
        header: 'Discord user ID',
        mono: true,
        render: (row) => row.userId,
      },
      {
        id: 'role',
        header: 'Role',
        render: (row) =>
          canManageMembers ? (
            <select
              aria-label={`Role for ${row.userId}`}
              className={`${styles.select} ${styles.inputCompact}`}
              disabled={busyUserId === row.userId}
              value={row.role}
              onChange={(event) =>
                void handleRoleChange(row, event.target.value as ProjectMemberRole)
              }
            >
              <option value="READER">Reader</option>
              <option value="WRITER">Writer</option>
            </select>
          ) : (
            <span>{row.role === 'WRITER' ? 'Writer' : 'Reader'}</span>
          ),
      },
      {
        id: 'addedBy',
        header: 'Added by',
        mono: true,
        render: (row) => row.addedBy ?? 'Owner',
      },
      {
        id: 'updated',
        header: 'Updated',
        render: (row) => (
          <span className={styles.tabular}>{formatTimestamp(row.updatedAt ?? row.createdAt)}</span>
        ),
      },
      ...(canManageMembers
        ? [
            {
              id: 'actions',
              header: 'Actions',
              align: 'end' as const,
              render: (row: ProjectMemberDTO) => (
                <button
                  type="button"
                  disabled={busyUserId === row.userId}
                  className={`${styles.buttonDestructive} ${styles.buttonCompact}`}
                  onClick={() => setRemoveTarget(row)}
                >
                  Remove
                </button>
              ),
            },
          ]
        : []),
    ],
    [busyUserId, canManageMembers, handleRoleChange]
  );

  return (
    <section className={styles.view}>
      <PageHeader
        title="Project members"
        description="Review and manage writer and reader access for this project."
        breadcrumbs={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name ?? projectId, to: `/projects/${projectId}` },
          { label: 'Members' },
        ]}
        actions={
          <CapabilityGate
            summary={effectiveCaps}
            capability="project.members.manage"
            expectedTarget={projectTarget}
          >
            <button type="button" className={styles.buttonPrimary} onClick={() => setAddOpen(true)}>
              Add member
            </button>
          </CapabilityGate>
        }
      />

      <SectionSubNav label="Project sections" items={subNavItems} />

      <ErrorNotice error={error} onRetry={() => void loadMembers()} />

      {loading ? (
        <p className={styles.loadingState}>Loading project members...</p>
      ) : (
        <ResponsiveTable
          caption="Project members"
          hideCaption
          columns={columns}
          rows={members}
          getRowKey={(row) => row.userId}
          emptyMessage="No additional members have been assigned to this project."
        />
      )}

      <ModalDialog
        open={addOpen}
        title="Add project member"
        closedBy={newUserId.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setAddOpen(false);
          setNewUserId('');
          setAddError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setAddOpen(false);
                setNewUserId('');
                setAddError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-project-member-form"
              disabled={adding || !newUserId.trim()}
              className={styles.buttonPrimary}
            >
              {adding ? 'Adding...' : 'Add member'}
            </button>
          </>
        }
      >
        <form
          id="add-project-member-form"
          className={styles.section}
          onSubmit={(event) => void handleAddMember(event)}
        >
          <p className={styles.sectionDescription}>
            Writers can update environments and read or write secrets. Readers receive read-only
            project, environment, and secret access without approval authority.
          </p>

          <ErrorNotice error={addError} />

          <div className={styles.field}>
            <label htmlFor="member-discord-id" className={styles.label}>
              Discord user ID
            </label>
            <input
              id="member-discord-id"
              type="text"
              required
              className={`${styles.input} ${styles.mono}`}
              placeholder="123456789012345678"
              value={newUserId}
              onChange={(event) => setNewUserId(event.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="member-role" className={styles.label}>
              Role
            </label>
            <select
              id="member-role"
              className={styles.select}
              value={newRole}
              onChange={(event) => setNewRole(event.target.value as ProjectMemberRole)}
            >
              <option value="READER">Reader</option>
              <option value="WRITER">Writer</option>
            </select>
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title="Remove project member"
        description={`Remove Discord user ${removeTarget?.userId ?? ''} from ${project?.name ?? 'this project'}? Inherited environment access will stop on the next check.`}
        confirmLabel="Remove member"
        destructive
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setRemoveTarget(null)}
      />
    </section>
  );
}
