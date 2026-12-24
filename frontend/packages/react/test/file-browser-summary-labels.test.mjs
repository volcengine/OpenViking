import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import {
  OpenVikingProvider,
  useFileBrowser,
} from './helpers/internal-hooks.mjs';
import { mount, ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  click,
  fixture,
  openAction,
  tree,
} from './helpers/preview-native-dom.mjs';

const ROOT = 'viking://';
const DIR = 'viking://dir';

test('directory copy feedback does not follow a clipboard write to another level of the same URI', async () => {
  const fetch = fixture(DIR, true, ({ path }) => {
    if (path.endsWith('/content/abstract')) return ok('Abstract');
    if (path.endsWith('/content/overview')) return ok('Overview');
  });
  const writes = [];
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (value) =>
        new Promise((resolve) => writes.push({ value, resolve })),
    },
  });
  const view = await mount(tree(fetch, DIR, { rootUri: ROOT }));
  try {
    const [abstract, overview] = view.container.querySelectorAll(
      '.ov-file-preview__levels [role="tab"]',
    );
    await click(abstract);
    await openAction('Copy content');
    await click(overview);
    await act(async () => writes[0].resolve());
    assert.doesNotMatch(document.body.textContent, /Content copied/);

    const current = document.querySelector('[role="menuitem"]');
    if (current) await click(current);
    else await openAction('Copy content');
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['Abstract', 'Overview'],
    );
    await act(async () => writes[1].resolve());
    assert.match(document.body.textContent, /Content copied/);
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
    await view.unmount();
  }
});

/**
 * 宿主传入的中文摘要文案。一个真实的宿主会把它们映射到自己的 i18n。
 * Chinese summary copy a host would supply; a real host maps these to its own i18n.
 */
const zhSummary = {
  l0: '摘要',
  l1: '总览',
  failure: '摘要加载失败',
};

function probe(api) {
  return function Probe() {
    api.current = useFileBrowser({
      rootUri: ROOT,
      currentUri: DIR,
      controlled: true,
      summaryLabels: zhSummary,
      onUriChange() {},
    });
    return null;
  };
}

for (const [status, error, expected] of [
  [500, { code: 'INTERNAL', message: '' }, '摘要加载失败'],
  [403, { code: 'FORBIDDEN', message: '权限不足' }, '权限不足'],
]) {
  test(`directory overview shows the server error or the host fallback (HTTP ${status})`, async () => {
    const fetch = recordingFetch(({ path }) => {
      if (path === '/api/v1/fs/ls') return ok([{ uri: DIR, isDir: true }]);
      if (path === '/api/v1/content/abstract') return ok('好的 L0');
      if (path === '/api/v1/content/overview') {
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'error', error }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return ok('');
    });
    const api = { current: undefined };
    const view = await mount(
      createElement(
        OpenVikingProvider,
        { baseUrl: 'https://ov.test', fetch },
        createElement(probe(api)),
      ),
    );
    try {
      const tab = api.current.previewTabs[0];
      assert.equal(tab.kind, 'directory');
      assert.equal(tab.levels[0].label, '摘要');
      assert.equal(tab.levels[0].source.content, '好的 L0');
      assert.equal(tab.levels[1].source.content.replace(/^> /, ''), expected);
    } finally {
      await view.unmount();
    }
  });
}
