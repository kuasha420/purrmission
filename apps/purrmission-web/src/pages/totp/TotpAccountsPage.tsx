import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link } from 'react-router';
import { isApiError } from '../../api/client.js';
import {
  createPersonalTotpAccount,
  formatTimestamp,
  listPersonalTotpAccounts,
  parseOtpauthUriInput,
} from '../../api/vault.api.js';
import type { PersonalTOTPMetadataDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { ResponsiveTable } from '../../components/primitives/ResponsiveTable.js';
import type { ResponsiveTableColumn } from '../../components/primitives/ResponsiveTable.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import shared from '../vaultShared.module.css';
import styles from './totp.module.css';

export function TotpAccountsPage() {
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [accounts, setAccounts] = useState<readonly PersonalTOTPMetadataDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [filterInput, setFilterInput] = useState('');
  const [activeFilter, setActiveFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Create Personal TOTP modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [otpauthUri, setOtpauthUri] = useState('');
  const [accountName, setAccountName] = useState('');
  const [issuer, setIssuer] = useState('');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [backupKey, setBackupKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [dirtyWarning, setDirtyWarning] = useState(false);

  const isFormDirty =
    otpauthUri.trim().length > 0 ||
    accountName.trim().length > 0 ||
    issuer.trim().length > 0 ||
    secret.trim().length > 0 ||
    backupKey.trim().length > 0;

  const resetCreateForm = useCallback(() => {
    setOtpauthUri('');
    setAccountName('');
    setIssuer('');
    setSecret('');
    setShowSecret(false);
    setBackupKey('');
    setFormError(null);
    setDirtyWarning(false);
  }, []);

  const loadAccounts = useCallback(
    async (cursor?: string, filter?: string, signal?: AbortSignal) => {
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setErrorMessage(null);

      try {
        const page = await listPersonalTotpAccounts(api, { limit: 50, cursor, filter }, signal);
        setAccounts((prev) => (cursor ? [...prev, ...page.items] : page.items));
        setNextCursor(page.nextCursor);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setErrorMessage(
          isApiError(error) ? error.message : 'Unable to load personal TOTP accounts.'
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAccounts(undefined, activeFilter, controller.signal);
    return () => controller.abort();
  }, [loadAccounts, activeFilter]);

  // Wipe secret input values on 401/logout or unmount.
  useEffect(() => {
    const unregister = api.registerCacheInvalidator(() => {
      resetCreateForm();
      setAccounts([]);
      setNextCursor(null);
    });
    return () => {
      unregister();
    };
  }, [api, resetCreateForm]);

  const handleFilterSubmit = (event: FormEvent) => {
    event.preventDefault();
    setActiveFilter(filterInput.trim());
  };

  const handleOtpauthUriChange = (value: string) => {
    setOtpauthUri(value);
    setDirtyWarning(false);
    const parsed = parseOtpauthUriInput(value);
    if (parsed) {
      setAccountName(parsed.accountName);
      setIssuer(parsed.issuer);
      setSecret(parsed.secret);
      setFormError(null);
    }
  };

  const handleCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const cleanedName = accountName.trim();
    const cleanedSecret = secret.replace(/\s+/g, '');
    if (!cleanedName) {
      setFormError('Account name is required.');
      return;
    }
    if (!/^[A-Z2-7]+=*$/i.test(cleanedSecret)) {
      setFormError('Secret must be a valid Base32 string (letters A to Z and digits 2 to 7).');
      return;
    }

    setSubmitting(true);
    try {
      const created = await createPersonalTotpAccount(api, {
        accountName: cleanedName,
        secret: cleanedSecret,
        issuer: issuer.trim() || undefined,
        backupKey: backupKey.trim() || undefined,
      });
      resetCreateForm();
      setCreateOpen(false);
      setAccounts((prev) => [created, ...prev]);
      notify({
        message: `Added personal TOTP account "${created.accountName}".`,
        tone: 'approved',
        durationMs: 4500,
      });
    } catch (error: unknown) {
      setFormError(isApiError(error) ? error.message : 'Unable to create personal TOTP account.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleNavigate = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigateWithTransition(to);
  };

  const columns: readonly ResponsiveTableColumn<PersonalTOTPMetadataDTO>[] = [
    {
      id: 'accountName',
      header: 'Account',
      render: (row) => (
        <Link
          to={`/totp/${encodeURIComponent(row.id)}`}
          className={shared.actionLink}
          onClick={(event) => handleNavigate(event, `/totp/${encodeURIComponent(row.id)}`)}
        >
          {row.accountName}
        </Link>
      ),
    },
    {
      id: 'issuer',
      header: 'Issuer',
      render: (row) => row.issuer ?? 'Not specified',
    },
    {
      id: 'accountId',
      header: 'Account ID',
      mono: true,
      render: (row) => row.id,
    },
    {
      id: 'updatedAt',
      header: 'Updated',
      render: (row) => <span className={shared.tabular}>{formatTimestamp(row.updatedAt)}</span>,
    },
    {
      id: 'actions',
      header: 'Action',
      align: 'end',
      render: (row) => (
        <div className={shared.tableActions}>
          <Link
            to={`/totp/${encodeURIComponent(row.id)}`}
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={(event) => handleNavigate(event, `/totp/${encodeURIComponent(row.id)}`)}
          >
            Open
          </Link>
        </div>
      ),
    },
  ];

  return (
    <section className={shared.view}>
      <div className={shared.header}>
        <div className={shared.headerCopy}>
          <h1 tabIndex={-1} data-view-heading className={shared.heading}>
            Personal TOTP
          </h1>
          <p className={shared.summary}>
            Manage the two-factor authenticator accounts stored under your personal Discord custody.
          </p>
        </div>

        <div className={shared.headerActions}>
          <button
            type="button"
            className={shared.buttonPrimary}
            onClick={() => {
              resetCreateForm();
              setCreateOpen(true);
            }}
          >
            Add personal TOTP
          </button>
        </div>
      </div>

      <div className={styles.custodyComparison} aria-label="Personal custody and resource linking">
        <div className={styles.custodyColumn}>
          <h2 className={styles.custodyTitle}>Personal custody</h2>
          <p className={styles.custodyBody}>
            Only accounts owned by your Discord identity appear here. There is no global shared
            authenticator catalog, and backup recovery keys remain exclusively under your personal
            custody.
          </p>
        </div>
        <div className={styles.custodyColumn}>
          <h2 className={styles.custodyTitle}>Resource links</h2>
          <p className={styles.custodyBody}>
            Linking a personal account to a protected resource requires a one-time link consent
            issued from the account detail view. Linking never transfers custody, account edits, or
            recovery key access.
          </p>
        </div>
      </div>

      <form className={styles.filterToolbar} onSubmit={handleFilterSubmit}>
        <div className={styles.filterField}>
          <label htmlFor="totp-filter" className={shared.label}>
            Filter accounts
          </label>
          <input
            id="totp-filter"
            type="search"
            className={shared.input}
            placeholder="Filter by account name or issuer"
            value={filterInput}
            onChange={(event) => setFilterInput(event.target.value)}
          />
        </div>
        <button type="submit" className={shared.buttonSecondary}>
          Apply filter
        </button>
        {activeFilter ? (
          <button
            type="button"
            className={shared.buttonGhost}
            onClick={() => {
              setFilterInput('');
              setActiveFilter('');
            }}
          >
            Clear
          </button>
        ) : null}
      </form>

      {errorMessage ? (
        <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={`${shared.buttonSecondary} ${shared.buttonCompact}`}
            onClick={() => void loadAccounts(undefined, activeFilter)}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className={shared.loadingState}>Loading personal TOTP accounts...</p>
      ) : (
        <>
          <ResponsiveTable
            caption="Actor-owned personal TOTP accounts"
            hideCaption
            columns={columns}
            rows={accounts}
            getRowKey={(row) => row.id}
            emptyMessage={
              activeFilter
                ? 'No personal TOTP accounts match the current filter.'
                : 'No personal TOTP accounts stored yet.'
            }
          />

          {nextCursor ? (
            <div className={shared.paginationRow}>
              <button
                type="button"
                className={shared.buttonSecondary}
                disabled={loadingMore}
                onClick={() => void loadAccounts(nextCursor, activeFilter)}
              >
                {loadingMore ? 'Loading more...' : 'Load more accounts'}
              </button>
            </div>
          ) : null}
        </>
      )}

      <ModalDialog
        open={createOpen}
        title="Add personal TOTP account"
        closedBy={isFormDirty ? 'none' : 'closerequest'}
        onCancel={(event) => {
          if (isFormDirty) {
            event.preventDefault();
            setDirtyWarning(true);
          }
        }}
        onClose={() => {
          resetCreateForm();
          setCreateOpen(false);
        }}
        footer={
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={submitting}
              onClick={() => {
                resetCreateForm();
                setCreateOpen(false);
              }}
            >
              {isFormDirty ? 'Discard changes' : 'Cancel'}
            </button>
            <button
              type="submit"
              form="create-personal-totp-form"
              className={shared.buttonPrimary}
              disabled={submitting}
            >
              {submitting ? 'Saving...' : 'Save account'}
            </button>
          </>
        }
      >
        <form id="create-personal-totp-form" className={shared.form} onSubmit={handleCreateSubmit}>
          <p className={shared.hint}>
            Secrets are encrypted at rest and never returned in account lists. You can paste an
            otpauth URI to prefill fields, or enter the Base32 secret directly.
          </p>

          <div className={shared.field}>
            <label htmlFor="totp-uri-input" className={shared.label}>
              Import otpauth URI (optional)
            </label>
            <input
              id="totp-uri-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              className={`${shared.input} ${shared.mono}`}
              placeholder="otpauth://totp/Issuer:account?secret=..."
              value={otpauthUri}
              onChange={(event) => handleOtpauthUriChange(event.target.value)}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="totp-account-name" className={shared.label}>
              Account name
            </label>
            <input
              id="totp-account-name"
              type="text"
              required
              autoComplete="off"
              className={shared.input}
              placeholder="GitHub (ops@example.com)"
              value={accountName}
              onChange={(event) => {
                setAccountName(event.target.value);
                setDirtyWarning(false);
              }}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="totp-issuer" className={shared.label}>
              Issuer (optional)
            </label>
            <input
              id="totp-issuer"
              type="text"
              autoComplete="off"
              className={shared.input}
              placeholder="GitHub"
              value={issuer}
              onChange={(event) => {
                setIssuer(event.target.value);
                setDirtyWarning(false);
              }}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="totp-secret" className={shared.label}>
              Base32 secret
            </label>
            <div className={styles.secretFieldRow}>
              <input
                id="totp-secret"
                type={showSecret ? 'text' : 'password'}
                required
                autoComplete="off"
                spellCheck={false}
                className={`${shared.input} ${shared.mono}`}
                placeholder="JBSWY3DPEHPK3PXP"
                value={secret}
                onChange={(event) => {
                  setSecret(event.target.value);
                  setDirtyWarning(false);
                }}
              />
              <button
                type="button"
                className={shared.buttonSecondary}
                onClick={() => setShowSecret((prev) => !prev)}
              >
                {showSecret ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          <div className={shared.field}>
            <label htmlFor="totp-backup-key" className={shared.label}>
              Recovery key (optional)
            </label>
            <input
              id="totp-backup-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className={`${shared.input} ${shared.mono}`}
              placeholder="Optional backup recovery code"
              value={backupKey}
              onChange={(event) => {
                setBackupKey(event.target.value);
                setDirtyWarning(false);
              }}
            />
          </div>

          {formError ? (
            <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
              {formError}
            </div>
          ) : null}

          {dirtyWarning ? (
            <p className={shared.dirtyGuard} role="status">
              You have unsaved authenticator input. Save the account or click Discard changes to
              close.
            </p>
          ) : null}
        </form>
      </ModalDialog>
    </section>
  );
}
