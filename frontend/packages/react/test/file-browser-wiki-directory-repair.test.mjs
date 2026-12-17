import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorView } from '@codemirror/view';
import { initI18n } from '@openviking/react/i18n';
import {
  act,
  button,
  click,
  settle,
  target,
} from './helpers/preview-native-dom.mjs';
import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';
import {
  body,
  documentBody,
  fixed,
  fixedSentence,
  pending,
} from './helpers/wiki-conflict-editor-dom.mjs';
import { file, mountDirectory } from './helpers/wiki-directory-repair.mjs';

test.before(() => initI18n('en'));

test('directory repair focuses the first pending conflict in the latest body', async () => {
  const { view, fetch, directoryRepair, setContent } =
    await mountDirectory('write');
  try {
    const repairFile = directoryRepair();
    assert.ok(repairFile);
    setContent(
      `${fixedSentence}\n${body}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(fixed)},\n${JSON.stringify(pending)}\n-->`,
    );
    await click(repairFile);
    const editor = await waitForEditor(view.container);
    const { selection, doc } = EditorView.findFromDOM(editor).state;
    assert.equal(document.activeElement, editor);
    assert.equal(selection.main.head, doc.line(2).from);
    assert.deepEqual(
      [...editor.querySelectorAll('.ov-file-preview__annotation-line')].map(
        (line) => line.textContent,
      ),
      [body],
    );
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
  } finally {
    await view.unmount();
  }
});

test('directory repair preserves a draft when the latest Wiki source has changed', async () => {
  const { view, fetch, directoryRepair, setContent } =
    await mountDirectory('write');
  try {
    await click(directoryRepair());
    const editor = await waitForEditor(view.container);
    const draft = 'New local draft.';
    await setEditor(editor, draft);
    setContent(
      `Other user edit.\n${documentBody}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(pending)}\n-->`,
    );
    await click(button('Save', view.container));
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
    assert.equal(EditorView.findFromDOM(editor).state.doc.toString(), draft);
    assert.ok(view.container.querySelector('.cm-content'));
  } finally {
    await view.unmount();
  }
});

test('a Wiki directory file opens its dashboard and edits its pending text', async () => {
  const { view, fetch, repair, fileLink } = await mountDirectory('write');
  try {
    await act(async () => fileLink().click());
    await settle();
    assert.ok(repair());
    await click(repair());
    const editor = await waitForEditor(view.container);
    assert.deepEqual(
      [...editor.querySelectorAll('.ov-file-preview__annotation-line')].map(
        (line) => line.textContent,
      ),
      [body],
    );
    assert.equal(
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key'),
      file,
    );
    await click(button('Cancel', view.container));
    assert.equal(view.container.querySelector('.cm-content'), null);
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
  } finally {
    await view.unmount();
  }
});

test('a read-only directory file opens the dashboard with editing disabled', async () => {
  const { view, fetch, repair, fileLink } = await mountDirectory('read');
  try {
    await act(async () => fileLink().click());
    await settle();
    assert.ok(repair());
    assert.equal(repair().getAttribute('aria-disabled'), 'true');
    await click(repair());
    assert.equal(
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key'),
      `dashboard:${file}`,
    );
    assert.equal(view.container.querySelector('.cm-content'), null);
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
  } finally {
    await view.unmount();
  }
});

test('opens the dashboard from the resource handle before a different file is loaded', async () => {
  const { view, browserRef } = await mountDirectory('write', false);
  const active = () =>
    view.container
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.getAttribute('data-key');
  try {
    assert.equal(active(), target);
    await act(async () => {
      assert.equal(
        await browserRef.current.openResource(file, {
          view: 'dashboard',
          reveal: false,
        }),
        true,
      );
    });
    await settle();
    assert.equal(active(), `dashboard:${file}`);
    await act(async () => {
      await browserRef.current.openResource(file, { reveal: false });
    });
    await settle();
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});

test('a host dashboard can guard switching to the body of the same file', async () => {
  let draft;
  const { view, browserRef } = await mountDirectory('write', false, {
    requestPreviewTabChange: (proceed) => {
      draft = proceed;
    },
  });
  try {
    await act(async () => {
      await browserRef.current.openResource(file, {
        view: 'dashboard',
        reveal: false,
      });
    });
    await settle();
    const active = () =>
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key');
    assert.equal(active(), `dashboard:${file}`);

    await click(
      view.container.querySelector(`[role="tab"][data-key="${file}"]`),
    );
    assert.equal(active(), `dashboard:${file}`);
    assert.equal(typeof draft, 'function');
    await act(async () => draft());
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});
