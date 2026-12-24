import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeViewTransition } from './useViewTransition.js';
import type { ViewTransitionDocumentLike } from './useViewTransition.js';

function createHeadingMock() {
  const attrs = new Map<string, string>();
  let focusCount = 0;
  return {
    element: {
      hasAttribute: (name: string) => attrs.has(name),
      setAttribute: (name: string, value: string) => {
        attrs.set(name, value);
      },
      focus: () => {
        focusCount += 1;
      },
    } as unknown as Element,
    getFocusCount: () => focusCount,
    getTabIndex: () => attrs.get('tabindex'),
  };
}

describe('executeViewTransition progressive enhancement and focus routing', () => {
  it('uses document.startViewTransition when supported and routes focus on finished', async () => {
    const heading = createHeadingMock();
    let updated = false;
    let transitionStarted = false;

    const doc: ViewTransitionDocumentLike = {
      startViewTransition: (cb) => {
        transitionStarted = true;
        cb();
        return { finished: Promise.resolve() };
      },
      querySelector: () => heading.element,
    };

    await executeViewTransition({
      doc,
      prefersReducedMotion: false,
      update: () => {
        updated = true;
      },
    });

    assert.equal(transitionStarted, true);
    assert.equal(updated, true);
    assert.equal(heading.getTabIndex(), '-1');
    assert.equal(heading.getFocusCount(), 1);
  });

  it('skips view transition animation when prefers-reduced-motion is enabled and still routes focus', async () => {
    const heading = createHeadingMock();
    let transitionStarted = false;
    let updated = false;

    const doc: ViewTransitionDocumentLike = {
      startViewTransition: (cb) => {
        transitionStarted = true;
        cb();
        return { finished: Promise.resolve() };
      },
      querySelector: () => heading.element,
    };

    await executeViewTransition({
      doc,
      prefersReducedMotion: true,
      update: () => {
        updated = true;
      },
    });

    assert.equal(transitionStarted, false);
    assert.equal(updated, true);
    assert.equal(heading.getFocusCount(), 1);
  });
});
