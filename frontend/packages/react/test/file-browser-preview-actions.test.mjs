import { createElement } from 'react';
import { afterEach } from 'node:test';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { notificationError } from './helpers/feedback-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  act,
  mount,
  ok,
  settle,
  click,
  button,
  uri,
  parent,
  fixture,
  tree,
  dialog,
  openDelete,
  failure,
} from './helpers/preview-actions-dom.mjs';

test('native deletion confirms the selected file, prevents duplicate requests and refreshes after success', async () => {
  let resolve;
  const fetch = fixture(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const selected = [];
  const view = await mount(
    tree(fetch, {
      onUriChange: (next) => selected.push(next),
    }),
  );
  try {
    await openDelete();
    assert.match(dialog().textContent, /guide\.md/);
    assert.equal(
      fetch.calls.filter((call) => call.path === '/api/v1/fs').length,
      0,
    );
    await click(button('Delete', dialog()));
    assert.equal(button('Delete', dialog()).disabled, true);
    await click(button('Delete', dialog()));
    const writes = fetch.calls.filter((call) => call.path === '/api/v1/fs');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].init.method, 'DELETE');
    assert.deepEqual(writes[0].query, { uri, wait: 'true' });
    await act(async () => resolve(await ok({ uri })));
    await settle();
    assert.equal(selected.at(-1), parent);
    assert.ok(
      fetch.calls.filter((call) => call.path.endsWith('/fs/ls')).length > 1,
    );
    assert.ok(!dialog() || dialog().getAttribute('aria-hidden') === 'true');
  } finally {
    await view.unmount();
  }
});

test('deletion failure retains the confirmation, supports retry and preserves it across language changes', async () => {
  let fail = true;
  const fetch = fixture(() =>
    fail ? Promise.resolve(failure()) : ok({ uri }),
  );
  const props = {};
  const view = await mount(tree(fetch, props));
  try {
    await openDelete();
    const reads = fetch.calls.length;
    await act(() => getI18n().changeLanguage('zh'));
    await view.render(tree(fetch, { ...props, locale: 'zh-CN' }));
    assert.match(dialog().textContent, /删除文档？/);
    assert.equal(fetch.calls.length, reads);
    await click(button('删除', dialog()));
    assert.match(notificationError().textContent, /Try again/);
    assert.equal(button('删除', dialog()).disabled, false);
    assert.equal(
      view.container.querySelector('button[aria-label="编辑"]') !== null,
      true,
    );
    fail = false;
    await click(button('删除', dialog()));
    await settle();
    assert.equal(
      Boolean(document.querySelector('.ov-file-browser-delete[role="alert"]')),
      false,
    );
    assert.equal(
      fetch.calls.filter((call) => call.path === '/api/v1/fs').length,
      2,
    );
  } finally {
    await view.unmount();
  }
});

test('visibility, readOnly and ACL manage permission gate native deletion and custom contexts', async () => {
  const fetch = fixture(() => ok({ uri }), 'write');
  let context;
  const slots = {
    actions: (value) => {
      context = value;
      return null;
    },
  };
  const view = await mount(tree(fetch, { previewSlots: slots }));
  try {
    assert.equal(context.canDelete, true);
    await act(async () => context.deleteFile());
    assert.ok(dialog());
    await view.render(tree(fetch, { readOnly: true, previewSlots: slots }));
    assert.equal(context.canDelete, false);
    await act(async () => context.deleteFile());
    assert.ok(!dialog() || dialog().classList.contains('zoomModal-exit'));
    await view.render(tree(fetch, { acl: true, previewSlots: slots }));
    assert.equal(context.canDelete, false);
    await view.render(
      tree(fetch, {
        previewActions: { excludedActions: ['delete', 'edit'] },
        previewSlots: slots,
      }),
    );
    assert.equal(context.canDelete, true); // Flags hide defaults; readOnly and ACL govern capabilities.
    assert.equal(context.canEdit, true); // Visibility does not revoke the capability of a custom toolbar.
    assert.equal(
      fetch.calls.filter((call) => call.path === '/api/v1/fs').length,
      0,
    );
  } finally {
    await view.unmount();
  }
});

afterEach(() => initI18n('en'));

test('a stable preview actions component keeps its draft when surrounding options change', async () => {
  const fetch = fixture(() => ok({ uri }), 'write');
  function Actions() {
    return createElement('input', { 'data-slot-draft': true });
  }
  const render = (readOnly) =>
    tree(fetch, { readOnly, previewSlots: { actions: Actions } });
  const view = await mount(render(false));
  try {
    const input = () => view.container.querySelector('[data-slot-draft]');
    const original = input();
    assert.ok(original);
    original.value = 'pending';
    await view.render(render(true));
    assert.equal(input(), original);
    assert.equal(input().value, 'pending');
  } finally {
    await view.unmount();
  }
});
