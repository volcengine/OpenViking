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

test('search reports success; refresh ignores repeats, recovers from rejection and supports retry', async () => {
  let fail;
  let executions = 0;
  let notifications = 0;
  let searches = 0;
  const props = {
    rows: [],
    operations: {
      search: async () => {},
      refresh: () => {
        executions++;
        return new Promise((_, reject) => {
          fail = reject;
        });
      },
    },
    onSearch: () => searches++,
    onRefresh: () => notifications++,
  };
  const view = await mount(h(FileTree, props));
  try {
    await click(view.container.querySelector('.ov-file-tree__search'));
    assert.equal(searches, 1);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    const button = view.container.querySelector('.ov-file-tree__refresh');
    await click(button);
    await click(button);
    assert.equal(executions, 1);
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    await act(() => fail(new Error('Simulated failure')));
    await settle();
    assert.equal(button.disabled, false);
    assert.equal(notifications, 0);
    await view.render(
      h(FileTree, {
        ...props,
        operations: {
          ...props.operations,
          refresh: async () => {
            executions++;
          },
        },
      }),
    );
    await click(button);
    assert.equal(executions, 2);
    assert.equal(notifications, 1);
    await view.render(h(FileTree, { ...props, refresh: { loading: true } }));
    await click(button);
    assert.equal(executions, 2);
    assert.equal(button.disabled, true);
  } finally {
    await view.unmount();
  }
});

test('refresh tooltip opens on focus and Escape dismisses it without moving focus', async () => {
  const view = await mount(
    h(FileTree, {
      rows: [],
      operations: { refresh: async () => {} },
      labels: { refresh: 'Reload directory' },
    }),
  );
  try {
    const button = view.container.querySelector('.ov-file-tree__refresh');
    await act(() => button.focus());
    await act(() => new Promise((resolve) => setTimeout(resolve, 340)));
    const tooltip = document.querySelector('[role="tooltip"]');
    assert.equal(tooltip?.textContent, 'Reload directory');
    assert.equal(button.getAttribute('aria-label'), 'Reload directory');
    assert.equal(
      button.getAttribute('aria-describedby'),
      null,
      'identical names are not announced twice',
    );
    await act(() =>
      button.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          keyCode: 27,
          bubbles: true,
        }),
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 130)));
    assert.equal(document.querySelector('[role="tooltip"]'), null);
    assert.equal(document.activeElement, button);
  } finally {
    await view.unmount();
  }
});

test('standalone actions work without operation stubs and an empty folder cannot expand', async () => {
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
      onSearch: (...args) => clicks.push('search', args.length),
      onRefresh: (...args) => clicks.push('refresh', args.length),
      onRowSelect: (item) => clicks.push(item.id),
      onToggleExpand: () => clicks.push('expand'),
      onLoadMore: (item) => clicks.push(item.id),
    }),
  );
  try {
    for (const selector of [
      '.ov-file-tree__search',
      '.ov-file-tree__refresh',
      '[role="treeitem"]',
      '.ov-file-tree__action',
    ]) {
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
    assert.deepEqual(clicks, ['search', 0, 'refresh', 0, 'empty', 'more']);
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
  } finally {
    await view.unmount();
  }
});
