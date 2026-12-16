import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { key } from './helpers/command-console-dom.mjs';
import { mount } from './helpers/module-dom.mjs';

test('directory arrow navigation keeps focus, selection and the displayed panel in sync', async () => {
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
    await act(async () => tabs[0].focus());
    for (const [button, direction] of [
      [1, 'ArrowRight'],
      [0, 'Home'],
    ]) {
      await key(document.activeElement, direction);
      const active = tabs[button];
      assert.ok(document.activeElement === active);
      assert.equal(active.tabIndex, 0);
      assert.equal(active.getAttribute('aria-selected'), 'true');
      assert.ok(
        view.container
          .querySelector('.ov-file-preview__body[role=tabpanel]')
          ?.getAttribute('aria-labelledby') === active.id,
      );
    }
    assert.deepEqual(selected, [keys[1], keys[0]]);
  } finally {
    await view.unmount();
  }
});

test('file level keys keep their identity and indicator when reordered, skipping disabled tabs', async (t) => {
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
  t.mock.getter(HTMLElement.prototype, 'offsetLeft', function () {
    return this.closest('.ov-file-preview__levels')
      ? Array.from(this.parentElement.children).indexOf(this) * 80
      : 0;
  });
  t.mock.getter(HTMLElement.prototype, 'offsetWidth', function () {
    return this.closest('.ov-file-preview__levels') ? 60 : 0;
  });
  const view = await mount(render(levels));
  try {
    const list = view.container.querySelector('.ov-file-preview__levels');
    const active = () => list.querySelector('[role=tab][aria-selected=true]');
    await act(async () => active().focus());
    await key(active(), 'ArrowRight');
    assert.equal(active().textContent, 'content');
    assert.ok(document.activeElement === active());
    const indicator = list.querySelector('.ov-tabs__indicator');
    assert.ok(parseFloat(indicator.style.width) > 0);
    const before = indicator.style.transform;
    await view.render(render([...levels].reverse()));
    assert.equal(active().textContent, 'content');
    assert.notEqual(indicator.style.transform, before);
    const body = view.container.querySelector(
      '.ov-file-preview__body[role=tabpanel]',
    );
    assert.equal(body?.getAttribute('aria-labelledby'), active().id);
  } finally {
    await view.unmount();
  }
});
