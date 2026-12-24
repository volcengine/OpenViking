import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { act, createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { mount } from './helpers/module-dom.mjs';

const { ReferencePicker } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'reference-picker.js'))
);

const { ComposerFooter, resolveVikingBotLabels } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-composer-tools.js'))
);

test('the reference picker trigger renders under SSR without touching document', () => {
  const labels = resolveVikingBotLabels();
  const savedDocument = globalThis.document;
  const savedHTMLElement = globalThis.HTMLElement;
  delete globalThis.document;
  delete globalThis.HTMLElement;
  try {
    const html = renderToString(
      createElement(ComposerFooter, {
        labels,
        references: { rows: [], value: [], onChange() {} },
      }),
    );
    assert.match(html, new RegExp(`aria-label="${labels.reference}"`));
  } finally {
    globalThis.document = savedDocument;
    globalThis.HTMLElement = savedHTMLElement;
  }
});

test('the enabled reference trigger has one Tab stop on the button', async () => {
  const labels = resolveVikingBotLabels();
  const render = (disabled) =>
    createElement(ComposerFooter, {
      labels,
      disabled,
      references: { rows: [], value: [], onChange() {} },
    });
  const view = await mount(render(false));
  try {
    const findButton = () =>
      view.container.querySelector(`button[aria-label="${labels.reference}"]`);
    const tabStops = view.container.querySelectorAll(
      'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    assert.equal(tabStops.length, 1);
    assert.equal(tabStops[0], findButton());
    assert.equal(tabStops[0].tabIndex, 0);

    await view.render(render(true));
    const button = findButton();
    assert.equal(button.disabled, true);
    assert.ok(button.classList.contains('ov-viking-bot__attach--reference'));
    assert.ok(
      button.parentElement.classList.contains('ov-viking-bot__attach-trigger'),
    );
    await act(() => button.parentElement.click());
    assert.equal(button.getAttribute('aria-expanded'), 'false');
  } finally {
    await view.unmount();
  }
});

const parentId = 'viking://resources/wiki';
for (const [kind, label, handler] of [
  ['load-more', 'Load more', 'onLoadMore'],
  ['error', 'Retry', 'onRetry'],
]) {
  test(`the reference picker invokes ${label} from the FileTree row button once while pending`, async () => {
    const calls = [];
    const { promise, resolve } = Promise.withResolvers();
    const view = await mount(
      createElement(ReferencePicker, {
        config: {
          rows: [{ kind, id: `${parentId}/${kind}`, parentId, depth: 1 }],
          value: [],
          onChange() {},
          [handler](id) {
            calls.push(id);
            return promise;
          },
        },
        onSelect() {},
      }),
    );
    try {
      const button = view.container.querySelector('.ov-file-tree__action');
      assert.equal(button.textContent, label);
      assert.equal(button.disabled, false);
      await act(() => button.click());
      assert.deepEqual(calls, [parentId]);

      const input = view.container.querySelector('input[type="search"]');
      const pressEnter = () =>
        input.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
          }),
        );
      await act(() => {
        pressEnter();
        button.click();
      });
      assert.deepEqual(calls, [parentId]);

      await act(() => resolve());
      await act(() => void pressEnter());
      assert.deepEqual(calls, [parentId, parentId]);
    } finally {
      await view.unmount();
    }
  });
}
