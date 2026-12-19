import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import {
  FILE_TREE_ROW_ATTRIBUTE,
  FileTree,
} from '@openviking/react/components/file-tree';

const entry = (id, props = {}) => ({
  id,
  kind: 'entry',
  type: 'file',
  name: id,
  depth: 0,
  uri: `viking://resources/${id}`,
  ...props,
});

const row = (view, id) =>
  view.container.querySelector(`[${FILE_TREE_ROW_ATTRIBUTE}="${id}"]`);

async function press(target, key) {
  const event = new window.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

test('arrow keys move focus past non-focusable status rows', async () => {
  const view = await mount(
    h(FileTree, {
      rows: [
        entry('first'),
        ...['load-more', 'loading', 'empty', 'error'].map((kind) => ({
          id: kind,
          kind,
          depth: 0,
        })),
        entry('last'),
      ],
    }),
  );
  try {
    row(view, 'first').focus();
    await press(document.activeElement, 'ArrowDown');
    assert.equal(
      document.activeElement.getAttribute(FILE_TREE_ROW_ATTRIBUTE),
      'last',
    );
    await press(document.activeElement, 'ArrowUp');
    assert.equal(
      document.activeElement.getAttribute(FILE_TREE_ROW_ATTRIBUTE),
      'first',
    );
  } finally {
    await view.unmount();
  }
});

test('row shortcuts leave Enter and Space available to a trailing button', async () => {
  const selected = [];
  const view = await mount(
    h(FileTree, {
      rows: [entry('file')],
      onSelect: ({ id }) => selected.push(id),
      renderRowTrailing: () => h('button', { type: 'button' }, 'Details'),
    }),
  );
  try {
    const file = row(view, 'file');
    const button = file.querySelector('button');
    button.focus();
    assert.equal(await press(button, 'Enter'), false);
    assert.equal(await press(button, ' '), false);
    assert.deepEqual(selected, []);
    file.focus();
    await press(file, 'Enter');
    assert.deepEqual(selected, ['file']);
  } finally {
    await view.unmount();
  }
});

test('keyboard expansion honors childless directories and preserves unselectable rows', async () => {
  const toggled = [];
  const selected = [];
  const view = await mount(
    h(FileTree, {
      rows: [
        entry('childless', { type: 'directory', hasChildren: false }),
        entry('unselectable', { type: 'directory', selectable: false }),
      ],
      onSelect: ({ id }) => selected.push(id),
      onToggleExpand: ({ id }) => toggled.push(id),
    }),
  );
  try {
    const childless = row(view, 'childless');
    const unselectable = row(view, 'unselectable');
    childless.focus();
    await press(childless, 'ArrowRight');
    unselectable.focus();
    await press(unselectable, 'ArrowRight');
    await press(unselectable, 'Enter');
    assert.deepEqual(toggled, ['unselectable']);
    assert.deepEqual(selected, []);
  } finally {
    await view.unmount();
  }
});
