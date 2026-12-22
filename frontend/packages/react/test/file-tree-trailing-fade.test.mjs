import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { FileTree } from '@openviking/react/components/file-tree';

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

test('useFileTreeTrailingFade restricts geometry reads to viewport rows, clears empty slots, and skips display:none', async () => {
  const rows = makeRows(60);
  const slotMeasures = new Map();
  function FilledTrailing({ row }) {
    return h('button', { type: 'button' }, row.id);
  }
  function EmptyTrailing() {
    return null;
  }

  const origRaf = window.requestAnimationFrame;
  const origCancelRaf = window.cancelAnimationFrame;
  const rafQueue = [];
  window.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  window.cancelAnimationFrame = () => {};
  const flushRaf = async () => {
    await act(async () => {
      while (rafQueue.length) rafQueue.shift()(performance.now());
    });
  };

  const tree = await mount(
    h(FileTree, {
      rows,
      slots: { rowTrailing: FilledTrailing },
    }),
  );

  try {
    const body = tree.container.querySelector('.ov-file-tree__body');
    let bodyRect = new window.DOMRect(0, 0, 260, 200);
    body.getBoundingClientRect = () => bodyRect;

    const rowEls = [...tree.container.querySelectorAll('.ov-file-tree__row')];
    rowEls.forEach((rowEl, index) => {
      const top = index * 32;
      rowEl.getBoundingClientRect = () => new window.DOMRect(0, top, 400, 32);
      const label = rowEl.querySelector('.ov-file-tree__label');
      label.getBoundingClientRect = () => new window.DOMRect(24, top, 280, 20);
      const slot = rowEl.querySelector('.ov-file-tree__trailing');
      slot.getBoundingClientRect = () => {
        slotMeasures.set(index, (slotMeasures.get(index) ?? 0) + 1);
        return new window.DOMRect(220, top, 40, 32);
      };
    });

    await flushRaf();
    assert.ok((slotMeasures.get(0) ?? 0) > 0);
    assert.equal(slotMeasures.get(50) ?? 0, 0);
    const firstSlot = rowEls[0].querySelector('.ov-file-tree__trailing');
    const firstToggle = rowEls[0].querySelector('.ov-file-tree__toggle');
    assert.equal(firstSlot.hasAttribute('data-overlapping-label'), true);
    assert.equal(
      body.style.getPropertyValue('--ov-ui-file-tree-trailing-width'),
      '40px',
    );
    assert.equal(
      firstToggle.style.getPropertyValue('--ov-ui-file-tree-trailing-width'),
      '',
    );

    slotMeasures.clear();
    await tree.render(
      h(FileTree, {
        rows,
        slots: { rowTrailing: EmptyTrailing },
      }),
    );
    await flushRaf();
    assert.equal(firstSlot.hasAttribute('data-overlapping-label'), false);
    assert.equal(
      body.style.getPropertyValue('--ov-ui-file-tree-trailing-width'),
      '',
    );
    assert.equal(slotMeasures.get(0) ?? 0, 0);

    await tree.render(
      h(FileTree, {
        rows,
        slots: { rowTrailing: FilledTrailing },
      }),
    );
    slotMeasures.clear();
    body.style.display = 'none';
    bodyRect = new window.DOMRect(0, 0, 0, 0);
    body.dispatchEvent(new window.Event('scroll'));
    await flushRaf();
    assert.equal(slotMeasures.size, 0);

    body.style.display = '';
    bodyRect = new window.DOMRect(0, 0, 260, 200);
    body.dispatchEvent(new window.Event('scroll'));
    await flushRaf();
    assert.equal(firstSlot.hasAttribute('data-overlapping-label'), true);
  } finally {
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    await tree.unmount();
  }
});
