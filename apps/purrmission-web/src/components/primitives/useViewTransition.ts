import { useCallback } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate } from 'react-router';
import type { NavigateOptions, To } from 'react-router';

export interface ViewTransitionDocumentLike {
  startViewTransition?: (updateCallback: () => void | Promise<void>) => {
    finished: Promise<void>;
  };
  querySelector: (selector: string) => Element | null;
}

export interface ExecuteViewTransitionOptions {
  update: () => void;
  focusSelector?: string;
  doc?: ViewTransitionDocumentLike;
  prefersReducedMotion?: boolean;
}

const DEFAULT_HEADING_SELECTOR = '[data-view-heading], main h1';

export function routeFocusToHeading(
  doc: Pick<ViewTransitionDocumentLike, 'querySelector'>,
  focusSelector = DEFAULT_HEADING_SELECTOR
): boolean {
  const target = doc.querySelector(focusSelector);
  if (!target || typeof (target as HTMLElement).focus !== 'function') {
    return false;
  }
  const heading = target as HTMLElement;
  if (!heading.hasAttribute('tabindex')) {
    heading.setAttribute('tabindex', '-1');
  }
  heading.focus();
  return true;
}

export function prefersReducedMotionEnabled(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function executeViewTransition({
  update,
  focusSelector = DEFAULT_HEADING_SELECTOR,
  doc = typeof document !== 'undefined' ? document : undefined,
  prefersReducedMotion = prefersReducedMotionEnabled(),
}: ExecuteViewTransitionOptions): Promise<void> {
  if (!doc || prefersReducedMotion || typeof doc.startViewTransition !== 'function') {
    update();
    if (doc) {
      routeFocusToHeading(doc, focusSelector);
    }
    return Promise.resolve();
  }

  const transition = doc.startViewTransition(() => {
    update();
  });

  return transition.finished.then(
    () => {
      routeFocusToHeading(doc, focusSelector);
    },
    () => {
      routeFocusToHeading(doc, focusSelector);
    }
  );
}

export interface UseViewTransitionResult {
  isSupported: boolean;
  runViewTransition: (update: () => void, focusSelector?: string) => Promise<void>;
  navigateWithTransition: (
    to: To,
    options?: NavigateOptions & { focusSelector?: string }
  ) => Promise<void>;
}

export function useViewTransition(): UseViewTransitionResult {
  const navigate = useNavigate();
  const isSupported =
    typeof document !== 'undefined' && typeof document.startViewTransition === 'function';

  const runViewTransition = useCallback((update: () => void, focusSelector?: string) => {
    return executeViewTransition({
      update: () => {
        flushSync(update);
      },
      focusSelector,
    });
  }, []);

  const navigateWithTransition = useCallback(
    (to: To, options?: NavigateOptions & { focusSelector?: string }) => {
      const { focusSelector, ...navigateOptions } = options ?? {};
      return executeViewTransition({
        update: () => {
          flushSync(() => {
            void navigate(to, navigateOptions);
          });
        },
        focusSelector,
      });
    },
    [navigate]
  );

  return {
    isSupported,
    runViewTransition,
    navigateWithTransition,
  };
}
