import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorView } from '@codemirror/view';
import { act, click } from './helpers/preview-native-dom.mjs';
import { waitForEditor } from './helpers/preview-editor-dom.mjs';
import { mountWikiFile, pending } from './helpers/wiki-conflict-editor-dom.mjs';

test('the conflict tooltip shows the reason only, without the description', async () => {
  const { view } = await mountWikiFile();
  try {
    await click(view.container.querySelector('button[aria-label="Edit"]'));
    const editor = await waitForEditor(view.container);
    await act(async () => editor.focus());
    await act(async () =>
      editor
        .querySelector('.ov-file-preview__annotation-line')
        .dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true })),
    );
    const content = view.container.querySelector(
      '.ov-file-preview__annotation-tooltip-content',
    );
    assert.ok(content);
    // One block per conflict, carrying the reason and nothing else.
    assert.deepEqual(
      [...content.querySelectorAll('p')].map((node) => node.textContent),
      [pending.reason],
    );
    assert.equal(content.querySelector('strong'), null);
    assert.equal(
      content.textContent.includes(pending.problem_description),
      false,
    );
  } finally {
    await view.unmount();
  }
});

test('the conflict tooltip closes when the editor scrolls or loses focus', async () => {
  const { view } = await mountWikiFile();
  const outside = document.createElement('button');
  document.body.append(outside);
  try {
    await click(view.container.querySelector('button[aria-label="Edit"]'));
    const editor = await waitForEditor(view.container);
    const code = EditorView.findFromDOM(editor);
    const highlighted = () =>
      editor.querySelector('.ov-file-preview__annotation-line');
    const tooltip = () =>
      view.container.querySelector('.ov-file-preview__annotation-tooltip');
    const hover = () =>
      act(async () =>
        highlighted().dispatchEvent(
          new window.MouseEvent('mousemove', { bubbles: true }),
        ),
      );
    await act(async () => editor.focus());
    await hover();
    assert.ok(tooltip());

    await act(async () =>
      code.scrollDOM.dispatchEvent(new window.Event('scroll')),
    );
    assert.equal(tooltip(), null);
    assert.ok(highlighted());

    await hover();
    assert.ok(tooltip());
    await act(async () =>
      editor
        .closest('.ov-file-preview__editor')
        .dispatchEvent(new window.Event('scroll')),
    );
    assert.equal(tooltip(), null);
    assert.ok(highlighted());

    await hover();
    assert.ok(tooltip());
    await act(async () => outside.focus());
    assert.equal(document.activeElement, outside);
    assert.equal(tooltip(), null);
    assert.ok(highlighted());
  } finally {
    outside.remove();
    await view.unmount();
  }
});
