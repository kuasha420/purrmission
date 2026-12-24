import { useAuth } from '../auth/AuthContext.js';
import styles from './SignInFallback.module.css';

export function SignInFallback() {
  const { startDiscordLogin } = useAuth();

  return (
    <main className={styles.stage}>
      <section className={styles.panel}>
        <h1 tabIndex={-1} data-view-heading className={styles.title}>
          Purrmission
        </h1>
        <p className={styles.copy}>
          Review guardian approvals, scoped grants, and project secrets with verified Discord
          identity.
        </p>
        <button
          type="button"
          className={styles.cta}
          onClick={() => startDiscordLogin('/approvals')}
        >
          Sign in with Discord
        </button>
      </section>
    </main>
  );
}
