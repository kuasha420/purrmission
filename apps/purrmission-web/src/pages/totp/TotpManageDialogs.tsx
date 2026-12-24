import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import { deletePersonalTotpAccount, updatePersonalTotpAccount } from '../../api/vault.api.js';
import type { PersonalTOTPMetadataDTO } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ConfirmDialog, ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import { useViewTransition } from '../../components/primitives/useViewTransition.js';
import shared from '../vaultShared.module.css';

export interface TotpManageDialogsProps {
  account: PersonalTOTPMetadataDTO | null;
  editOpen: boolean;
  onEditClose: () => void;
  onUpdated: (updated: PersonalTOTPMetadataDTO) => void;
  deleteOpen: boolean;
  onDeleteClose: () => void;
  onDeleted: () => void;
}

export function TotpManageDialogs({
  account,
  editOpen,
  onEditClose,
  onUpdated,
  deleteOpen,
  onDeleteClose,
  onDeleted,
}: TotpManageDialogsProps) {
  const { api } = useAuth();
  const { notify } = useToast();
  const { navigateWithTransition } = useViewTransition();

  const [editName, setEditName] = useState('');
  const [editIssuer, setEditIssuer] = useState('');
  const [editDirtyWarning, setEditDirtyWarning] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (editOpen && account) {
      setEditName(account.accountName);
      setEditIssuer(account.issuer ?? '');
    } else {
      setEditName('');
      setEditIssuer('');
    }
    setEditError(null);
    setEditDirtyWarning(false);
  }, [editOpen, account]);

  const isEditDirty =
    account !== null &&
    (editName.trim() !== account.accountName || editIssuer.trim() !== (account.issuer ?? ''));

  const handleCloseEdit = () => {
    setEditDirtyWarning(false);
    setEditError(null);
    onEditClose();
  };

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!account) return;
    setEditError(null);

    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError('Account name cannot be empty.');
      return;
    }

    setSavingEdit(true);
    try {
      const updated = await updatePersonalTotpAccount(api, account.id, {
        accountName: trimmedName,
        issuer: editIssuer.trim() ? editIssuer.trim() : null,
      });
      onUpdated(updated);
      handleCloseEdit();
      notify({
        message: `Updated "${updated.accountName}".`,
        tone: 'approved',
        durationMs: 4000,
      });
    } catch (error: unknown) {
      setEditError(isApiError(error) ? error.message : 'Unable to update TOTP account.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!account) return;
    setDeleting(true);
    try {
      await deletePersonalTotpAccount(api, account.id);
      onDeleted();
      onDeleteClose();
      notify({
        message: `Deleted personal TOTP account "${account.accountName}".`,
        tone: 'neutral',
        durationMs: 4500,
      });
      void navigateWithTransition('/totp');
    } catch (error: unknown) {
      onDeleteClose();
      notify({
        message: isApiError(error) ? error.message : 'Unable to delete TOTP account.',
        tone: 'denied',
        durationMs: 5000,
      });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <ModalDialog
        open={editOpen}
        title="Rename personal TOTP account"
        closedBy={isEditDirty ? 'none' : 'closerequest'}
        onCancel={(event) => {
          if (isEditDirty) {
            event.preventDefault();
            setEditDirtyWarning(true);
          }
        }}
        onClose={handleCloseEdit}
        footer={
          <>
            <button
              type="button"
              className={shared.buttonSecondary}
              disabled={savingEdit}
              onClick={handleCloseEdit}
            >
              {isEditDirty ? 'Discard changes' : 'Cancel'}
            </button>
            <button
              type="submit"
              form="edit-totp-form"
              className={shared.buttonPrimary}
              disabled={savingEdit}
            >
              {savingEdit ? 'Saving...' : 'Save changes'}
            </button>
          </>
        }
      >
        <form id="edit-totp-form" className={shared.form} onSubmit={handleSaveEdit}>
          <div className={shared.field}>
            <label htmlFor="edit-totp-name" className={shared.label}>
              Account name
            </label>
            <input
              id="edit-totp-name"
              type="text"
              required
              className={shared.input}
              value={editName}
              onChange={(event) => {
                setEditName(event.target.value);
                setEditDirtyWarning(false);
              }}
            />
          </div>

          <div className={shared.field}>
            <label htmlFor="edit-totp-issuer" className={shared.label}>
              Issuer (optional)
            </label>
            <input
              id="edit-totp-issuer"
              type="text"
              className={shared.input}
              value={editIssuer}
              onChange={(event) => {
                setEditIssuer(event.target.value);
                setEditDirtyWarning(false);
              }}
            />
          </div>

          {editError ? (
            <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
              {editError}
            </div>
          ) : null}

          {editDirtyWarning ? (
            <p className={shared.dirtyGuard} role="status">
              Save your changes or click Discard changes to close.
            </p>
          ) : null}
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={deleteOpen}
        title="Delete personal TOTP account"
        description={
          account
            ? `Delete "${account.accountName}" permanently? Any linked resource will lose access to this authenticator and this action cannot be undone.`
            : 'Delete this personal TOTP account permanently?'
        }
        confirmLabel={deleting ? 'Deleting...' : 'Delete account'}
        destructive
        onConfirm={() => void handleDeleteConfirm()}
        onCancel={onDeleteClose}
      />
    </>
  );
}
