import { useState } from 'react';
import type { FormEvent } from 'react';
import { createProject } from '../../api/ops.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { useToast, useViewTransition } from '../../components/primitives/index.js';
import styles from '../ops.module.css';
import { ErrorNotice, PageHeader } from '../ops.shared.js';

export function ProjectCreatePage() {
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await createProject(api, {
        name,
        description: description.trim() ? description : undefined,
      });
      notify({
        message: `Created project ${created.name}.`,
        tone: 'approved',
        durationMs: 5000,
      });
      void navigateWithTransition(`/projects/${created.id}`);
    } catch (err: unknown) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className={styles.view}>
      <PageHeader
        title="New project"
        description="Create a project to organize deployment environments and scoped secrets."
        breadcrumbs={[{ label: 'Projects', to: '/projects' }, { label: 'New project' }]}
      />

      <ErrorNotice error={error} />

      <div className={styles.surface}>
        <form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
          <div className={styles.field}>
            <label htmlFor="project-create-name" className={styles.label}>
              Project name
            </label>
            <input
              id="project-create-name"
              type="text"
              required
              maxLength={128}
              className={styles.input}
              placeholder="Payments service"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="project-create-description" className={styles.label}>
              Description (optional)
            </label>
            <textarea
              id="project-create-description"
              maxLength={1024}
              className={styles.textarea}
              placeholder="Production API credentials and webhook signing keys."
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>

          <div className={styles.buttonRow}>
            <button
              type="submit"
              disabled={submitting || !name.trim()}
              className={styles.buttonPrimary}
            >
              {submitting ? 'Creating...' : 'Create project'}
            </button>
            <button
              type="button"
              className={styles.buttonSecondary}
              onClick={() => void navigateWithTransition('/projects')}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
