import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount } from './helpers/module-dom.mjs';

const uri = 'viking://resources/中文目录/guide.md';
const button = () => document.querySelector('.ov-path-copy-button');

const feedback = () => document.querySelector('.ov-path-copy-feedback');
const copy = () => act(async () => button().click());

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
