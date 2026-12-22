import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import {
  FILE_TREE_ROW_ATTRIBUTE,
  FileTree,
} from '@openviking/react/components/file-tree';

globalThis.MutationObserver = window.MutationObserver;

const entry = (id) => ({
  id,
  kind: 'entry',
  type: 'file',
  name: id,
  depth: 0,
  uri: `viking://resources/${id}`,
});

async function press(key) {
  await act(() => {
    document.activeElement.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

const focusedRow = () =>
  document.activeElement.getAttribute(FILE_TREE_ROW_ATTRIBUTE);

for (const kind of ['load-more', 'loading', 'empty', 'error']) {
  test(`arrow keys move focus past a ${kind} row`, async () => {
    const view = await mount(
      h(FileTree, {
        rows: [entry('first'), { id: kind, kind, depth: 0 }, entry('last')],
      }),
    );
    try {
      view.container
        .querySelector(`[${FILE_TREE_ROW_ATTRIBUTE}="first"]`)
        .focus();
      await press('ArrowDown');
      assert.equal(focusedRow(), 'last');
      await press('ArrowUp');
      assert.equal(focusedRow(), 'first');
    } finally {
      await view.unmount();
    }
  });
}
