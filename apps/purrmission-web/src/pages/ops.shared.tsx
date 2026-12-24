import { useCallback, useEffect, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { Link } from 'react-router';
import { isApiError } from '../api/client.js';
import type { ApprovalStatus } from '../api/types.js';
import { useAuth } from '../auth/AuthContext.js';
import { ModalDialog, useToast, useViewTransition } from '../components/primitives/index.js';
import {
  CLIPBOARD_EXPOSURE_WARNING,
  copySensitiveText,
  getRemainingSecretSeconds,
  type EphemeralSecretEntry,
} from './ops.helpers.js';
import styles from './ops.module.css';

export interface BreadcrumbItem {
  label: string;
  to?: string;
}

export function PageHeader({
  title,
  description,
  breadcrumbs,
  actions,
}: {
  title: string;
  description?: string;
  breadcrumbs?: readonly BreadcrumbItem[];
  actions?: ReactNode;
}) {
  const { navigateWithTransition } = useViewTransition();

  const handleLinkClick = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition(to);
  };

  return (
    <header className={styles.header}>
      <div className={styles.headerCopy}>
        {breadcrumbs && breadcrumbs.length > 0 ? (
          <nav aria-label="Breadcrumb" className={styles.breadcrumb}>
            {breadcrumbs.map((crumb, index) => (
              <span key={`${crumb.label}-${index}`} className={styles.breadcrumb}>
                {index > 0 ? (
                  <span className={styles.breadcrumbSep} aria-hidden="true">
                    /
                  </span>
                ) : null}
                {crumb.to ? (
                  <Link
                    to={crumb.to}
                    className={styles.breadcrumbLink}
                    onClick={(event) => handleLinkClick(event, crumb.to ?? '/')}
                  >
                    {crumb.label}
                  </Link>
                ) : (
                  <span>{crumb.label}</span>
                )}
              </span>
            ))}
          </nav>
        ) : null}

        <h1 tabIndex={-1} data-view-heading className={styles.heading}>
          {title}
        </h1>
        {description ? <p className={styles.summary}>{description}</p> : null}
      </div>

      {actions ? <div className={styles.headerActions}>{actions}</div> : null}
    </header>
  );
}

export interface SubNavItem {
  label: string;
  to: string;
  active: boolean;
}

export function SectionSubNav({ label, items }: { label: string; items: readonly SubNavItem[] }) {
  const { navigateWithTransition } = useViewTransition();

  const handleClick = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition(to);
  };

  return (
    <nav aria-label={label} className={styles.subNav}>
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className={styles.subNavLink}
          aria-current={item.active ? 'page' : undefined}
          onClick={(event) => handleClick(event, item.to)}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  const message = isApiError(error)
    ? error.message
    : error instanceof Error
      ? error.message
      : 'An unexpected error occurred.';
  const detail = isApiError(error)
    ? error.isRateLimited && error.retryAfterSeconds !== undefined
      ? `Retry available in ${error.retryAfterSeconds}s.`
      : error.correlationId
        ? `Reference ID: ${error.correlationId}`
        : null
    : null;

  return (
    <div role="alert" className={`${styles.notice} ${styles.noticeDenied}`}>
      <div className={styles.noticeBody}>
        <p className={styles.noticeTitle}>Request could not be completed</p>
        <p className={styles.noticeText}>{message}</p>
        {detail ? <p className={`${styles.noticeText} ${styles.mono}`}>{detail}</p> : null}
      </div>
      {onRetry ? (
        <button type="button" className={styles.buttonSecondary} onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function RecentAuthBanner({ reason, returnTo }: { reason: string; returnTo?: string }) {
  const { startRecentAuth } = useAuth();

  return (
    <div className={`${styles.notice} ${styles.noticeAccent}`}>
      <div className={styles.noticeBody}>
        <p className={styles.noticeTitle}>Recent sign-in confirmation required</p>
        <p className={styles.noticeText}>{reason}</p>
      </div>
      <button
        type="button"
        className={styles.buttonPrimary}
        onClick={() => startRecentAuth(returnTo)}
      >
        Confirm recent sign-in
      </button>
    </div>
  );
}

export function ApprovalStatusText({ status }: { status: ApprovalStatus | string }) {
  const className =
    status === 'APPROVED' || status === 'ACTIVE'
      ? styles.statusApproved
      : status === 'DENIED' || status === 'REVOKED' || status === 'DISABLED'
        ? styles.statusDenied
        : status === 'PENDING' || status === 'PENDING_VERIFICATION'
          ? styles.statusPending
          : styles.statusMuted;

  const label = status
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^\w/, (char) => char.toUpperCase());

  return <span className={className}>{label}</span>;
}

/**
 * Displays a single revealed ephemeral secret with masked/unmasked toggle,
 * 30s auto-wipe countdown, manual clear, and clipboard copy warning.
 */
export function EphemeralSecretCard({
  entry,
  onClear,
}: {
  entry: EphemeralSecretEntry;
  onClear: (key: string) => void;
}) {
  const { notify } = useToast();
  const [unmasked, setUnmasked] = useState(true);
  const [remainingSeconds, setRemainingSeconds] = useState(() => getRemainingSecretSeconds(entry));
  const [copiedWarningVisible, setCopiedWarningVisible] = useState(false);

  useEffect(() => {
    setRemainingSeconds(getRemainingSecretSeconds(entry));
    const timer = window.setInterval(() => {
      const remaining = getRemainingSecretSeconds(entry);
      setRemainingSeconds(remaining);
      if (remaining <= 0) {
        window.clearInterval(timer);
        onClear(entry.key);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [entry, onClear]);

  const handleCopy = useCallback(async () => {
    const ok = await copySensitiveText(entry.value);
    if (ok) {
      setCopiedWarningVisible(true);
      notify({
        message: `Copied ${entry.key}. ${CLIPBOARD_EXPOSURE_WARNING}`,
        tone: 'neutral',
        durationMs: 7000,
      });
    } else {
      notify({
        message: 'Clipboard access was blocked by the browser. Copy the value manually.',
        tone: 'denied',
        durationMs: 5000,
      });
    }
  }, [entry.key, entry.value, notify]);

  return (
    <div className={styles.secretRevealBox}>
      <div className={styles.secretValueLine}>
        <span className={styles.mono}>{entry.key}</span>
        <span className={styles.secretTimer}>Auto-clears in {remainingSeconds}s</span>
      </div>

      <div className={styles.secretValueLine}>
        <code className={styles.secretValueCode}>
          {unmasked ? entry.value : '••••••••••••••••••••••••'}
        </code>

        <div className={styles.buttonRow}>
          <button
            type="button"
            className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
            onClick={() => setUnmasked((prev) => !prev)}
          >
            {unmasked ? 'Mask' : 'Show'}
          </button>
          <button
            type="button"
            className={`${styles.buttonSecondary} ${styles.buttonCompact}`}
            onClick={() => void handleCopy()}
          >
            Copy
          </button>
          <button
            type="button"
            className={`${styles.buttonQuiet} ${styles.buttonCompact}`}
            onClick={() => onClear(entry.key)}
          >
            Clear now
          </button>
        </div>
      </div>

      <p className={styles.clipboardWarning}>
        {copiedWarningVisible
          ? CLIPBOARD_EXPOSURE_WARNING
          : 'This value stays in memory only and clears automatically after 30 seconds or navigation.'}
      </p>
    </div>
  );
}

/**
 * One-time plaintext credential display modal (used on resource creation, key minting, and rotation).
 * Auto-clears plaintext from memory after 30 seconds, on close, unmount, 401, or logout.
 */
export function OneTimeCredentialDialog({
  open,
  title,
  label,
  plaintext,
  onClose,
}: {
  open: boolean;
  title: string;
  label: string;
  plaintext: string | null;
  onClose: () => void;
}) {
  const { notify } = useToast();
  const [remainingSeconds, setRemainingSeconds] = useState(30);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open || !plaintext) {
      setCopied(false);
      setRemainingSeconds(30);
      return;
    }
    const deadline = Date.now() + 30_000;
    setRemainingSeconds(30);
    setCopied(false);

    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemainingSeconds(remaining);
      if (remaining <= 0) {
        window.clearInterval(timer);
        onClose();
      }
    }, 500);

    return () => window.clearInterval(timer);
  }, [open, plaintext, onClose]);

  const handleCopy = async () => {
    if (!plaintext) return;
    const ok = await copySensitiveText(plaintext);
    if (ok) {
      setCopied(true);
      notify({
        message: `Credential copied. ${CLIPBOARD_EXPOSURE_WARNING}`,
        tone: 'neutral',
        durationMs: 7000,
      });
    } else {
      notify({
        message: 'Clipboard access failed. Copy the credential manually before closing.',
        tone: 'denied',
        durationMs: 5000,
      });
    }
  };

  return (
    <ModalDialog
      open={open && Boolean(plaintext)}
      title={title}
      closedBy="none"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className={styles.buttonSecondary}
            onClick={() => void handleCopy()}
          >
            Copy credential
          </button>
          <button type="button" className={styles.buttonPrimary} onClick={onClose}>
            I stored this key
          </button>
        </>
      }
    >
      <div className={styles.section}>
        <p className={styles.sectionDescription}>
          This plaintext value is returned once with Cache-Control no-store and cannot be retrieved
          again after this dialog closes.
        </p>

        {plaintext ? (
          <div className={styles.secretRevealBox}>
            <div className={styles.secretValueLine}>
              <span className={styles.label}>{label}</span>
              <span className={styles.secretTimer}>Auto-clears in {remainingSeconds}s</span>
            </div>
            <code className={styles.secretValueCode}>{plaintext}</code>
            <p className={styles.clipboardWarning}>
              {copied
                ? CLIPBOARD_EXPOSURE_WARNING
                : 'Copying places the plaintext key on your system clipboard.'}
            </p>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/**
 * Shared hook that binds a state map of revealed secrets to 30s auto-clear,
 * unmount cleanup, and ApiClient cache invalidation (401 / logout).
 */
export function useEphemeralSecrets() {
  const { api } = useAuth();
  const [revealed, setRevealed] = useState<Map<string, EphemeralSecretEntry>>(() => new Map());

  const clearAll = useCallback(() => {
    setRevealed((prev) => (prev.size === 0 ? prev : new Map()));
  }, []);

  const clearKey = useCallback((key: string) => {
    setRevealed((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const revealEntries = useCallback((entries: Record<string, string>) => {
    const nowMs = Date.now();
    setRevealed((prev) => {
      const next = new Map(prev);
      for (const [key, value] of Object.entries(entries)) {
        next.set(key, {
          key,
          value,
          revealedAtMs: nowMs,
          expiresAtMs: nowMs + 30_000,
        });
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const unsubscribe = api.registerCacheInvalidator(clearAll);
    return () => {
      unsubscribe();
      clearAll();
    };
  }, [api, clearAll]);

  return {
    revealed,
    revealEntries,
    clearKey,
    clearAll,
  };
}
