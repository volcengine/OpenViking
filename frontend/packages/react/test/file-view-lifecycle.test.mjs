import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import { mount, settle, deferred } from './helpers/module-dom.mjs';
import { FileTree } from '@openviking/react/components/file-tree';
import { FilePreview } from '@openviking/react/components/file-preview';
import { waitForEditor, setEditor } from './helpers/preview-editor-dom.mjs';
const a = 'viking://resources/alpha.md',
  b = 'viking://resources/beta.md';
test('preview-listener', async () => {
  const editor = createRef();
  let actions;
  const events = [],
    tabs = [
      {
        kind: 'file',
        key: 'a',
        source: { content: 'demo', fileName: 'a.md' },
        editing: { loadContent: async () => 'demo', save: async () => {} },
        slots: {
          actions: (x) => {
            actions = x;
            return null;
          },
        },
      },
    ];
  const content = (id) =>
    h(FilePreview, {
      ref: editor,
      tabs,
      onEditingStateChange: (editing, dirty) =>
        events.push([id, editing, dirty]),
    });
  const v = await mount(content('old'));
  try {
    await act(async () => actions.startEditing());
    const ed = await waitForEditor(v.container);
    await setEditor(ed, 'draft');
    await settle();
    assert.deepEqual(events.at(-1), ['old', true, true]);
    events.length = 0;
    await v.render(content('next'));
    assert.deepEqual(events, [['next', true, true]]);
    assert.ok(ed === v.container.querySelector('.cm-content'));
    assert.equal(ed.textContent, 'draft');
    assert.equal(editor.current.getEditor().draft, 'draft');
    assert.equal(editor.current.getEditor().dirty, true);
    const stale = editor.current.getEditor();
    await setEditor(ed, 'new draft');
    await settle();
    assert.equal(await stale.save(), false);
    assert.equal(editor.current.getEditor().draft, 'new draft');
    await act(async () => {
      assert.equal(await editor.current.getEditor().save(), true);
    });
  } finally {
    await v.unmount();
  }
});
for (const final of ['removed', 'replaced', 'unmounted', 'unchanged'])
  test('tree-' + final, async () => {
    const gate = deferred(),
      calls = [];
    let count = 0;
    const element = (rows) =>
      h(FileTree, {
        rows,
        operations: {
          select: () => {
            count++;
            return gate.promise;
          },
        },
        onRowSelect: (r) => calls.push(r.uri),
      });
    const row = {
      id: 'shared-id',
      uri: a,
      kind: 'entry',
      depth: 0,
      type: 'file',
      name: 'alpha.md',
    };
    const v = await mount(element([row]));
    try {
      const item = v.container.querySelector('[role=treeitem]');
      await act(async () => {
        item.click();
        item.click();
      });
      if (final === 'unmounted') await v.unmount();
      if (final === 'removed') await v.render(element([]));
      if (final === 'replaced')
        await v.render(element([{ ...row, uri: b, name: 'beta.md' }]));
      await act(async () => gate.resolve());
      await settle();
      assert.equal(count, 1);
      assert.deepEqual(calls, final === 'unchanged' ? [a] : []);
    } finally {
      if (final !== 'unmounted') await v.unmount();
    }
  });

test('only the latest tab consumes a pending discard confirmation', async () => {
  const ref = createRef(),
    changes = [];
  let actions;
  const tabs = ['a', 'b', 'c'].map((key) => ({
    kind: 'file',
    key,
    source: { content: key, fileName: key + '.md' },
    editing: { loadContent: async () => key, save: async () => {} },
    slots: {
      actions: (item) => {
        actions = item;
        return null;
      },
    },
  }));
  const view = await mount(
    h(FilePreview, {
      ref,
      tabs,
      labels: { discardDraft: 'confirm-test-discard' },
      onActiveChange: (key) => changes.push(key),
    }),
  );
  try {
    await act(async () => actions.startEditing());
    await setEditor(await waitForEditor(view.container), 'draft');
    await act(async () => {
      ref.current.setActiveTab('b');
      ref.current.setActiveTab('c');
    });
    const discard = [
      ...document.querySelectorAll('[role="dialog"] button'),
    ].find((el) => el.textContent === 'confirm-test-discard');
    assert.ok(discard);
    await act(async () => discard.click());
    await settle();
    assert.deepEqual(changes, ['c']);
    assert.equal(ref.current.getActiveTab(), 'c');
  } finally {
    await view.unmount();
  }
});
