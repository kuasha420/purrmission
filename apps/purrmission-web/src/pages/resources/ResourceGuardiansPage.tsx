import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router';
import {
  addResourceGuardian,
  getResource,
  getResourceGuardians,
  removeResourceGuardian,
  type ResourceGuardianDTO,
  type ResourceGuardiansResponseDTO,
  type ResourceRecordDTO,
} from '../../api/ops.api.js';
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
import { ErrorNotice, PageHeader } from '../ops.shared.js';
import { ResourceSubNav } from './ResourceSubNav.js';

export function ResourceGuardiansPage() {
  const { resourceId = '' } = useParams();
  const { api } = useAuth();
  const { notify } = useToast();

  const [resource, setResource] = useState<ResourceRecordDTO | null>(null);
  const [guardianResponse, setGuardianResponse] = useState<ResourceGuardiansResponseDTO | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [newGuardianId, setNewGuardianId] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);

  const [removeTarget, setRemoveTarget] = useState<ResourceGuardianDTO | null>(null);

  const loadGuardians = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) return;
      setError(null);
      try {
        const [res, guards] = await Promise.all([
          getResource(api, resourceId, signal),
          getResourceGuardians(api, resourceId, signal),
        ]);
        setResource(res);
        setGuardianResponse(guards);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err);
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [api, resourceId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadGuardians(controller.signal);
    return () => controller.abort();
  }, [loadGuardians]);

  const resourceTarget = useMemo(
    () => ({ type: 'RESOURCE' as const, id: resourceId }),
    [resourceId]
  );
  const effectiveCaps = guardianResponse?.capabilities ?? resource?.capabilities;
  const canManageGuardians = hasExactCapability(effectiveCaps, 'guardian.manage', resourceTarget);

  const handleAddGuardian = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resourceId || !newGuardianId.trim()) return;
    setAdding(true);
    setAddError(null);
    try {
      await addResourceGuardian(api, resourceId, newGuardianId);
      notify({
        message: `Assigned guardian ${newGuardianId.trim()}.`,
        tone: 'approved',
        durationMs: 5000,
      });
      setAddOpen(false);
      setNewGuardianId('');
      await loadGuardians();
    } catch (err: unknown) {
      setAddError(err);
    } finally {
      setAdding(false);
    }
  };

  const handleConfirmRemove = async () => {
    const target = removeTarget;
    setRemoveTarget(null);
    if (!resourceId || !target) return;
    setError(null);
    try {
      await removeResourceGuardian(api, resourceId, target.discordUserId);
      notify({
        message: `Removed guardian ${target.discordUserId}. Live approval stream access is revoked immediately.`,
        tone: 'neutral',
        durationMs: 5000,
      });
      await loadGuardians();
    } catch (err: unknown) {
      setError(err);
    }
  };

  const columns: readonly ResponsiveTableColumn<ResourceGuardianDTO>[] = useMemo(
    () => [
      {
        id: 'discordUserId',
        header: 'Discord user ID',
        mono: true,
        render: (row) => row.discordUserId,
      },
      {
        id: 'role',
        header: 'Assignment',
        render: (row) => (row.role === 'OWNER' ? 'Owner' : 'Guardian'),
      },
      {
        id: 'createdAt',
        header: 'Assigned',
        render: (row) => <span className={styles.tabular}>{formatTimestamp(row.createdAt)}</span>,
      },
      ...(canManageGuardians
        ? [
            {
              id: 'actions',
              header: 'Actions',
              align: 'end' as const,
              render: (row: ResourceGuardianDTO) =>
                row.role === 'OWNER' ? (
                  <span className={styles.cellSubtle}>Owner assignment</span>
                ) : (
                  <button
                    type="button"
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
    [canManageGuardians]
  );

  return (
    <section className={styles.view}>
      <PageHeader
        title="Resource guardians"
        description="Guardians review and decide scoped access requests without receiving direct secret read or write authority."
        breadcrumbs={[
          { label: 'Resources', to: '/resources' },
          { label: resource?.name ?? resourceId, to: `/resources/${resourceId}` },
          { label: 'Guardians' },
        ]}
        actions={
          <CapabilityGate
            summary={effectiveCaps}
            capability="guardian.manage"
            expectedTarget={resourceTarget}
          >
            <button type="button" className={styles.buttonPrimary} onClick={() => setAddOpen(true)}>
              Add guardian
            </button>
          </CapabilityGate>
        }
      />

      <ResourceSubNav resourceId={resourceId} resource={resource} active="guardians" />

      <ErrorNotice error={error} onRetry={() => void loadGuardians()} />

      {loading ? (
        <p className={styles.loadingState}>Loading guardian assignments...</p>
      ) : guardianResponse?.scope === 'FULL' ? (
        <div className={styles.section}>
          <div className={styles.toolbarMeta}>
            <span>Approval mode:</span>
            <span className={styles.mono}>{guardianResponse.mode}</span>
          </div>

          <ResponsiveTable
            caption="Resource guardians"
            hideCaption
            columns={columns}
            rows={guardianResponse.guardians}
            getRowKey={(row) => `${row.discordUserId}-${row.role}`}
            emptyMessage="No guardians are assigned to this resource."
          />
        </div>
      ) : guardianResponse?.scope === 'SELF' ? (
        <div className={styles.surface}>
          <h2 className={styles.sectionTitle}>Your guardian context</h2>
          <p className={styles.sectionDescription}>
            You have scoped guardian context access on this resource. Full guardian rosters are
            visible only to the resource owner.
          </p>
          <dl className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Approval mode</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>{guardianResponse.mode}</dd>
            </div>
            {guardianResponse.selfAssignment ? (
              <>
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Your Discord ID</dt>
                  <dd className={`${styles.metaValue} ${styles.mono}`}>
                    {guardianResponse.selfAssignment.discordUserId}
                  </dd>
                </div>
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Assignment role</dt>
                  <dd className={styles.metaValue}>
                    {guardianResponse.selfAssignment.role === 'OWNER' ? 'Owner' : 'Guardian'}
                  </dd>
                </div>
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Assigned on</dt>
                  <dd className={styles.metaValue}>
                    {formatTimestamp(guardianResponse.selfAssignment.createdAt)}
                  </dd>
                </div>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}

      <ModalDialog
        open={addOpen}
        title="Assign resource guardian"
        closedBy={newGuardianId.trim().length > 0 ? 'none' : 'closerequest'}
        onClose={() => {
          setAddOpen(false);
          setNewGuardianId('');
          setAddError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => {
                setAddOpen(false);
                setNewGuardianId('');
                setAddError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-guardian-form"
              disabled={adding || !newGuardianId.trim()}
              className={styles.buttonPrimary}
            >
              {adding ? 'Adding...' : 'Add guardian'}
            </button>
          </>
        }
      >
        <form
          id="add-guardian-form"
          className={styles.section}
          onSubmit={(event) => void handleAddGuardian(event)}
        >
          <p className={styles.sectionDescription}>
            Explicit guardians can view pending requests for this resource and approve or deny them.
            They cannot read or modify secret values directly.
          </p>

          <ErrorNotice error={addError} />

          <div className={styles.field}>
            <label htmlFor="guardian-discord-id" className={styles.label}>
              Discord user ID
            </label>
            <input
              id="guardian-discord-id"
              type="text"
              required
              className={`${styles.input} ${styles.mono}`}
              placeholder="123456789012345678"
              value={newGuardianId}
              onChange={(event) => setNewGuardianId(event.target.value)}
            />
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title="Remove resource guardian"
        description={`Remove Discord user ${removeTarget?.discordUserId ?? ''} as a guardian on ${resource?.name ?? 'this resource'}?`}
        confirmLabel="Remove guardian"
        destructive
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setRemoveTarget(null)}
      />
    </section>
  );
}
