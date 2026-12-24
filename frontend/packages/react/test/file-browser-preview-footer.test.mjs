import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { initI18n } from '@openviking/react/i18n';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { deferred, mount, ok, recordingFetch } from './helpers/module-dom.mjs';

const resource = 'viking://user/default/resources/readme.txt';
const directory = 'viking://resources';
const emptyDirectory = 'viking://resources/empty';
const memory = 'viking://user/default/memories/profile.txt';
const nextFile = 'viking://resources/next.txt';
const fileTime = '2026-11-11T22:10:00.123Z';
const folderTime = '2026-11-12T11:00:00.000Z';

test('provides the selected resource expiry and refreshes it without reusing another resource metadata', async () => {
  const browser = createRef();
  const footerResources = [];
  const fetch = recordingFetch(({ path, uri }) => {
    if (path === '/api/v1/fs/ls')
      return ok([{ uri: memory, modTime: fileTime, expires_at: folderTime }]);
    if (path === '/api/v1/fs/stat')
      return ok(
        uri === memory
          ? { expires_at: null }
          : { isDir: true, expires_at: fileTime },
      );
    return ok('Preview content');
  });
  const page = (uri) =>
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(FileBrowser, {
        ref: browser,
        uri,
        slots: {
          footerMeta: (resource) => {
            footerResources.push(resource);
            return h('span', null, resource.kind);
          },
        },
      }),
    );
  const view = await mount(page(null));
  try {
    await view.render(page(memory));
    assert.deepEqual(footerResources.at(-1), {
      uri: memory,
      kind: 'file',
      expiresAt: folderTime,
    });
    await act(async () => browser.current.refresh());
    assert.deepEqual(footerResources.at(-1), {
      uri: memory,
      kind: 'file',
      expiresAt: null,
    });
    await view.render(page(directory));
    assert.deepEqual(footerResources.at(-1), {
      uri: directory,
      kind: 'directory',
      expiresAt: fileTime,
    });
  } finally {
    await view.unmount();
  }
});

test('preview footer keeps metadata while the host supplies a per-resource notice', async (t) => {
  t.after(() => initI18n('en'));
  await initI18n('zh');
  const oldStat = deferred();
  const fetch = recordingFetch(({ path, uri }) => {
    if (path === '/api/v1/fs/ls') {
      if (uri === directory) return ok([{ uri: nextFile, isDir: false }]);
      return ok([
        { uri: resource, isDir: false },
        { uri: directory, isDir: true },
        { uri: emptyDirectory, isDir: true },
        { uri: memory, isDir: false },
      ]);
    }
    if (path === '/api/v1/fs/stat') {
      if (uri === resource) {
        return ok({ modTime: '2026-11-11T22:10:00.123456789Z' });
      }
      if (uri === directory || uri === emptyDirectory) {
        return ok({ isDir: true, updateTime: Date.parse(folderTime) / 1000 });
      }
      if (uri === memory) return oldStat.promise;
      return ok({ mtime: Date.parse(fileTime) / 1000 });
    }
    if (uri === directory && path.endsWith('/content/abstract'))
      return ok('Generated summary');
    return ok('');
  });
  const page = (uri) =>
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(FileBrowser, {
        uri,
        slots: {
          footerMeta: ({ uri: current }) =>
            current === nextFile
              ? h('span', { 'data-fixture': 'notice' }, 'Custom notice')
              : null,
        },
      }),
    );
  const view = await mount(page(null));
  const footer = () => view.container.querySelector('.ov-file-preview__footer');
  const time = () => footer()?.querySelector('time');
  const model = () =>
    footer()?.querySelector('[data-fixture=notice]')?.textContent;

  try {
    assert.equal(footer(), null);
    await view.render(page(resource));
    assert.match(footer().textContent, /0 字符数\s*·\s*更新于 /);
    assert.equal(time().dateTime, fileTime);
    assert.equal(model(), undefined);

    await view.render(page(directory));
    assert.equal(time().dateTime, folderTime);
    assert.doesNotMatch(footer().textContent, /AI 生成|字符数/);
    const [abstract, overview] = view.container.querySelectorAll(
      '.ov-file-preview__levels [role="tab"]',
    );
    await act(async () => abstract.click());
    assert.match(footer().textContent, /17 字符数/);
    assert.equal(model(), undefined);
    assert.match(footer().textContent, /AI 生成/);

    await act(async () => overview.click());
    assert.doesNotMatch(footer().textContent, /AI 生成/);

    await view.render(page(emptyDirectory));
    assert.doesNotMatch(footer().textContent, /AI 生成/);

    await view.render(page(memory));
    assert.equal(time(), null);
    assert.match(footer().textContent, /0 字符数/);
    assert.equal(model(), undefined);
    assert.doesNotMatch(footer().textContent, /AI 生成/);

    await view.render(page(nextFile));
    assert.equal(time().dateTime, fileTime);
    assert.match(footer().textContent, /0 字符数/);
    assert.equal(model(), 'Custom notice');
    await act(async () => oldStat.resolve(await ok({ modTime: folderTime })));
    assert.equal(time().dateTime, fileTime);
  } finally {
    await view.unmount();
  }
});
