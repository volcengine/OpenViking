import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';

const feedback = () => document.querySelector('.ov-path-copy-feedback');

const clipboard = (writeText) =>
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

test('same-name tabs without a path do not share pending copy or results', async () => {
  const writes = [];
  clipboard(
    (value) =>
      new Promise((resolve, reject) => writes.push({ value, resolve, reject })),
  );
  const tabs = ['a', 'b'].map((key) => ({
    kind: 'file',
    key,
    source: { fileName: 'guide.md', content: '' },
    actions: [
      {
        key: 'copyContent',
        label: 'Copy content',
        icon: 'copy',
        copyFeedback: { successLabel: 'Content copied' },
        onClick: () => navigator.clipboard.writeText(`content-${key}`),
      },
    ],
  }));
  const render = (activeKey) => h(FilePreview, { tabs, activeKey });
  const view = await mount(render('a'));
  const toolbarButton = () =>
    view.container.querySelector('.ov-file-preview__toolbar-button');
  try {
    await act(async () => toolbarButton().click());
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['content-a'],
    );
    assert.equal(toolbarButton().getAttribute('aria-disabled'), 'true');
    // The header survives the switch because both tabs are named alike and have
    // no path; tab B must not inherit tab A's pending write or its late result.
    await view.render(render('b'));
    assert.equal(toolbarButton().getAttribute('aria-disabled'), 'false');
    await act(async () => toolbarButton().click());
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['content-a', 'content-b'],
    );
    await act(async () => writes[0].resolve());
    assert.equal(feedback(), null);
    await act(async () => writes[1].resolve());
    assert.equal(feedback()?.textContent, 'Content copied');
  } finally {
    await view.unmount();
  }
});

test('a menu copy result belongs to its group when two groups share an action key', async () => {
  clipboard(async () => {});
  const copyItem = (label, successLabel) => ({
    key: 'copy',
    label,
    icon: 'copy',
    copyFeedback: { successLabel },
    onClick: () => navigator.clipboard.writeText(label),
  });
  const other = (key, label) => ({ key, label, icon: 'copy', onClick() {} });
  const view = await mount(
    h(FilePreview, {
      tabs: [
        {
          kind: 'file',
          key: 'guide',
          source: { fileName: 'guide.md', content: '' },
          actions: [
            [copyItem('Copy first', 'First copied'), other('one', 'Other one')],
            [
              copyItem('Copy second', 'Second copied'),
              other('two', 'Other two'),
            ],
          ],
        },
      ],
    }),
  );
  const menu = () => document.querySelector('[role="menu"]');
  const items = () => [...menu().querySelectorAll('[role="menuitem"]')];
  const label = (item) =>
    item.querySelector('.ov-file-preview__menu-label')?.textContent;
  try {
    await act(async () =>
      view.container.querySelector('button[aria-label="More actions"]').click(),
    );
    assert.equal(items().length, 4);
    await act(async () => items()[0].click());
    assert.equal(label(items()[0]), 'First copied');
    assert.equal(label(items()[2]), 'Copy second');
    await act(async () => items()[2].click());
    assert.equal(label(items()[2]), 'Second copied');
    assert.equal(label(items()[0]), 'Copy first');
  } finally {
    await view.unmount();
  }
});

test('adding another copy item keeps a pending copy result on its item', async () => {
  const writes = [];
  clipboard(
    (value) => new Promise((resolve) => writes.push({ value, resolve })),
  );
  const copyItem = (key, label, successLabel) => ({
    key,
    label,
    icon: 'copy',
    copyFeedback: { successLabel },
    onClick: () => navigator.clipboard.writeText(label),
  });
  const tab = (actions) => ({
    kind: 'file',
    key: 'guide',
    source: { fileName: 'guide.md', content: '' },
    actions,
  });
  const other = {
    key: 'open',
    label: 'Open guide',
    icon: 'copy',
    onClick() {},
  };
  const render = (actions) => h(FilePreview, { tabs: [tab(actions)] });
  const view = await mount(
    render([[copyItem('copyA', 'Copy A', 'A copied'), other]]),
  );
  const menu = () => document.querySelector('[role="menu"]');
  const items = () => [...menu().querySelectorAll('[role="menuitem"]')];
  const label = (item) =>
    item.querySelector('.ov-file-preview__menu-label')?.textContent;
  try {
    await act(async () =>
      view.container.querySelector('button[aria-label="More actions"]').click(),
    );
    await act(async () => items()[0].click());
    assert.equal(items()[0].getAttribute('aria-busy'), 'true');
    // The host adds another copy item while A is still writing: that must not
    // cancel A's write or throw away the result it is about to show.
    await view.render(
      render([
        [
          copyItem('copyA', 'Copy A', 'A copied'),
          copyItem('copyB', 'Copy B', 'B copied'),
          other,
        ],
      ]),
    );
    assert.equal(items()[0].getAttribute('aria-busy'), 'true');
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['Copy A'],
    );
    await act(async () => writes[0].resolve());
    assert.equal(label(items()[0]), 'A copied');
    assert.equal(label(items()[1]), 'Copy B');
  } finally {
    await view.unmount();
  }
});
