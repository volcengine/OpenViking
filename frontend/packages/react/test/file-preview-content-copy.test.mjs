import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';

const feedback = () => document.querySelector('.ov-path-copy-feedback');

const wait = (delay) =>
  act(async () => new Promise((resolve) => setTimeout(resolve, delay)));
const clipboard = (writeText) =>
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

test('copy content keeps its menu item open and resets after the write succeeds', async () => {
  let complete;
  let contents;
  clipboard((value) => {
    contents = value;
    return new Promise((resolve, reject) => {
      complete = { resolve, reject };
    });
  });
  const view = await mount(
    h(FilePreview, {
      tabs: [
        {
          kind: 'file',
          key: 'guide',
          source: { content: '', fileName: 'guide.md' },
          actions: [
            {
              key: 'copyContent',
              label: 'Copy content',
              icon: 'copy',
              copyFeedback: { successLabel: 'Content copied' },
              onClick: () =>
                navigator.clipboard.writeText('Original\n  indented'),
            },
            {
              key: 'history',
              label: 'Version history',
              icon: 'history',
              onClick() {},
            },
          ],
        },
      ],
    }),
  );
  const menu = () => document.querySelector('[role="menu"]');
  const item = () => menu()?.querySelector('[role="menuitem"]');
  const label = () =>
    item()?.querySelector('.ov-file-preview__menu-label')?.textContent;
  const openMenu = () =>
    act(async () =>
      view.container.querySelector('button[aria-label="More actions"]').click(),
    );
  try {
    await openMenu();
    const original = item();
    assert.equal(label(), 'Copy content');
    await act(async () => original.click());
    assert.equal(item() === original, true);
    assert.equal(label(), 'Copy content');
    assert.equal(original.disabled, false);
    assert.equal(original.getAttribute('aria-disabled'), 'true');
    await act(async () =>
      original.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    assert.equal(menu() === null, true);
    await openMenu();
    await act(async () => complete.reject(new Error('Clipboard denied')));
    assert.equal(label(), 'Could not copy');
    assert.equal(document.querySelector('.ov-notification'), null);
    const reopened = item();
    await act(async () => reopened.click());
    await act(async () => complete.resolve());
    assert.equal(contents, 'Original\n  indented');
    assert.equal(item() === reopened, true);
    assert.equal(label(), 'Content copied');
    assert.ok(reopened.querySelector('svg'));
    await wait(2100);
    assert.equal(item() === reopened, true);
    assert.equal(label(), 'Copy content');
    await act(async () =>
      menu().querySelectorAll('[role="menuitem"]')[1].click(),
    );
    assert.equal(menu() === null, true);
  } finally {
    await view.unmount();
  }
});

test('a standalone copy blocks clicks during another action and resets for a different action key', async () => {
  let finish;
  const calls = [];
  const action = (key) => ({
    key,
    label: 'Copy output',
    icon: 'copy',
    copyFeedback: { successLabel: 'Output copied' },
    onClick: async () => {
      calls.push(key);
    },
  });
  const withAction = (item) =>
    h(FilePreview, {
      tabs: [
        {
          kind: 'file',
          key: 'guide',
          source: { fileName: 'guide.md', content: '' },
          actions: [item],
        },
      ],
    });
  const view = await mount(
    withAction({
      key: 'run',
      label: 'Run',
      icon: 'copy',
      onClick: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    }),
  );
  const toolbarButton = () =>
    view.container.querySelector('.ov-file-preview__toolbar-button');
  try {
    await act(async () => toolbarButton().click());
    await view.render(withAction(action('copyA')));
    assert.equal(toolbarButton().getAttribute('aria-disabled'), 'true');
    await act(async () => toolbarButton().click());
    assert.deepEqual(calls, []);
    assert.equal(feedback() === null, true);
    await act(async () => finish());
    await act(async () => toolbarButton().click());
    assert.deepEqual(calls, ['copyA']);
    assert.equal(feedback()?.textContent, 'Output copied');
    await view.render(withAction(action('copyB')));
    assert.equal(feedback() === null, true);
  } finally {
    await view.unmount();
  }
});
