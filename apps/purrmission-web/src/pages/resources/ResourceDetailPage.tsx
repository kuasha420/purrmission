import { useCallback, useEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link, useParams } from 'react-router';
import { getResource, type ResourceRecordDTO } from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { useViewTransition } from '../../components/primitives/index.js';
import { formatTimestamp } from '../ops.helpers.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader } from '../ops.shared.js';
import { ResourceSubNav } from './ResourceSubNav.js';

export function ResourceDetailPage() {
  const { resourceId = '' } = useParams();
  const { api } = useAuth();
  const { navigateWithTransition } = useViewTransition();

  const [resource, setResource] = useState<ResourceRecordDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const loadResource = useCallback(
    async (signal?: AbortSignal) => {
      if (!resourceId) return;
      setError(null);
      try {
        const fetched = await getResource(api, resourceId, signal);
        setResource(fetched);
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
    void loadResource(controller.signal);
    return () => controller.abort();
  }, [loadResource]);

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

  return (
    <section className={styles.view}>
      <PageHeader
        title={resource?.name ?? 'Resource overview'}
        description="Review resource policy, approval mode, and authorized controls."
        breadcrumbs={[
          { label: 'Resources', to: '/resources' },
          { label: resource?.name ?? resourceId },
        ]}
      />

      <ResourceSubNav resourceId={resourceId} resource={resource} active="overview" />

      <ErrorNotice error={error} onRetry={() => void loadResource()} />

      {loading ? (
        <p className={styles.loadingState}>Loading resource metadata...</p>
      ) : resource ? (
        <div className={styles.surface}>
          <h2 className={styles.sectionTitle}>Resource metadata</h2>
          <dl className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Resource ID</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>{resource.id}</dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Approval mode</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>{resource.mode}</dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Policy version</dt>
              <dd className={`${styles.metaValue} ${styles.mono}`}>{resource.version ?? '1'}</dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Created</dt>
              <dd className={styles.metaValue}>{formatTimestamp(resource.createdAt)}</dd>
            </div>
            {resource.projectId && resource.environmentId ? (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Linked environment</dt>
                <dd className={styles.metaValue}>
                  <Link
                    to={`/projects/${resource.projectId}/environments/${resource.environmentId}`}
                    className={styles.rowLink}
                    onClick={(event) =>
                      handleLinkClick(
                        event,
                        `/projects/${resource.projectId}/environments/${resource.environmentId}`
                      )
                    }
                  >
                    Open environment
                  </Link>
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      ) : null}
    </section>
  );
}
