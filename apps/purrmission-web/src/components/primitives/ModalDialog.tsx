import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import type { DialogClosedBy } from '../../types/web-platform.d.ts';
import { registerOpenModal } from './modalState.js';
import styles from './ModalDialog.module.css';

export interface ModalDialogProps {
  open: boolean;
  title: string;
  closedBy?: DialogClosedBy;
  onClose: (returnValue: string) => void;
  onCancel?: (event: Event) => void;
  children: ReactNode;
  footer?: ReactNode;
  closeLabel?: string;
  showCloseButton?: boolean;
}

function isPointerOutsideDialog(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export function ModalDialog({
  open,
  title,
  closedBy = 'closerequest',
  onClose,
  onCancel,
  children,
  footer,
  closeLabel = 'Close dialog',
  showCloseButton = true,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const releaseModalRef = useRef<(() => void) | null>(null);
  const explicitCloseRequestedRef = useRef(false);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  const onCancelRef = useRef(onCancel);

  onCloseRef.current = onClose;
  onCancelRef.current = onCancel;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      releaseModalRef.current = registerOpenModal();
    } else if (!open && dialog.open) {
      dialog.close('');
    }
  }, [open]);

  useEffect(() => {
    return () => {
      releaseModalRef.current?.();
      releaseModalRef.current = null;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      const result = dialog.returnValue;
      // Mandatory reset: prevent stale returnValue from leaking across Esc/light-dismiss cycles.
      dialog.returnValue = '';
      releaseModalRef.current?.();
      releaseModalRef.current = null;
      onCloseRef.current(result);
    };

    const handleCancel = (event: Event) => {
      onCancelRef.current?.(event);
      // Only emulate closedby="none" on Esc for browsers lacking native HTMLDialogElement.closedBy,
      // and never block an explicit Close button request unless onCancel prevented it.
      const nativeClosedBySupported =
        typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
      if (closedBy === 'none' && !nativeClosedBySupported && !explicitCloseRequestedRef.current) {
        event.preventDefault();
      }
    };

    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('cancel', handleCancel);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('cancel', handleCancel);
    };
  }, [closedBy]);

  // Progressive fallback for closedby="any" on browsers without native HTMLDialogElement.closedBy.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || closedBy !== 'any') return;
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }

    let pressedOutside = false;
    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isPointerOutsideDialog(event, dialog);
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isPointerOutsideDialog(event, dialog) && dialog.open) {
        dialog.close('');
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
    };
  }, [closedBy]);

  const handleExplicitClose = () => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.open) return;
    if (closedBy === 'none') {
      if (typeof dialog.requestClose === 'function') {
        explicitCloseRequestedRef.current = true;
        try {
          dialog.requestClose('cancel');
        } finally {
          explicitCloseRequestedRef.current = false;
        }
        return;
      }
      if (onCancelRef.current) {
        const cancelEvent = new Event('cancel', { cancelable: true });
        onCancelRef.current(cancelEvent);
        if (cancelEvent.defaultPrevented) {
          return;
        }
      }
    }
    dialog.close('cancel');
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      data-primitive="modal"
      closedby={closedBy}
      aria-labelledby={titleId}
    >
      <div className={styles.header}>
        <h1 id={titleId} className={styles.title}>
          {title}
        </h1>
        {showCloseButton ? (
          <button
            type="button"
            className={styles.closeButton}
            aria-label={closeLabel}
            onClick={handleExplicitClose}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        ) : null}
      </div>

      <div className={styles.body}>{children}</div>

      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </dialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  closedBy?: DialogClosedBy;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  closedBy = 'closerequest',
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps) {
  const handleClose = (returnValue: string) => {
    if (returnValue === 'confirm') {
      onConfirm();
    } else {
      onCancel();
    }
  };

  return (
    <ModalDialog
      open={open}
      title={title}
      closedBy={closedBy}
      onClose={handleClose}
      footer={
        <form method="dialog" style={{ display: 'contents' }}>
          {/* Destructive confirms place autofocus on the safe Cancel action. */}
          <button
            type="submit"
            value="cancel"
            className={styles.buttonSecondary}
            autoFocus={destructive}
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            value="confirm"
            className={destructive ? styles.buttonDestructive : styles.buttonPrimary}
            autoFocus={!destructive}
          >
            {confirmLabel}
          </button>
        </form>
      }
    >
      <p className={styles.description}>{description}</p>
      {children}
    </ModalDialog>
  );
}
