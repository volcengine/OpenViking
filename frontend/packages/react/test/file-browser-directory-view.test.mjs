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

test('directory pages, flat lists, icons and a read-only quick preview', async () => {
  const root = 'viking://resources';
  const folder = root + '/media';
  const child = folder + '/notes';
  const summaries = deferred();
  const fetch = recordingFetch(({ path, uri, query }) => {
    if (path.endsWith('/fs/ls')) {
      if (uri === root) return ok([{ uri: folder, isDir: true }]);
      if (uri === child)
        return ok([{ uri: child + '/nested.md', isDir: false }]);
      if (query.offset === '200')
        return ok([{ uri: folder + '/end.json', isDir: false }]);
      return ok(
        [
          { uri: child, isDir: true },
          {
            uri: folder + '/intro.md',
            isDir: false,
            size: 2048,
            modTime: '2026-05-01T12:00:00Z',
          },
        ],
        true,
      );
    }
    if (path.endsWith('/fs/stat')) return ok({ uri, isDir: uri === folder });
    if (path.endsWith('/content/read')) return ok('sample body');
    if (path.endsWith('/abstract') || path.endsWith('/overview'))
      return summaries.promise.then(() => ok('summary'));
    return ok('');
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, {
        rootUri: root,
        uri: folder,
        slots: { dashboard: null },
      }),
    ),
  );
  const el = (s) => view.container.querySelector(s);
  async function click(s) {
    assert.ok(el(s), s);
    await act(async () => el(s).click());
    await settle();
  }
  try {
    await settle();
    const row = el('.ov-directory__rows');
    assert.ok(row, view.container.textContent);
    assert.match(row.textContent, /2026.*2 KB.*MD/);
    await click('.ov-directory__status button');
    assert.ok(el('[title="end.json"]'));
    assert.equal(el('.ov-directory [aria-expanded]'), null);
    assert.equal(el('.ov-directory [title="nested.md"]'), null);
    await click('.ov-directory [title="intro.md"]');
    assert.ok(el('.ov-directory__preview .ov-file-preview'));
    assert.equal(
      fetch.calls.find((c) => c.path.endsWith('/content/read')).uri,
      folder + '/intro.md',
    );
    await act(async () => summaries.resolve());
    await settle();
    assert.ok(el('.ov-directory__preview .ov-file-preview'));
    await click('.ov-directory__preview .ov-directory__bar button:last-child');
    assert.equal(el('.ov-directory__preview'), null);
    await click('.ov-directory__bar [aria-pressed=false]');
    assert.ok(el('.ov-directory__tiles [title="intro.md"]'));
    await click('.ov-directory__tiles [title="intro.md"]');
    assert.ok(el('.ov-directory__preview .ov-file-preview'));
    assert.equal(
      fetch.calls.filter((c) => c.path.endsWith('/content/read')).at(-1).uri,
      folder + '/intro.md',
    );
    assert.equal(
      fetch.calls.filter((c) => c.path.endsWith('/fs/ls') && c.uri === folder)
        .length,
      2,
    );
  } finally {
    await view.unmount();
  }
});

test('listing remains usable if both summary endpoints fail and summary error tabs hide view switch', async () => {
  const root = 'viking://resources';
  const fetch = recordingFetch(({ path, uri }) => {
    if (path.endsWith('/fs/ls'))
      return ok([{ uri: root + '/readme.md', isDir: false }]);
    if (path.endsWith('/fs/stat')) return ok({ uri, isDir: true });
    if (path.endsWith('/content/read'))
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status: 'error',
            error: { code: 'UNAVAILABLE', message: 'read denied' },
          }),
          {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
    return Promise.resolve(
      new Response(null, { status: 503, statusText: 'Service Unavailable' }),
    );
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, { rootUri: root, uri: root, slots: { dashboard: null } }),
    ),
  );
  try {
    await settle();
    const readme = view.container.querySelector(
      '.ov-directory [title="readme.md"]',
    );
    assert.ok(readme, view.container.textContent);
    await act(async () => readme.click());
    await settle();
    assert.match(
      view.container.querySelector('.ov-directory__preview')?.textContent ?? '',
      /read denied|503/,
    );
    await act(async () => {
      readme.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    assert.equal(view.container.querySelector('.ov-directory__preview'), null);
    const l0 = view.container.querySelectorAll(
      '.ov-file-preview__levels [role="tab"]',
    )[0];
    await act(async () => l0.click());
    await settle();
    assert.equal(
      view.container.querySelector('.ov-file-preview__view-switch'),
      null,
    );
    assert.match(view.container.textContent, /Service Unavailable/);
  } finally {
    await view.unmount();
  }
});
