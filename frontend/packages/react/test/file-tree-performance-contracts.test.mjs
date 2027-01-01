import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount, settle } from './helpers/module-dom.mjs';
import {
  FILE_TREE_ROW_ATTRIBUTE,
  FileTree,
} from '@openviking/react/components/file-tree';
import { ContextPicker } from './helpers/internal-hooks.mjs';

globalThis.MutationObserver = window.MutationObserver;

function makeRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'entry',
    id: `row-${index}`,
    uri: `viking://resources/dir/file-${index}.md`,
    name: `file-${index}.md`,
    type: index === 0 ? 'directory' : 'file',
    depth: index === 0 ? 0 : 1,
    expanded: index === 0 ? true : undefined,
    hasChildren: index === 0 ? true : undefined,
    selectable: true,
  }));
}

test('FileTree selection change only rerenders affected rows even with inline slots object', async () => {
  const rows = makeRows(24);
  const renders = new Map();
  function CountTrailing({ row }) {
    renders.set(row.id, (renders.get(row.id) ?? 0) + 1);
    return h('span', null, 'tag');
  }

  const tree = await mount(
    h(FileTree, {
      rows,
      selectedKey: 'row-1',
      slots: { rowTrailing: CountTrailing },
    }),
  );
  try {
    assert.equal(renders.size, 24);
    renders.clear();

    await tree.render(
      h(FileTree, {
        rows,
        selectedKey: 'row-2',
        slots: { rowTrailing: CountTrailing },
      }),
    );

    assert.deepEqual([...renders.keys()].sort(), ['row-1', 'row-2']);
    assert.equal(renders.get('row-1'), 1);
    assert.equal(renders.get('row-2'), 1);
  } finally {
    await tree.unmount();
  }
});

test('FileTree selectedKeys overrides selectedKey and isolates per-row rerenders', async () => {
  const rows = makeRows(12);
  const renders = new Map();
  function CountTrailing({ row }) {
    renders.set(row.id, (renders.get(row.id) ?? 0) + 1);
    return h('span', null, 'tag');
  }

  const tree = await mount(
    h(FileTree, {
      rows,
      selectedKey: 'row-1',
      selectedKeys: [],
      slots: { rowTrailing: CountTrailing },
    }),
  );
  try {
    const first = tree.container.querySelector(
      `[${FILE_TREE_ROW_ATTRIBUTE}="row-1"]`,
    );
    assert.equal(first.getAttribute('aria-selected'), 'false');

    renders.clear();
    await tree.render(
      h(FileTree, {
        rows,
        selectedKey: 'row-1',
        selectedKeys: ['row-3'],
        slots: { rowTrailing: CountTrailing },
      }),
    );
    assert.deepEqual([...renders.keys()], ['row-3']);
    const third = tree.container.querySelector(
      `[${FILE_TREE_ROW_ATTRIBUTE}="row-3"]`,
    );
    assert.equal(third.getAttribute('aria-selected'), 'true');
  } finally {
    await tree.unmount();
  }
});

test('FileTree switches cleanly between async operations.select and sync onRowSelect', async () => {
  const rows = makeRows(2);
  const calls = [];
  const tree = await mount(
    h(FileTree, {
      rows,
      operations: {
        select: async (row) => {
          calls.push(['async', row.id]);
        },
      },
      onRowSelect: (row) => calls.push(['notify', row.id]),
    }),
  );
  try {
    const item = tree.container.querySelector(
      `[${FILE_TREE_ROW_ATTRIBUTE}="row-1"]`,
    );
    await act(() => item.click());
    await settle();
    assert.deepEqual(calls, [
      ['async', 'row-1'],
      ['notify', 'row-1'],
    ]);

    calls.length = 0;
    await tree.render(
      h(FileTree, {
        rows,
        onRowSelect: (row) => calls.push(['sync', row.id]),
      }),
    );
    await act(() => item.click());
    await settle();
    assert.deepEqual(calls, [['sync', 'row-1']]);
  } finally {
    await tree.unmount();
  }
});

test('ContextPicker multiple selection only rerenders toggled row slot', async () => {
  const rows = makeRows(15);
  const trailingRenders = new Map();
  function CustomTrailing({ row }) {
    trailingRenders.set(row.id, (trailingRenders.get(row.id) ?? 0) + 1);
    return h('span', null, 'x');
  }
  const value1 = [{ uri: rows[1].uri, name: rows[1].name, type: rows[1].type }];
  const value2 = [
    ...value1,
    { uri: rows[2].uri, name: rows[2].name, type: rows[2].type },
  ];

  const view = await mount(
    h(ContextPicker, {
      open: true,
      multiple: true,
      rows,
      value: value1,
      onChange: () => {},
      onCancel: () => {},
      slots: { rowTrailing: CustomTrailing },
    }),
  );
  try {
    assert.equal(trailingRenders.size, 15);
    trailingRenders.clear();
    await view.render(
      h(ContextPicker, {
        open: true,
        multiple: true,
        rows,
        value: value2,
        onChange: () => {},
        onCancel: () => {},
        slots: { rowTrailing: CustomTrailing },
      }),
    );
    assert.deepEqual([...trailingRenders.keys()], ['row-2']);
  } finally {
    await view.unmount();
  }
});
