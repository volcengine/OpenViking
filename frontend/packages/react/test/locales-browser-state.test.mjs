import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import {
  useFileBrowser,
  OpenVikingProvider as HookProvider,
} from './helpers/internal-hooks.mjs';
import { mount, ok, recordingFetch } from './helpers/module-dom.mjs';

test('file-browser failure and retry copy update with language while keeping the server reason', async () => {
  await initI18n('zh');
  const fetch = () =>
    Promise.resolve(
      Response.json(
        {
          status: 'error',
          error: { code: 'FORBIDDEN', message: 'Host reason' },
        },
        { status: 403 },
      ),
    );
  const view = await mount(
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(FileBrowser, { defaultUri: 'viking://resources/demo.md' }),
    ),
  );
  try {
    await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
    assert.match(view.container.textContent, /Host reason/);
    assert.match(view.container.textContent, /重试/);
    assert.doesNotMatch(view.container.textContent, /Retry/);
    await act(() => getI18n().changeLanguage('en'));
    assert.match(view.container.textContent, /Host reason/);
    assert.match(view.container.textContent, /Retry/);
  } finally {
    await view.unmount();
  }
});

test('file-browser preview footer follows language and uses application translations for character counts', async () => {
  await initI18n('zh');
  const fetch = recordingFetch(({ path }) => {
    if (path === '/api/v1/fs/ls') return ok([]);
    if (path === '/api/v1/fs/stat') return ok({ isDir: false });
    return ok('');
  });
  const element = () =>
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(FileBrowser, {
        defaultUri: 'viking://resources/empty.txt',
      }),
    );
  const view = await mount(element());
  try {
    assert.match(view.container.textContent, /0 字符数/);
    await act(() => getI18n().changeLanguage('en'));
    assert.match(view.container.textContent, /0 characters/);
    await act(async () =>
      initI18n('en', {
        file_browser_format_character_count_other:
          'Host count={formattedCount}',
      }),
    );
    assert.match(view.container.textContent, /Host count=0/);
  } finally {
    await view.unmount();
    initI18n('en');
  }
});

test('standalone file-browser Hook localizes loaded summaries without refetching', async () => {
  const i18n = await import(`${process.env.OV_UI_TEST_HOOKS}/ui-i18n.js`);
  await i18n.initI18n('zh');
  let state;
  const fetch = recordingFetch(({ path }) => {
    if (path === '/api/v1/fs/ls') return ok([]);
    if (path === '/api/v1/fs/stat') return ok({ isDir: true });
    if (path === '/api/v1/content/abstract') {
      return Response.json(
        { status: 'error', error: { code: 'FAILED', message: '' } },
        { status: 503 },
      );
    }
    return ok('Server overview 原文');
  });
  function Demo({ summaryLabels }) {
    state = useFileBrowser({
      rootUri: 'viking://',
      currentUri: 'viking://resources',
      controlled: true,
      summaryLabels,
      onUriChange() {},
    });
    return null;
  }
  const element = (summaryLabels) =>
    h(
      HookProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(Demo, { summaryLabels }),
    );
  const view = await mount(element());
  try {
    const calls = fetch.calls.length;
    assert.equal(state.previewTabs[0].levels[0].label, 'L0 摘要');
    assert.match(state.previewTabs[0].levels[0].source.content, /摘要加载失败/);
    assert.equal(
      state.previewTabs[0].levels[1].source.content,
      'Server overview 原文',
    );
    await act(() => i18n.getI18n().changeLanguage('en'));
    assert.equal(state.previewTabs[0].levels[0].label, 'L0 Summary');
    assert.match(
      state.previewTabs[0].levels[0].source.content,
      /The summary could not be loaded/,
    );
    assert.equal(
      state.previewTabs[0].levels[1].source.content,
      'Server overview 原文',
    );
    assert.equal(fetch.calls.length, calls);
    await view.render(
      element({
        l0: 'Host L0',
        l1: 'Host L1',
        failure: 'Host fallback',
      }),
    );
    assert.equal(state.previewTabs[0].levels[0].label, 'Host L0');
    assert.equal(
      state.previewTabs[0].levels[0].source.content,
      '> Host fallback',
    );
    assert.equal(fetch.calls.length, calls);
  } finally {
    await view.unmount();
  }
});
