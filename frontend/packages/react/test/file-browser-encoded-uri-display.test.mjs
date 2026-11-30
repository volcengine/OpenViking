import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';

const root = 'viking://resources';
const folderName = '%E8%B5%84%E6%96%99%20%25%2F%E6%A1%A3%E6%A1%88';
const fileName = '%E6%8A%A5%E5%91%8A%20%25%2F%E5%91%A8%E6%8A%A5.md';
const folder = `${root}/${folderName}`;
const file = `${folder}/${fileName}`;
const literalFolderName = '中文目录';
const literalFolder = `${root}/${literalFolderName}`;
const folderLabel = '资料 %/档案';
const fileLabel = '报告 %/周报.md';
const row = (view, uri) =>
  view.container.querySelector(`[data-file-tree-row-id="${uri}"]`);
const pathRow = (view) =>
  view.container.querySelector('.ov-file-preview__path-row');
const tabTitle = (view, uri = file) =>
  view.container.querySelector(
    `[role="tab"][data-key="${uri}"] .ov-file-preview__tab-title`,
  )?.textContent;

for (const status of [200, 503]) {
  test(`an unknown preview shows a loading icon only when stat confirms the type (${status})`, async () => {
    const stat = deferred();
    const body = deferred();
    const fetch = recordingFetch(({ path, uri }) => {
      if (path === '/api/v1/fs/stat' && uri === file) return stat.promise;
      if (path === '/api/v1/content/read') return body.promise;
      return ok([]);
    });
    const view = await mount(
      h(
        OpenVikingProvider,
        { fetch, baseURL: 'https://ov.test' },
        h(FileBrowser, { rootUri: root, uri: file, dashboardKinds: [] }),
      ),
    );
    const icon = () =>
      view.container.querySelector(
        `[role="tab"][data-key="${file}"] .ov-file-preview__tab-icon svg`,
      );
    try {
      assert.equal(tabTitle(view), fileLabel);
      assert.equal(icon(), null);
      await act(async () =>
        stat.resolve(
          status === 200
            ? await ok({ uri: file, isDir: false })
            : new Response(null, { status }),
        ),
      );
      await settle();
      assert.equal(tabTitle(view), fileLabel);
      assert.equal(Boolean(icon()), status === 200);
      assert.equal(
        fetch.calls.find(({ path }) => path === '/api/v1/content/read')?.uri,
        file,
      );
      await act(async () => body.resolve(await ok('')));
      await settle();
      assert.ok(icon());
    } finally {
      body.resolve(await ok(''));
      await view.unmount();
    }
  });
}

test('FileBrowser keeps raw names in the tree and decodes preview labels', async (t) => {
  const body = deferred();
  const summary = deferred();
  const selected = [];
  const fetch = recordingFetch(({ path, uri }) => {
    if (path === '/api/v1/fs/ls')
      return ok(
        uri === root
          ? [
              { uri: folder, isDir: true },
              { uri: literalFolder, isDir: true },
            ]
          : [{ uri: file, isDir: false }],
      );
    if (path === '/api/v1/fs/stat')
      return ok({ uri, isDir: uri === root || uri === folder });
    if (path === '/api/v1/content/read') return body.promise;
    if (/\/content\/(abstract|overview)$/.test(path))
      return summary.promise.then(ok);
    return ok('');
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseURL: 'https://ov.test' },
      h(FileBrowser, {
        rootUri: root,
        dashboardKinds: [],
        defaultExpandedUris: [folder],
        onUriChange: (uri) => selected.push(uri),
      }),
    ),
  );
  try {
    await t.test('tree names preserve encoded and literal URI segments', () => {
      const names = [folder, literalFolder, file].map(
        (uri) =>
          row(view, uri)?.querySelector('.ov-file-tree__label')?.textContent,
      );
      assert.deepEqual(names, [folderName, literalFolderName, fileName]);
      assert.equal(
        view.container.querySelectorAll('[role="treeitem"]').length,
        3,
      );
    });

    await act(() => row(view, file).click());
    await settle();
    assert.equal(selected.at(-1), file);
    assert.ok(
      fetch.calls.some(
        ({ path, uri }) => path === '/api/v1/fs/stat' && uri === file,
      ),
    );
    assert.ok(
      fetch.calls.some(
        ({ path, uri }) => path === '/api/v1/content/read' && uri === file,
      ),
    );
    await t.test('loading preview tab shows the decoded file name', () => {
      assert.equal(tabTitle(view), fileLabel);
      assert.equal(pathRow(view)?.getAttribute('aria-hidden'), 'true');
      assert.ok(
        view.container.querySelector(
          `[role="tab"][data-key="${file}"] .ov-file-preview__tab-icon svg`,
        ),
      );
    });

    await act(async () => body.resolve(await ok('')));
    await settle();
    await t.test('loaded tab and breadcrumb keep the same decoded name', () => {
      assert.equal(tabTitle(view), fileLabel);
      assert.equal(pathRow(view)?.getAttribute('aria-hidden'), null);
      assert.equal(
        view.container.querySelector('.ov-file-preview__breadcrumb-current')
          ?.textContent,
        fileLabel,
      );
      const ancestors = [
        ...view.container.querySelectorAll('.ov-file-preview__breadcrumb-link'),
      ];
      assert.equal(ancestors.length, 2);
      assert.equal(ancestors.at(-1)?.textContent, folderLabel);
    });

    const ancestors = view.container.querySelectorAll(
      '.ov-file-preview__breadcrumb-link',
    );
    await act(() => ancestors[ancestors.length - 1].click());
    await settle();
    assert.equal(selected.at(-1), folder);
    await t.test('loading directory tab shows its decoded name', () => {
      assert.equal(tabTitle(view, folder), folderLabel);
      assert.equal(pathRow(view)?.getAttribute('aria-hidden'), 'true');
      assert.ok(
        view.container.querySelector(
          `[role="tab"][data-key="${folder}"] .ov-file-preview__tab-icon svg`,
        ),
      );
    });
    assert.ok(
      fetch.calls.some(
        ({ path, uri }) =>
          /\/content\/(abstract|overview)$/.test(path) && uri === folder,
      ),
    );
    await act(() => summary.resolve(''));
    await settle();
    await t.test('loaded directory tab preserves its decoded name', () => {
      assert.equal(tabTitle(view, folder), folderLabel);
      assert.equal(pathRow(view)?.getAttribute('aria-hidden'), null);
    });
    assert.ok(
      fetch.calls.some(
        ({ path, uri }) => path === '/api/v1/fs/ls' && uri === folder,
      ),
    );
    for (const call of fetch.calls) {
      if (
        /\/(fs\/(stat|ls)|content\/(read|abstract|overview))$/.test(call.path)
      )
        assert.ok(
          [root, folder, file].includes(call.uri),
          `unexpected rewritten URI ${call.uri}`,
        );
    }
  } finally {
    summary.resolve('');
    body.resolve(await ok(''));
    await view.unmount();
  }
});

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
      { fetch, baseURL: 'https://ov.test' },
      h(FileBrowser, { rootUri: root, uri, dashboardKinds: [] }),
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
