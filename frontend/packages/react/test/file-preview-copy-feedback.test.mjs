import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { getI18n } from '@openviking/react/i18n';
import { FilePreview } from '@openviking/react/components/file-preview';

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
    await act(() => getI18n().changeLanguage('zh'));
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
    await act(() => getI18n().changeLanguage('en'));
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
