import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { hasOpenModalDialog, subscribeModalState } from './modalState.js';
import styles from './ToastRegion.module.css';

export type ToastTone = 'neutral' | 'approved' | 'denied';

export interface ToastAction {
  label: string;
  onActivate: () => void;
}

export interface ToastInput {
  message: string;
  tone?: ToastTone;
  /** Optional auto-dismiss duration in ms. Omit or pass 0 for persistent until dismissed. */
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastRecord extends ToastInput {
  id: string;
  tone: ToastTone;
}

export interface ToastContextValue {
  notify: (input: ToastInput) => string;
  dismiss: (id: string) => void;
  clearAll: () => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

let toastCounter = 0;

function nextToastId(): string {
  toastCounter += 1;
  return `purrmission-toast-${toastCounter}`;
}

function announceToast(
  message: string,
  hasAction: boolean,
  setFallbackLive: (text: string) => void
) {
  const announcement = hasAction ? `${message} Actions available.` : message;
  if (typeof document !== 'undefined' && typeof document.ariaNotify === 'function') {
    document.ariaNotify(announcement, { priority: 'normal' });
    return;
  }
  // Reset briefly so identical consecutive announcements still trigger assertive live regions.
  setFallbackLive('');
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame(() => {
      setFallbackLive(announcement);
    });
  } else {
    setFallbackLive(announcement);
  }
}

interface ToastItemProps {
  toast: ToastRecord;
  stackIndex: number;
  onDismiss: (id: string, wasFocused: boolean) => void;
  registerCloseButton: (id: string, element: HTMLButtonElement | null) => void;
}

function ToastItem({ toast, stackIndex, onDismiss, registerCloseButton }: ToastItemProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const pausedRef = useRef(false);

  useEffect(() => {
    registerCloseButton(toast.id, closeButtonRef.current);
    return () => registerCloseButton(toast.id, null);
  }, [toast.id, registerCloseButton]);

  useEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    if (typeof el.showPopover === 'function') {
      try {
        if (!el.matches(':popover-open')) {
          el.showPopover();
        }
      } catch {
        // Ignore if element is already in top layer or detached.
      }
    }
    return () => {
      if (typeof el.hidePopover === 'function') {
        try {
          if (el.matches(':popover-open')) {
            el.hidePopover();
          }
        } catch {
          // Ignore if already hidden.
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!toast.durationMs || toast.durationMs <= 0) return;
    let remaining = toast.durationMs;
    let lastTick = Date.now();

    const interval = window.setInterval(() => {
      const now = Date.now();
      if (!pausedRef.current) {
        remaining -= now - lastTick;
      }
      lastTick = now;
      if (remaining <= 0) {
        window.clearInterval(interval);
        const isFocusedInside = popoverRef.current?.contains(document.activeElement) ?? false;
        onDismiss(toast.id, isFocusedInside);
      }
    }, 200);

    return () => window.clearInterval(interval);
  }, [toast.id, toast.durationMs, onDismiss]);

  const toneClass =
    toast.tone === 'approved'
      ? styles.toneApproved
      : toast.tone === 'denied'
        ? styles.toneDenied
        : styles.toneNeutral;

  const styleVars = {
    '--toast-offset': `${stackIndex * 5.25}rem`,
  } as CSSProperties;

  const handleCloseClick = () => {
    const isFocusedInside = popoverRef.current?.contains(document.activeElement) ?? false;
    onDismiss(toast.id, isFocusedInside);
  };

  return (
    <div
      ref={popoverRef}
      id={toast.id}
      popover="manual"
      data-primitive="toast"
      className={`${styles.toast} ${toneClass}`}
      style={styleVars}
      onFocus={() => {
        pausedRef.current = true;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          pausedRef.current = false;
        }
      }}
      onPointerEnter={() => {
        pausedRef.current = true;
      }}
      onPointerLeave={() => {
        pausedRef.current = false;
      }}
    >
      <div className={styles.content}>
        <p className={styles.message}>{toast.message}</p>
        {toast.action ? (
          <button
            type="button"
            className={styles.actionButton}
            onClick={() => {
              toast.action?.onActivate();
              onDismiss(toast.id, false);
            }}
          >
            {toast.action.label}
          </button>
        ) : null}
      </div>

      <button
        ref={closeButtonRef}
        type="button"
        className={styles.closeButton}
        popoverTarget={toast.id}
        popoverTargetAction="hide"
        aria-label="Close notification"
        onClick={handleCloseClick}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path
            d="M3 3L11 11M11 3L3 11"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [visibleToasts, setVisibleToasts] = useState<ToastRecord[]>([]);
  const [modalOpen, setModalOpen] = useState<boolean>(() => hasOpenModalDialog());
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');
  const queuedToastsRef = useRef<ToastRecord[]>([]);
  const closeButtonMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const priorFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    return subscribeModalState((isOpen) => {
      setModalOpen(isOpen);
    });
  }, []);

  // Flush queued notifications once all modal dialogs close.
  useEffect(() => {
    if (modalOpen || queuedToastsRef.current.length === 0) return;
    const queued = queuedToastsRef.current.splice(0);
    setVisibleToasts((prev) => [...prev, ...queued]);
    for (const item of queued) {
      announceToast(item.message, Boolean(item.action), setLiveAnnouncement);
    }
  }, [modalOpen]);

  const registerCloseButton = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) {
      closeButtonMapRef.current.set(id, element);
    } else {
      closeButtonMapRef.current.delete(id);
    }
  }, []);

  const notify = useCallback((input: ToastInput): string => {
    const record: ToastRecord = {
      id: nextToastId(),
      message: input.message,
      tone: input.tone ?? 'neutral',
      durationMs: input.durationMs,
      action: input.action,
    };

    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      priorFocusRef.current = document.activeElement;
    }

    if (hasOpenModalDialog()) {
      queuedToastsRef.current.push(record);
      return record.id;
    }

    setVisibleToasts((prev) => [...prev, record]);
    announceToast(record.message, Boolean(record.action), setLiveAnnouncement);
    return record.id;
  }, []);

  const dismiss = useCallback((id: string, wasFocused = false) => {
    setVisibleToasts((prev) => {
      const index = prev.findIndex((item) => item.id === id);
      const next = prev.filter((item) => item.id !== id);

      if (wasFocused) {
        const nextToast = next[index] ?? next[index - 1];
        if (nextToast) {
          window.requestAnimationFrame(() => {
            closeButtonMapRef.current.get(nextToast.id)?.focus();
          });
        } else if (priorFocusRef.current?.isConnected) {
          const target = priorFocusRef.current;
          window.requestAnimationFrame(() => {
            target.focus();
          });
        }
      }
      return next;
    });
    queuedToastsRef.current = queuedToastsRef.current.filter((item) => item.id !== id);
  }, []);

  const clearAll = useCallback(() => {
    queuedToastsRef.current = [];
    setVisibleToasts([]);
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({
      notify,
      dismiss: (id: string) => dismiss(id, false),
      clearAll,
    }),
    [notify, dismiss, clearAll]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastRegionView
        toasts={modalOpen ? [] : visibleToasts}
        liveAnnouncement={liveAnnouncement}
        onDismiss={dismiss}
        registerCloseButton={registerCloseButton}
      />
    </ToastContext.Provider>
  );
}

interface ToastRegionViewProps {
  toasts: ToastRecord[];
  liveAnnouncement: string;
  onDismiss: (id: string, wasFocused: boolean) => void;
  registerCloseButton: (id: string, element: HTMLButtonElement | null) => void;
}

export function ToastRegionView({
  toasts,
  liveAnnouncement,
  onDismiss,
  registerCloseButton,
}: ToastRegionViewProps) {
  return (
    <div role="region" aria-label="Notifications" className={styles.region}>
      {/* Always-mounted fallback live region for browsers without document.ariaNotify() */}
      {liveAnnouncement ? <p className="sr-only">Screen reader announcements</p> : null}
      <div aria-live="assertive" className="sr-only">
        {liveAnnouncement}
      </div>

      {toasts.map((toast, idx) => (
        <ToastItem
          key={toast.id}
          toast={toast}
          stackIndex={idx}
          onDismiss={onDismiss}
          registerCloseButton={registerCloseButton}
        />
      ))}
    </div>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used inside ToastProvider');
  }
  return ctx;
}
