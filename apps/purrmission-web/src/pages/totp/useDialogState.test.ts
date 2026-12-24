import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { dialogReducer, useDialogState } from './useDialogState.js';

function DialogProbe({ initialOpen }: { initialOpen?: boolean }) {
  const [open, openDialog, closeDialog] = useDialogState(initialOpen);
  return createElement(
    'div',
    {
      'data-open': String(open),
      'data-has-open': String(typeof openDialog === 'function'),
      'data-has-close': String(typeof closeDialog === 'function'),
    },
    null
  );
}

describe('useDialogState and dialogReducer', () => {
  it('transitions cleanly between open and closed states', () => {
    assert.equal(dialogReducer(false, 'open'), true);
    assert.equal(dialogReducer(true, 'open'), true);
    assert.equal(dialogReducer(true, 'close'), false);
    assert.equal(dialogReducer(false, 'close'), false);
  });

  it('defaults to closed and respects explicit initialOpen in React render', () => {
    const defaultHtml = renderToStaticMarkup(createElement(DialogProbe));
    assert.match(defaultHtml, /data-open="false"/);
    assert.match(defaultHtml, /data-has-open="true"/);
    assert.match(defaultHtml, /data-has-close="true"/);

    const openHtml = renderToStaticMarkup(createElement(DialogProbe, { initialOpen: true }));
    assert.match(openHtml, /data-open="true"/);
  });
});
