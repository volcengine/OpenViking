import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount, settle } from './helpers/module-dom.mjs';
import { waitForEditor, setEditor } from './helpers/preview-editor-dom.mjs';

test('controlled tabs retain the current editor until the host accepts another key', async () => {
  const requests = [],
    cancelled = [];
  let actions;
  const tabs = ['A', 'B'].map((key) => ({
    kind: 'file',
    key,
    source: { content: 'text', fileName: key + '.md' },
    editing: {
      loadContent: async () => 'original',
      save: async () => {},
      onCancel: (value) => cancelled.push(value),
    },
    slots: {
      actions: (a) => {
        actions = a;
        return null;
      },
    },
  }));
  const view = (activeKey, items = tabs) =>
    h(FilePreview, {
      tabs: items,
      activeKey,
      onActiveChange: (key) => requests.push(key),
    });
  const v = await mount(view('A'));
  try {
    await act(async () => actions.startEditing());
    const editor = await waitForEditor(v.container);
    const request = () =>
      act(async () =>
        v.container.querySelector('[role="tab"][data-key="B"]').click(),
      );
    await request();
    assert.deepEqual(requests, ['B']);
    assert.deepEqual(cancelled, []);
    assert.equal(v.container.querySelector('.cm-content'), editor);
    await setEditor(editor, 'new text');
    await request();
    const dialog = document.querySelector(
      '.ov-file-preview-version-note__actions',
    );
    assert.ok(dialog);
    await act(async () =>
      dialog.querySelector('button[data-autofocus]').click(),
    );
    assert.deepEqual(requests, ['B']);
    assert.equal(editor.textContent, 'new text');
    await request();
    await act(async () =>
      document
        .querySelector(
          '.ov-file-preview-version-note__actions button:not([data-autofocus])',
        )
        .click(),
    );
    await settle();
    assert.deepEqual(requests, ['B', 'B']);
    assert.deepEqual(cancelled, []);
    await v.render(view('A', [tabs[0]]));
    assert.equal(v.container.querySelector('.cm-content'), editor);
    await v.render(view('B'));
    assert.deepEqual(cancelled, ['new text']);
    assert.equal(
      v.container
        .querySelector('[aria-selected="true"]')
        .getAttribute('data-key'),
      'B',
    );
  } finally {
    await v.unmount();
  }
  assert.deepEqual(cancelled, ['new text']);
});

test('tab references survive whitespace, literal escapes, reordering and multiple previews', async () => {
  const keys = ['Report 1', 'Report_1', 'Report%201', '中文\t1'];
  const items = keys.map((key) => ({
    kind: 'file',
    key,
    source: { fileName: key + '.txt', content: 'ok' },
  }));
  const tree = (tabs) =>
    h(
      'div',
      null,
      h(FilePreview, { tabs, activeKey: keys[0] }),
      h(FilePreview, { tabs, activeKey: keys[0] }),
    );
  const v = await mount(tree(items));
  const ids = () =>
    Array.from(v.container.querySelectorAll('[role=tab]'), (tab) => tab.id);
  try {
    const old = ids();
    assert.equal(new Set(old).size, keys.length * 2);
    assert.ok(old.every((id) => id && !/\s/.test(id)));
    const check = () => {
      for (const tab of v.container.querySelectorAll(
        '[role=tab][aria-selected=true]',
      )) {
        const panel = document.getElementById(
          tab.getAttribute('aria-controls'),
        );
        assert.equal(panel.getAttribute('aria-labelledby'), tab.id);
      }
    };
    check();
    await v.render(tree([...items].reverse()));
    check();
    assert.equal(
      v.container.querySelector('[role=tab][aria-selected=true]').id,
      old[0],
    );
    const levels = keys.map((key) => ({
      key,
      label: key,
      source: { fileName: 'level.txt', content: 'data' },
    }));
    await v.render(
      h(FilePreview, { tabs: [{ kind: 'directory', key: 'd', levels }] }),
    );
    const labels = [
      ...v.container.querySelectorAll('[role=tabpanel][aria-labelledby]'),
    ].map((p) => p.getAttribute('aria-labelledby'));
    assert.equal(labels.length, 2);
    assert.ok(
      labels.every((id) => !/\s/.test(id) && document.getElementById(id)),
    );
  } finally {
    await v.unmount();
  }
});
