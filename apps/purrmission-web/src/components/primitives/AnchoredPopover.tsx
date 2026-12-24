import { useId, useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import styles from './AnchoredPopover.module.css';

export interface AnchoredPopoverProps {
  triggerLabel: ReactNode;
  triggerAriaLabel?: string;
  triggerClassName?: string;
  align?: 'start' | 'end';
  side?: 'bottom' | 'top';
  label: string;
  children: (helpers: { close: () => void }) => ReactNode;
}

export function AnchoredPopover({
  triggerLabel,
  triggerAriaLabel,
  triggerClassName,
  align = 'end',
  side = 'bottom',
  label,
  children,
}: AnchoredPopoverProps) {
  const reactId = useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `popover-${safeId}`;
  const anchorName = `--anchor-${safeId}`;
  const popoverRef = useRef<HTMLDivElement>(null);

  const close = () => {
    const el = popoverRef.current;
    if (!el || typeof el.hidePopover !== 'function') return;
    try {
      if (el.matches(':popover-open')) {
        el.hidePopover();
      }
    } catch {
      // Ignore if already dismissed.
    }
  };

  const anchorStyle = {
    '--popover-anchor': anchorName,
  } as CSSProperties;

  return (
    <>
      <button
        type="button"
        popoverTarget={popoverId}
        popoverTargetAction="toggle"
        aria-label={triggerAriaLabel}
        className={triggerClassName ? `${styles.trigger} ${triggerClassName}` : styles.trigger}
        style={anchorStyle}
      >
        {triggerLabel}
      </button>

      <div
        ref={popoverRef}
        id={popoverId}
        popover="auto"
        data-primitive="popover"
        data-align={align}
        data-side={side}
        aria-label={label}
        className={styles.popover}
        style={anchorStyle}
      >
        <div className={styles.panel}>{children({ close })}</div>
      </div>
    </>
  );
}
