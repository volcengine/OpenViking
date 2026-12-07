import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';
import { notificationError } from './helpers/feedback-dom.mjs';

const button = (name) =>
  [...document.querySelectorAll('button')].find(
    (node) =>
      node.textContent === name || node.getAttribute('aria-label') === name,
  );
const click = (node) =>
  act(async () => {
    assert.ok(node);
    node.click();
  });
const clipboard = (writeText) =>
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
const tree = (error, locale = 'en-US') =>
  h(FilePreview, {
    locale,
    labels: { actionFailed: 'Operation failed' },
    tabs: [
      {
        kind: 'file',
        key: 'file',
        source: { fileName: 'error.md', content: 'Normal content' },
        actions: [
          {
            key: 'export',
            label: 'Export',
            icon: h('svg'),
            onClick: async () => {
              throw error;
            },
          },
        ],
      },
    ],
  });

test('copy error details ignores a second click while a clipboard write is pending', async () => {
  let complete;
  let count = 0;
  clipboard(() => {
    count += 1;
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const view = await mount(tree(new Error('Server reason')));
  try {
    await click(button('Export'));
    await click(button('Copy error details'));
    await click(button('Copy error details'));
    assert.equal(count, 1);
    await act(async () => complete());
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied',
    );
  } finally {
    await view.unmount();
  }
});

test('replacing the error lets the same button copy new details while an old write is pending', async () => {
  const { ErrorNotification } = await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'error-feedback.js'))
  );
  const notice = (message) =>
    h(ErrorNotification, {
      title: 'Operation failed',
      identity: 'same-request',
      error: new Error(message),
      children: message,
    });
  const writes = [];
  clipboard(
    (value) =>
      new Promise((resolve, reject) => writes.push({ value, resolve, reject })),
  );
  const view = await mount(notice('First reason'));
  const status = () =>
    notificationError().querySelector('[role="status"]').textContent;
  try {
    const copy = button('Copy error details');
    await click(copy);
    await view.render(notice('Second reason'));
    assert.equal(status(), 'Copy error details');
    assert.equal(button('Copy error details'), copy);
    await click(copy);
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['Operation failed\nFirst reason', 'Operation failed\nSecond reason'],
    );
    await act(async () => writes[1].resolve());
    assert.equal(status(), 'Copied');
    await act(async () => writes[0].reject(new Error('Denied')));
    assert.equal(status(), 'Copied');
  } finally {
    await view.unmount();
  }
});

test('a clipboard write completing after the notice closes produces no late feedback', async () => {
  let finish;
  clipboard(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = await mount(tree(new Error('Server reason')));
  await click(button('Export'));
  await click(button('Copy error details'));
  await view.unmount();
  await act(async () => finish());
  assert.equal(Boolean(document.querySelector('.ov-toast')), false);
  assert.equal(Boolean(document.querySelector('.ov-notification')), false);
});
