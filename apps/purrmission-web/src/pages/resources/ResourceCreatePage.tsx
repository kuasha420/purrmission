import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createResource, type CreateResourceResultDTO } from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { useToast, useViewTransition } from '../../components/primitives/index.js';
import styles from '../ops.module.css';
import { ErrorNotice, OneTimeCredentialDialog, PageHeader } from '../ops.shared.js';

export function ResourceCreatePage() {
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [createdResult, setCreatedResult] = useState<CreateResourceResultDTO | null>(null);

  useEffect(() => {
    const unsubscribe = api.registerCacheInvalidator(() => {
      setCreatedResult(null);
    });
    return () => {
      unsubscribe();
      setCreatedResult(null);
    };
  }, [api]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await createResource(api, { name });
      setCreatedResult(created);
      notify({
        message: `Registered resource ${created.resource.name}. Save the initial API key now.`,
        tone: 'approved',
        durationMs: 6000,
      });
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCloseKeyDialog = useCallback(() => {
    const resourceId = createdResult?.resource.id;
    setCreatedResult(null);
    if (resourceId) {
      void navigateWithTransition(`/resources/${resourceId}`);
    }
  }, [createdResult?.resource.id, navigateWithTransition]);

  return (
    <section className={styles.view}>
      <PageHeader
        title="New resource"
        description="Register a standalone protected resource with an initial scoped API key."
        breadcrumbs={[{ label: 'Resources', to: '/resources' }, { label: 'New resource' }]}
      />

      <ErrorNotice error={error} />

      <div className={styles.surface}>
        <form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
          <div className={styles.field}>
            <label htmlFor="resource-create-name" className={styles.label}>
              Resource name
            </label>
            <input
              id="resource-create-name"
              type="text"
              required
              maxLength={128}
              className={styles.input}
              placeholder="Production billing gateway"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <span className={styles.fieldHint}>
              You become the resource owner and receive a one-time API key upon creation.
            </span>
          </div>

          <div className={styles.buttonRow}>
            <button
              type="submit"
              disabled={submitting || !name.trim()}
              className={styles.buttonPrimary}
            >
              {submitting ? 'Registering...' : 'Register resource'}
            </button>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => void navigateWithTransition('/resources')}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>

      <OneTimeCredentialDialog
        open={Boolean(createdResult)}
        title="Initial resource API key"
        label={createdResult ? `${createdResult.resource.name} API key` : 'API key'}
        plaintext={createdResult?.plaintextApiKey ?? null}
        onClose={handleCloseKeyDialog}
      />
    </section>
  );
}
