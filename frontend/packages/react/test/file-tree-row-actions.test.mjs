import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount, settle } from './helpers/module-dom.mjs';
import { FileTree } from '@openviking/react/components/file-tree';

globalThis.MutationObserver = window.MutationObserver;

const click = async (button) => {
  await act(() => button.click());
  await settle();
};

test('row selection and async pagination leave empty folders collapsed', async () => {
  const row = {
    id: 'empty',
    type: 'directory',
    name: 'empty',
    kind: 'entry',
    uri: 'viking://resources/empty',
    hasChildren: false,
    depth: 0,
  };
  const clicks = [];
  const view = await mount(
    h(FileTree, {
      rows: [row, { id: 'more', kind: 'load-more', depth: 0 }],
      onRowSelect: (item) => clicks.push(item.id),
      onToggleExpand: () => clicks.push('expand'),
      operations: {
        loadMore: async (item) => {
          clicks.push(item.id);
        },
      },
    }),
  );
  try {
    for (const selector of ['[role="treeitem"]', '.ov-file-tree__action']) {
      await click(view.container.querySelector(selector));
    }
    const item = view.container.querySelector('[role="treeitem"]');
    await act(() =>
      item.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
        }),
      ),
    );
    assert.deepEqual(clicks, ['empty', 'more']);
  } finally {
    await view.unmount();
  }
});

test('expiry text stays visible and a host action is independent of row selection', async () => {
  const row = {
    kind: 'entry',
    id: 'a',
    depth: 0,
    uri: 'viking://resources/a',
    type: 'file',
    name: 'a',
    expiresAt: '2030-08-12',
  };
  const events = [];
  const view = await mount(
    h(FileTree, {
      rows: [row],
      onRowSelect: (entry) => events.push(['select', entry.uri]),
      slots: {
        rowTrailing: ({ row: entry }) =>
          h(
            'button',
            {
              type: 'button',
              onClick(event) {
                event.stopPropagation();
                events.push(['manage', entry.uri]);
              },
            },
            'Manage',
          ),
      },
    }),
  );
  try {
    const item = view.container.querySelector('[role="treeitem"]');
    assert.ok(item.textContent.includes(row.expiresAt));
    const button = [...item.querySelectorAll('button')].find(
      (e) => e.textContent === 'Manage',
    );
    assert.ok(button);
    await click(button);
    await click(item);
    assert.deepEqual(events, [
      ['manage', row.uri],
      ['select', row.uri],
    ]);

    events.length = 0;
    button.focus();
    for (const key of ['Enter', ' ']) {
      const event = new window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        button.dispatchEvent(event);
      });
      assert.equal(event.defaultPrevented, false);
    }
    assert.deepEqual(events, []);
  } finally {
    await view.unmount();
  }
});

test('failed page loads release the row for retry and suppress concurrent activation', async () => {
  const row = { id: 'more', kind: 'load-more', depth: 0 };
  const first = Promise.withResolvers();
  let calls = 0;
  const view = await mount(
    h(FileTree, {
      rows: [row],
      operations: {
        loadMore: (item) => {
          assert.equal(item.id, row.id);
          calls++;
          return calls === 1 ? first.promise : Promise.resolve();
        },
      },
    }),
  );
  try {
    const button = view.container.querySelector('.ov-file-tree__action');
    await click(button);
    await click(button);
    assert.equal(calls, 1);
    await act(async () => first.reject(new Error('offline')));
    await click(button);
    assert.equal(calls, 2);
  } finally {
    await view.unmount();
  }
});
