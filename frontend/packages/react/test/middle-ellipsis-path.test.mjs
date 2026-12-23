import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount, settle } from './helpers/module-dom.mjs';
import { MiddleEllipsisPath } from '@openviking/react/components/middle-ellipsis-path';

const wrap = (props) =>
  h('div', { 'data-measure-parent': 'true' }, h(MiddleEllipsisPath, props));

function installMeasureStub({
  parentWidth,
  paddingX = 0,
  charWidth = 8,
  fullClientWidth,
}) {
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  const origCW = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientWidth',
  );
  const origSW = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollWidth',
  );
  const origStyle = window.getComputedStyle;
  const innerWidth = parentWidth - paddingX * 2;
  const makeRect = (width, height) => ({
    x: 0,
    y: 0,
    width,
    height,
    top: 0,
    right: width,
    bottom: height,
    left: 0,
    toJSON: () => ({}),
  });

  HTMLElement.prototype.getBoundingClientRect = function () {
    return this.matches('[data-measure]')
      ? makeRect((this.dataset.text ?? '').length * charWidth, 20)
      : makeRect(parentWidth, 24);
  };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      if (this.matches('.ov-middle-ellipsis-path__full')) {
        return fullClientWidth ?? innerWidth;
      }
      return this.dataset?.measureParent === 'true' ? parentWidth : innerWidth;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get() {
      return this.matches('.ov-middle-ellipsis-path__full')
        ? (this.textContent?.length ?? 0) * charWidth
        : parentWidth;
    },
  });
  window.getComputedStyle = (el, pseudo) => {
    const style = origStyle(el, pseudo);
    if (el?.dataset?.measureParent !== 'true') return style;
    return new Proxy(style, {
      get(target, prop) {
        if (prop === 'paddingLeft' || prop === 'paddingRight')
          return `${paddingX}px`;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  const restoreProp = (prop, desc) =>
    desc
      ? Object.defineProperty(HTMLElement.prototype, prop, desc)
      : Reflect.deleteProperty(HTMLElement.prototype, prop);
  return () => {
    HTMLElement.prototype.getBoundingClientRect = origRect;
    restoreProp('clientWidth', origCW);
    restoreProp('scrollWidth', origSW);
    window.getComputedStyle = origStyle;
  };
}

test('MiddleEllipsisPath deducts parent padding, keeps root and tail, and opens tooltip on focus', async () => {
  const uri = 'viking://resources/deep-folder/nested/final-doc.md';
  const restore = installMeasureStub({ parentWidth: 416, paddingX: 12 });
  const view = await mount(
    wrap({ text: uri, tooltip: { position: 'right' }, focusable: true }),
  );
  try {
    const node = view.container.querySelector('.ov-middle-ellipsis-path');
    assert.equal(node.dataset.truncated, 'true');
    assert.equal(node.getAttribute('tabindex'), '0');
    assert.equal(
      node.textContent,
      'viking://resources/deep-folder/…/final-doc.md',
    );
    await act(async () => {
      node.focus();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    assert.match(
      document.querySelector('[role="tooltip"]')?.textContent ?? '',
      new RegExp(uri),
    );
  } finally {
    await view.unmount();
    restore();
  }
});

test('MiddleEllipsisPath collapses narrow roots, detects 1-segment overflow, and honors tooltip options', async () => {
  const longSingle = 'extremely-long-standalone-document-name.md';
  const longTwoSeg =
    'viking://resources/extremely-long-standalone-document-name.md';
  const restore = installMeasureStub({
    parentWidth: 200,
    fullClientWidth: 200,
  });
  const view = await mount(wrap({ text: longSingle, focusable: true }));
  try {
    const node = () => view.container.querySelector('.ov-middle-ellipsis-path');
    assert.equal(node().dataset.truncated, 'true');
    assert.equal(node().getAttribute('tabindex'), '0');
    assert.ok(node().querySelector('.ov-middle-ellipsis-path__full'));

    await view.render(wrap({ text: longTwoSeg, focusable: true }));
    await settle();
    assert.equal(
      node().textContent,
      'viking://…/extremely-long-standalone-document-name.md',
    );

    await view.render(
      wrap({ text: longSingle, focusable: true, tooltip: false }),
    );
    await settle();
    assert.equal(node().dataset.truncated, 'true');
    assert.equal(node().getAttribute('tabindex'), null);

    await view.render(
      wrap({
        text: longSingle,
        focusable: true,
        tooltip: { content: 'custom-full-path' },
      }),
    );
    await settle();
    await act(async () => {
      node().focus();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    assert.equal(
      document.querySelector('[role="tooltip"]')?.textContent,
      'custom-full-path',
    );

    await view.render(
      wrap({ text: 'viking://resources/a.md', focusable: true }),
    );
    await settle();
    assert.equal(node().dataset.truncated, undefined);
    assert.equal(node().getAttribute('tabindex'), null);
  } finally {
    await view.unmount();
    restore();
  }
});

test('MiddleEllipsisPath distinguishes sibling files under the same long prefix and defaults focusable to false', async () => {
  const alpha =
    'viking://resources/qa-7405257013-wiki-6601067/nested-dir/alpha-spec.md';
  const beta =
    'viking://resources/qa-7405257013-wiki-6601067/nested-dir/beta-report.md';
  const restore = installMeasureStub({ parentWidth: 320, paddingX: 12 });
  const view = await mount(
    h(
      'div',
      null,
      wrap({ text: alpha, tooltip: { position: 'right' } }),
      wrap({ text: beta, tooltip: { position: 'right' } }),
    ),
  );
  try {
    const nodes = [
      ...view.container.querySelectorAll('.ov-middle-ellipsis-path'),
    ];
    assert.deepEqual(
      nodes.map((node) => node.textContent),
      [
        'viking://resources/…/alpha-spec.md',
        'viking://resources/…/beta-report.md',
      ],
    );
    assert.deepEqual(
      nodes.map((node) => node.getAttribute('tabindex')),
      [null, null],
    );
  } finally {
    await view.unmount();
    restore();
  }
});
