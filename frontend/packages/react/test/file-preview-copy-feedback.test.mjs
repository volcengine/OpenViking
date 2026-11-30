import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';

const uri = 'viking://resources/中文目录/guide.md';
const button = () => document.querySelector('.ov-path-copy-button');
const status = () =>
  document.querySelector('.ov-path-copy-status[role="status"]');
const feedback = () => document.querySelector('.ov-path-copy-feedback');
const copy = () => act(async () => button().click());
const wait = (delay) =>
  act(async () => new Promise((resolve) => setTimeout(resolve, delay)));
const clipboard = (writeText) =>
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
const preview = (kind, path = uri, props = {}) => {
  const source = { content: '', fileName: 'guide.md', path };
  return h(FilePreview, {
    tabs: [
      kind === 'directory'
        ? {
            kind,
            key: 'guide',
            levels: [{ key: 'l0', label: 'L0', source }],
          }
        : { kind, key: 'guide', source },
    ],
    ...props,
  });
};

for (const kind of ['file', 'directory']) {
  test(`${kind} path feedback waits for clipboard success and ignores old-path results`, async () => {
    let complete;
    let copied;
    clipboard((value) => {
      copied = value;
      return new Promise((resolve) => (complete = resolve));
    });
    const view = await mount(preview(kind));
    try {
      const liveRegion = status();
      assert.equal(liveRegion.textContent, '');
      await copy();
      assert.equal(feedback(), null);
      assert.equal(button().hasAttribute('data-copied'), false);
      await act(async () => complete());
      assert.equal(copied, uri);
      assert.equal(feedback()?.textContent.trim(), 'Path copied');
      assert.equal(status(), liveRegion);
      assert.equal(liveRegion.textContent.trim(), 'Path copied');
      assert.equal(feedback().getAttribute('aria-hidden'), 'true');
      assert.equal(document.querySelector('.ov-path-copy-hint'), null);
      await copy();
      assert.equal(feedback(), null);
      assert.equal(button().hasAttribute('data-copied'), false);
      assert.equal(liveRegion.textContent, '');
      await view.render(preview(kind, 'viking://resources/next.md'));
      assert.equal(feedback(), null);
      await act(async () => complete());
      assert.equal(feedback(), null);
      assert.equal(button().hasAttribute('data-copied'), false);
    } finally {
      await view.unmount();
    }
  });
}

test('copying a new path starts while the old write is pending and ignores its late result', async () => {
  const writes = [];
  clipboard(
    (value) =>
      new Promise((resolve, reject) => writes.push({ value, resolve, reject })),
  );
  const next = 'viking://resources/next.md';
  const view = await mount(preview('file'));
  try {
    await copy();
    await copy();
    assert.deepEqual(
      writes.map(({ value }) => value),
      [uri],
    );
    await view.render(preview('file', next));
    await copy();
    assert.deepEqual(
      writes.map(({ value }) => value),
      [uri, next],
    );
    await act(async () => writes[1].resolve());
    await act(async () => writes[0].reject(new Error('Old write failed')));
    assert.equal(feedback()?.textContent, 'Path copied');
    await view.render(preview('file'));
    assert.equal(feedback(), null);
    await view.render(preview('file', next));
    assert.equal(feedback(), null);
  } finally {
    await view.unmount();
  }
});

test('path hover and copy use the same Popover surface', async () => {
  clipboard(async () => {});
  const view = await mount(preview('file'));
  try {
    await act(async () =>
      button().dispatchEvent(
        new window.MouseEvent('mouseover', { bubbles: true }),
      ),
    );
    await wait(350);
    const surface = document.querySelector('.ov-popover.ov-path-copy-popover');
    assert.ok(surface);
    assert.equal(surface.textContent, 'Copy path');
    const text = surface.querySelector('.ov-path-copy-popover__text');
    const copyIcon = button().querySelector('svg').outerHTML;
    await copy();
    assert.equal(surface, feedback());
    assert.equal(surface.querySelector('.ov-path-copy-popover__text'), text);
    assert.equal(surface.textContent, 'Path copied');
    assert.equal(surface.querySelector('svg'), null);
    assert.equal(button().getAttribute('data-copied'), 'true');
    assert.notEqual(button().querySelector('svg').outerHTML, copyIcon);
  } finally {
    await view.unmount();
  }
});

test('successful feedback follows language and explicit label changes, including empty text', async () => {
  clipboard(async () => {});
  let escaped = 0;
  const render = (props) =>
    h('div', { onKeyDown: () => (escaped += 1) }, preview('file', uri, props));
  const view = await mount(render());
  try {
    await copy();
    await view.render(render({ locale: 'zh-CN' }));
    assert.equal(feedback()?.textContent.trim(), '路径已复制');
    await view.render(render({ labels: { copied: 'Custom path copied' } }));
    assert.equal(feedback()?.textContent.trim(), 'Custom path copied');
    await view.render(render({ labels: { copied: '' } }));
    assert.equal(feedback()?.textContent, '');
    assert.equal(button().getAttribute('data-copied'), 'true');
    const escape = () =>
      act(async () =>
        button().dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
          }),
        ),
      );
    await escape();
    assert.equal(feedback(), null);
    assert.equal(button().disabled, false);
    assert.equal(escaped, 0);
    await escape();
    assert.equal(escaped, 1);
  } finally {
    await view.unmount();
  }
});

test('a repeated successful click renews the two-second feedback timer', async () => {
  clipboard(async () => {});
  const view = await mount(preview('file'));
  try {
    await copy();
    await wait(1000);
    await copy();
    await wait(650);
    assert.ok(feedback());
    await wait(1450);
    assert.equal(feedback(), null);
    assert.equal(button().hasAttribute('data-copied'), false);
  } finally {
    await view.unmount();
  }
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
    assert.equal(item(), original);
    assert.equal(label(), 'Copy content');
    assert.equal(original.disabled, false);
    assert.equal(original.getAttribute('aria-disabled'), 'true');
    await act(async () =>
      original.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    assert.equal(menu(), null);
    await openMenu();
    await act(async () => complete.reject(new Error('Clipboard denied')));
    assert.equal(label(), 'Could not copy');
    assert.equal(document.querySelector('.ov-notification'), null);
    const reopened = item();
    await act(async () => reopened.click());
    await act(async () => complete.resolve());
    assert.equal(contents, 'Original\n  indented');
    assert.equal(item(), reopened);
    assert.equal(label(), 'Content copied');
    assert.ok(reopened.querySelector('svg'));
    await wait(2100);
    assert.equal(item(), reopened);
    assert.equal(label(), 'Copy content');
    await act(async () =>
      menu().querySelectorAll('[role="menuitem"]')[1].click(),
    );
    assert.equal(menu(), null);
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
    assert.equal(feedback(), null);
    await act(async () => finish());
    await act(async () => toolbarButton().click());
    assert.deepEqual(calls, ['copyA']);
    assert.equal(feedback()?.textContent, 'Output copied');
    await view.render(withAction(action('copyB')));
    assert.equal(feedback(), null);
  } finally {
    await view.unmount();
  }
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

test('the first Escape after focus leaves the copy button dismisses the hint inside a layer', async () => {
  clipboard(async () => {});
  let closed = 0;
  const render = () =>
    h(
      'div',
      { 'data-ov-popover-layer': '', onKeyDown: () => (closed += 1) },
      preview('file'),
    );
  const escape = (node) =>
    act(async () =>
      node.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
  const view = await mount(render());
  try {
    await copy();
    assert.equal(feedback()?.textContent.trim(), 'Path copied');
    const header = view.container.querySelector('.ov-file-preview__header');
    await escape(header);
    assert.equal(feedback(), null);
    assert.equal(closed, 0);
    await escape(header);
    assert.equal(closed, 1);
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
