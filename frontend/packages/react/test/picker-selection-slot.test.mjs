import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { ContextPicker } from '@openviking/react/components/context-picker';
import { mount } from './helpers/module-dom.mjs';

for (const cancel of ['Cancel selection', '取消选择']) {
  test(
    'a single selection slot controls visibility and cancel requires a handler: ' +
      cancel,
    async () => {
      const entry = {
        id: 'one',
        kind: 'entry',
        depth: 0,
        type: 'file',
        uri: 'viking://resources/a.md',
        name: 'a.md',
      };
      const render = (props) =>
        h(ContextPicker, {
          open: true,
          rows: [entry],
          value: [entry],
          autoRevealDisabled: true,
          labels: { cancel },
          ...props,
        });
      const view = await mount(render({}));
      const dialog = () =>
        document.querySelector('.ov-context-picker[role="dialog"]');
      const button = () =>
        [...dialog().querySelectorAll('button')].find(
          (node) => node.textContent === cancel,
        );
      try {
        assert.ok(dialog().querySelector('.ov-context-picker__selection'));
        assert.equal(button().disabled, true);
        await view.render(render({ slots: { selection: null } }));
        assert.equal(
          dialog().querySelector('.ov-context-picker__selection'),
          null,
        );
        let cancelled = 0;
        await view.render(
          render({
            multiple: true,
            onCancel: () => cancelled++,
            slots: { selection: h('output', null, 'custom') },
          }),
        );
        assert.equal(dialog().querySelector('output').textContent, 'custom');
        await act(() => button().click());
        assert.equal(cancelled, 1);
        await view.render(render({ multiple: true }));
        assert.equal(dialog().querySelector('output'), null);
        assert.equal(
          dialog().querySelector('.ov-context-picker__selection'),
          null,
        );
      } finally {
        await view.unmount();
      }
    },
  );
}

test('a shared operations object cannot override picker selection or add a second toolbar', async () => {
  const row = {
    id: 'one',
    kind: 'entry',
    depth: 0,
    type: 'file',
    uri: 'viking://resources/a.md',
    name: 'a.md',
  };
  const changes = [];
  const unexpected = [];
  const view = await mount(
    h(ContextPicker, {
      open: true,
      rows: [row],
      value: [],
      onChange: (items) => changes.push(items.map((item) => item.uri)),
      operations: {
        select: async () => unexpected.push('select'),
        refresh: async () => unexpected.push('refresh'),
        search: async () => unexpected.push('search'),
      },
    }),
  );
  try {
    const dialog = document.querySelector('.ov-context-picker[role=dialog]');
    await act(() => dialog.querySelector('[role=treeitem]').click());
    assert.deepEqual(unexpected, []);
    assert.deepEqual(changes, [[row.uri]]);
    assert.equal(dialog.querySelector('.ov-file-tree__controls'), null);
  } finally {
    await view.unmount();
  }
});

test('a stable row slot keeps its editor identity when a controlled picker rerenders', async () => {
  const row = {
    kind: 'entry',
    id: 'note',
    uri: 'viking://resources/note.md',
    type: 'file',
    name: 'note.md',
    depth: 0,
  };
  function Trailing() {
    return h('input', { 'data-row-draft': true });
  }
  const picker = (selected) =>
    h(ContextPicker, {
      open: true,
      rows: [row],
      value: selected ? [row] : [],
      slots: { rowTrailing: Trailing },
    });
  const view = await mount(picker(false));
  try {
    const field = () => document.querySelector('[data-row-draft]');
    const original = field();
    assert.ok(original);
    original.value = 'draft';
    await view.render(picker(true));
    assert.equal(field() === original, true);
    assert.equal(field().value, 'draft');
  } finally {
    await view.unmount();
  }
});
