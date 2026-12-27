import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mount } from './helpers/module-dom.mjs';
import { act, createElement } from 'react';

const { FilePreview } =
  await import('@openviking/react/components/file-preview');

async function setup(controlled = false, previewProps = {}) {
  const canceled = [];
  const requests = [];
  const saved = [];
  const editing = {
    loadContent: async () => 'unsaved draft',
    save: async (value) => saved.push(value),
    onCancel: (value) => canceled.push(value),
  };
  let actions;
  const tab = {
    kind: 'file',
    key: 'guide',
    source: { content: '', fileName: 'guide.md' },
    levels: ['L0', 'L1'].map((key) => ({
      key,
      label: key,
      source: { content: '', fileName: `${key}.md` },
      editing,
    })),
    ...(controlled ? { activeLevelKey: 'L0' } : {}),
    onActiveLevelChange: (key) => requests.push(key),
    slots: {
      actions: (value) => {
        actions = value;
        return null;
      },
    },
  };
  const render = (props) =>
    createElement(FilePreview, { tabs: [tab], ...props });
  const view = await mount(render(previewProps));
  await act(async () => actions.startEditing());
  await waitForEditor(view.container);
  const editor = () => view.container.querySelector('.cm-content');
  assert.equal(editor()?.textContent, 'unsaved draft');
  const clickLevel = async (key) => {
    const level = [...view.container.querySelectorAll('[role="tab"]')].find(
      (item) => item.textContent === key,
    );
    assert.ok(level);
    await act(async () => level.click());
  };
  return {
    view,
    tab,
    canceled,
    requests,
    saved,
    editor,
    clickLevel,
    rerender: (props) => view.render(render({ ...previewProps, ...props })),
    actions: () => actions,
  };
}

test('clicking the active level preserves the editor and its draft', async () => {
  const state = await setup();
  try {
    const editor = state.editor();
    await state.clickLevel('L0');
    assert.equal(state.editor(), editor);
    assert.equal(state.editor()?.textContent, 'unsaved draft');
    assert.deepEqual(state.canceled, []);
    assert.deepEqual(state.requests, []);
    await act(async () => state.actions().saveEditing());
    assert.deepEqual(state.saved, ['unsaved draft']);
  } finally {
    await state.view.unmount();
  }
});

test('an uncontrolled level change cancels once and renders the requested level', async () => {
  const state = await setup();
  try {
    await state.clickLevel('L1');
    assert.equal(state.editor(), null);
    assert.deepEqual(state.canceled, ['unsaved draft']);
    assert.deepEqual(state.requests, ['L1']);
    assert.equal(
      state.view.container.querySelector(
        '.ov-file-preview__levels [role="tab"][aria-selected="true"]',
      ).textContent,
      'L1',
    );
  } finally {
    await state.view.unmount();
  }
});

test('controlled requests preserve drafts until the host accepts a different level', async () => {
  const state = await setup(true);
  try {
    const editor = state.editor();
    await state.clickLevel('L0');
    await state.clickLevel('L1');
    assert.deepEqual(state.requests, ['L1']);
    assert.deepEqual(state.canceled, []);
    assert.equal(state.editor(), editor);
    await state.view.render(
      createElement(FilePreview, { tabs: [{ ...state.tab }] }),
    );
    assert.equal(state.editor()?.textContent, 'unsaved draft');
    await state.view.render(
      createElement(FilePreview, {
        tabs: [{ ...state.tab, activeLevelKey: 'L1' }],
      }),
    );
    assert.equal(state.editor(), null);
    await act(async () => state.actions().startEditing());
    await waitForEditor(state.view.container);
    assert.equal(state.editor()?.textContent, 'unsaved draft');
  } finally {
    await state.view.unmount();
  }
});

test('a changed draft survives declining a level change and is discarded on confirmation', async () => {
  const state = await setup();
  try {
    await setEditor(state.editor(), 'changed draft');
    await state.clickLevel('L1');
    const dialog = () => document.querySelector('[role="dialog"]');
    const action = (name) =>
      [...dialog().querySelectorAll('button')].find(
        (button) => button.textContent === name,
      );
    assert.equal(state.editor()?.textContent, 'changed draft');
    assert.deepEqual(state.requests, []);
    await act(async () => action('Keep editing').click());
    assert.equal(state.editor()?.textContent, 'changed draft');
    await state.clickLevel('L1');
    await act(async () => action('Discard and leave').click());
    assert.equal(state.editor() === null, true);
    assert.deepEqual(state.canceled, ['changed draft']);
    assert.deepEqual(state.requests, ['L1']);
  } finally {
    await state.view.unmount();
  }
});

test('declining unavailable tabs or levels after confirmation preserves the draft', async () => {
  const selections = [];
  const state = await setup(false, {
    onActiveChange: (key) => selections.push(key),
  });
  const other = {
    kind: 'content',
    key: 'other',
    title: 'Other',
    content: 'Other',
  };
  const confirms = () =>
    [...document.querySelectorAll('[role="dialog"] button')].find(
      (button) => button.textContent === 'Discard and leave',
    );
  try {
    await setEditor(state.editor(), 'changed draft');
    for (const available of [[{ ...other, disabled: true }], []]) {
      await state.rerender({ tabs: [state.tab, other] });
      await act(async () =>
        state.view.container
          .querySelector('[role="tab"][data-key="other"]')
          .click(),
      );
      await state.rerender({ tabs: [state.tab, ...available] });
      await act(async () => confirms().click());
      assert.equal(state.editor()?.textContent, 'changed draft');
    }
    await state.clickLevel('L1');
    await state.rerender({
      tabs: [{ ...state.tab, levels: state.tab.levels.slice(0, 1) }],
    });
    await act(async () => confirms().click());
    assert.equal(state.editor()?.textContent, 'changed draft');
    assert.deepEqual(selections, []);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.canceled, []);
  } finally {
    await state.view.unmount();
  }
});
