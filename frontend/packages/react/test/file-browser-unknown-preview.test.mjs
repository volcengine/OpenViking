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

const fileLabel = '报告 %/周报.md';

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
        { fetch, baseUrl: 'https://ov.test' },
        h(FileBrowser, {
          rootUri: root,
          uri: file,
          slots: { dashboard: null },
        }),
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
