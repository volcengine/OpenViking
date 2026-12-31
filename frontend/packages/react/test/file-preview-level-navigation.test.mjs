import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';

test('directory level tabs keep selection, ids and displayed panel in sync', async () => {
  const selected = [];
  const keys = ['summary 1', 'summary%201'];
  const tab = {
    kind: 'directory',
    key: 'folder',
    levels: keys.map((key) => ({
      key,
      label: key,
      source: { fileName: 'readme.md', content: '' },
    })),
    onActiveLevelChange: (value) => selected.push(value),
  };
  const view = await mount(h(FilePreview, { tabs: [tab] }));
  try {
    const tabs = [
      ...view.container.querySelectorAll('.ov-file-preview__levels [role=tab]'),
    ];
    assert.equal(tabs.length, 2);
    assert.notEqual(tabs[0].id, tabs[1].id);
    for (const index of [1, 0]) {
      await act(async () => tabs[index].click());
      const active = tabs[index];
      assert.equal(active.getAttribute('aria-selected'), 'true');
      assert.equal(
        view.container
          .querySelector('.ov-file-preview__body[role=tabpanel]')
          ?.getAttribute('aria-labelledby'),
        active.id,
      );
    }
    assert.deepEqual(selected, [keys[1], keys[0]]);
  } finally {
    await view.unmount();
  }
});

test('file level keys keep their identity when reordered and ignore disabled tabs', async () => {
  const levels = ['summary', 'skip', 'content'].map((key) => ({
    key,
    label: key,
    disabled: key === 'skip',
    source: { content: '', fileName: 'note.md' },
  }));
  const render = (items) =>
    h(FilePreview, {
      tabs: [
        {
          kind: 'file',
          key: 'file',
          source: { content: '', fileName: 'note.md' },
          levels: items,
        },
      ],
    });
  const view = await mount(render(levels));
  try {
    const list = view.container.querySelector('.ov-file-preview__levels');
    const tabs = () => [...list.querySelectorAll('[role=tab]')];
    const active = () => list.querySelector('[role=tab][aria-selected=true]');
    await act(async () => tabs()[1].click());
    assert.equal(active().textContent, 'summary');
    await act(async () => tabs()[2].click());
    assert.equal(active().textContent, 'content');
    await view.render(render([...levels].reverse()));
    assert.equal(active().textContent, 'content');
    const body = view.container.querySelector(
      '.ov-file-preview__body[role=tabpanel]',
    );
    assert.equal(body?.getAttribute('aria-labelledby'), active().id);
  } finally {
    await view.unmount();
  }
});
