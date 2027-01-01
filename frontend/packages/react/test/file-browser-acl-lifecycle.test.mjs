import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred } from './helpers/module-dom.mjs';
import {
  act,
  button,
  click,
  fixture,
  initial,
  level,
  mount,
  ok,
  open,
  settle,
  tree,
  writes,
} from './helpers/acl-dom.mjs';

test('pending save rejects close and duplicate mutations until it finishes', async () => {
  const response = deferred();
  const fetch = fixture((call) =>
    call.path.endsWith('/acl') && call.init.method === 'PUT'
      ? response.promise
      : undefined,
  );
  const view = await mount(tree(fetch));
  try {
    const tag = view.container.querySelector('.ov-file-browser-acl__tag');
    await click(tag);
    const details = document.getElementById(tag.getAttribute('aria-controls'));
    assert.equal(details?.getAttribute('role'), 'dialog');
    assert.ok(details.getAttribute('aria-label')?.trim());
    await click(details.querySelector('.ov-file-browser-acl__manage'));
    assert.ok(!details.isConnected);
    assert.ok(!tag.hasAttribute('aria-controls'));
    await level('group:research', 'Can edit');
    const close = document.querySelector(
      '.ov-file-browser-acl .arco-modal-close-icon button',
    );
    await click(close);
    await act(async () =>
      close.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    assert.ok(document.querySelector('.ov-file-browser-acl[role="dialog"]'));
    assert.equal(
      document.querySelector('button[aria-label^="user:bob:"]').disabled,
      true,
    );
    assert.equal(writes(fetch).length, 1);
    await act(async () => response.resolve(await ok(initial())));
    await settle();
    assert.equal(
      document.querySelector('button[aria-label^="user:bob:"]').disabled,
      false,
    );
  } finally {
    await view.unmount();
  }
});

test('account switch aborts a pending save and closes the modal', async () => {
  const response = deferred();
  const fetch = fixture((call) =>
    call.path.endsWith('/acl') && call.init.method === 'PUT'
      ? response.promise
      : undefined,
  );
  const view = await mount(tree(fetch));
  try {
    await open();
    await level('group:research', 'Can edit');
    const signal = writes(fetch)[0].init.signal;
    await view.render(tree(fetch, {}, { accountId: 'second' }));
    assert.equal(signal.aborted, true);
    assert.equal(
      document.querySelector('.ov-file-browser-acl[role="dialog"]'),
      null,
    );
    await act(async () => response.resolve(await ok(initial())));
    await settle();
    assert.equal(writes(fetch).length, 1);
  } finally {
    await view.unmount();
  }
});
