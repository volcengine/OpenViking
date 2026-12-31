import { waitForEditor } from './helpers/preview-editor-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';

const button = (label) =>
  [...document.querySelectorAll('button')].find(
    (node) =>
      (node.getAttribute('aria-label') ?? node.textContent.trim()) === label,
  );
const source = { content: '', fileName: 'guide.md' };
const editing = {
  loadContent: () => Promise.resolve('# Initial'),
  save: () => Promise.resolve(),
};
const tree = (toolbar, tabToolbar) =>
  h(FilePreview, {
    toolbar,
    tabs: [
      { kind: 'file', key: 'guide', source, editing, toolbar: tabToolbar },
    ],
  });
const click = async (label) => {
  assert.ok(button(label));
  await act(async () => button(label).click());
};

test('built-in editing is shown by default and component toolbar flags can hide it', async () => {
  const view = await mount(tree());
  try {
    assert.ok(button('Edit'));
    await view.render(tree({ excludedActions: ['edit', 'viewSwitch'] }));
    assert.equal(button('Edit'), undefined);
    assert.equal(view.container.querySelector('[toolbar]'), null);
    await view.render(tree({ excludedActions: [] }));
    await click('Edit');
    assert.equal(
      view.container.querySelector('.ov-file-preview__switch'),
      null,
    );
    await waitForEditor(view.container);
    assert.equal(
      view.container.querySelector('.cm-content').textContent,
      '# Initial',
    );
    await click('Cancel');
    assert.equal(view.container.querySelector('.cm-content'), null);
  } finally {
    await view.unmount();
  }
});

test('a host visibility switch cannot be re-enabled by a tab; tabs can further hide controls', async () => {
  const view = await mount(
    tree({ excludedActions: ['edit'] }, { excludedActions: [] }),
  );
  try {
    assert.equal(button('Edit'), undefined);
    await view.render(
      tree({ excludedActions: ['edit'] }, { excludedActions: [] }),
    );
    assert.equal(button('Edit'), undefined);
    await view.render(
      tree({ excludedActions: [] }, { excludedActions: ['edit'] }),
    );
    assert.equal(button('Edit'), undefined);
    await view.render(tree({ excludedActions: [] }, {}));
    assert.ok(button('Edit'));
  } finally {
    await view.unmount();
  }
});

test('changing visibility does not reset an active editor or remove save/cancel', async () => {
  const view = await mount(tree());
  try {
    await click('Edit');
    await waitForEditor(view.container);
    const editor = view.container.querySelector('.cm-content');
    await view.render(tree({ excludedActions: ['edit', 'viewSwitch'] }));
    assert.equal(view.container.querySelector('.cm-content'), editor);
    assert.equal(editor.textContent, '# Initial');
    assert.ok(button('Save'));
    assert.ok(button('Cancel'));
    await click('Save');
    assert.equal(view.container.querySelector('.cm-content'), null);
    assert.equal(button('Edit'), undefined);
  } finally {
    await view.unmount();
  }
});
