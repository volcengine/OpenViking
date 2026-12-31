import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';

const root = 'viking://resources';

const pathRow = (view) =>
  view.container.querySelector('.ov-file-preview__path-row');

test('keeps the shared URI visible while a sibling file resolves', async () => {
  const first = 'viking://resources/team/notes.md';
  const nextName = 'a-much-longer-name-for-the-second-file.md';
  const next = `viking://resources/team/${nextName}`;
  const elsewhere = 'viking://resources/other/report.md';
  const nextBody = deferred();
  const otherBody = deferred();
  const fetch = recordingFetch(({ path, uri }) => {
    if (path === '/api/v1/fs/stat') return ok({ uri, isDir: false });
    if (path === '/api/v1/content/read') {
      if (uri === next) return nextBody.promise;
      if (uri === elsewhere) return otherBody.promise;
      return ok('');
    }
    return ok([]);
  });
  const render = (uri) =>
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, { rootUri: root, uri, slots: { dashboard: null } }),
    );
  const prototype = window.HTMLElement.prototype;
  const clientWidth = Object.getOwnPropertyDescriptor(prototype, 'clientWidth');
  const measure = prototype.getBoundingClientRect;
  const originalObserver = globalThis.ResizeObserver;
  const resizeCallbacks = new Set();
  let rowWidth = 300;
  let headerWidth = 400;
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      resizeCallbacks.add(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      resizeCallbacks.delete(this.callback);
    }
  };
  Object.defineProperty(prototype, 'clientWidth', {
    configurable: true,
    get() {
      if (this.classList.contains('ov-file-preview__path-row')) return rowWidth;
      if (this.classList.contains('ov-file-preview__header'))
        return headerWidth;
      return 0;
    },
  });
  prototype.getBoundingClientRect = function () {
    const rect = measure.call(this);
    if (
      this.parentElement?.classList.contains(
        'ov-file-preview__breadcrumb-measure',
      )
    )
      return { ...rect, width: this.textContent === nextName ? 280 : 80 };
    if (
      this.parentElement?.parentElement?.classList.contains(
        'ov-file-preview__breadcrumb-measure',
      )
    )
      return {
        ...rect,
        width: this.classList.contains('ov-file-preview__breadcrumb-separator')
          ? 12
          : 68,
      };
    return rect;
  };
  let view;
  try {
    view = await mount(render(first));
    const levels = () =>
      [
        ...pathRow(view).querySelectorAll('.ov-file-preview__breadcrumb-link'),
      ].map((node) => node.textContent);
    const filename = () => pathRow(view).querySelector('[aria-current="page"]');
    const shared = ['viking://resources', 'team'];
    assert.deepEqual(levels(), shared);
    assert.equal(filename()?.textContent, 'notes.md');

    await view.render(render(next));
    assert.equal(pathRow(view).getAttribute('aria-hidden'), null);
    assert.deepEqual(levels(), shared);
    assert.equal(filename()?.textContent, nextName);
    assert.ok(
      filename()?.classList.contains(
        'ov-file-preview__breadcrumb-current--sibling',
      ),
    );

    const resize = async (row, header) => {
      rowWidth = row;
      headerWidth = header;
      await act(async () => {
        for (const callback of resizeCallbacks) callback([]);
      });
    };
    await resize(145, 220);
    assert.ok(levels().length < shared.length);
    assert.ok(pathRow(view).querySelector('[aria-haspopup="menu"]'));
    assert.equal(filename()?.textContent, nextName);
    await resize(300, 400);
    assert.deepEqual(levels(), shared);

    await act(async () => nextBody.resolve(await ok('')));
    await settle();
    assert.deepEqual(levels(), shared);
    assert.equal(filename()?.textContent, nextName);

    await view.render(render(elsewhere));
    assert.equal(pathRow(view).getAttribute('aria-hidden'), 'true');
    assert.equal(filename()?.textContent, 'report.md');
  } finally {
    nextBody.resolve(await ok(''));
    otherBody.resolve(await ok(''));
    await view?.unmount();
    if (clientWidth)
      Object.defineProperty(prototype, 'clientWidth', clientWidth);
    else delete prototype.clientWidth;
    prototype.getBoundingClientRect = measure;
    globalThis.ResizeObserver = originalObserver;
  }
});
