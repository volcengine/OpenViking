import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { initI18n } from '@openviking/react/i18n';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { mount, ok, recordingFetch } from './helpers/module-dom.mjs';

const fileTime = '2026-11-11T22:10:00.123Z';

test('AI notice follows generated document scope and locale', async (t) => {
  t.after(() => initI18n('en'));
  await initI18n('zh');
  const fetch = recordingFetch(({ path, uri }) => {
    if (path === '/api/v1/fs/ls') return ok([]);
    if (path === '/api/v1/fs/attrs')
      return ok({
        uri,
        attrs: {
          tags:
            uri === 'viking://resources/wiki' ? ['compile_target=true'] : [],
        },
      });
    if (path === '/api/v1/fs/stat')
      return ok({
        modTime: fileTime,
        tags: uri === 'viking://resources/wiki' ? ['compile_target=true'] : [],
      });
    return ok(
      uri === 'viking://resources/wiki/chapter.md' ||
        uri === 'viking://system/compile/task/output.md'
        ? 'sample\n<!-- CONFLICTS_CONTENT\n-->'
        : 'sample',
    );
  });
  const page = (uri, locale = 'zh-CN', dashboardKinds) =>
    h(
      OpenVikingProvider,
      { baseURL: 'https://ov.test', fetch },
      h(FileBrowser, { uri, locale, dashboardKinds }),
    );
  const view = await mount(page(null));
  const meta = () =>
    view.container.querySelector('.ov-file-browser__preview-meta')?.textContent;
  try {
    for (const root of [
      'viking://user/alice',
      'viking://user/alice/peers/editor',
      'viking://~',
      'viking://~/peers/editor',
    ]) {
      for (const kind of [
        'experiences',
        'preferences',
        'entities',
        'cases',
        'trajectories',
        'events',
      ]) {
        await view.render(page(`${root}/memories/${kind}/nested/example.md`));
        assert.match(meta(), /AI 生成/);
      }
      for (const name of ['identity.md', 'soul.md']) {
        await view.render(page(`${root}/memories/${name}`));
        assert.match(meta(), /AI 生成/);
      }
    }
    await view.render(page('viking://resources/wiki/chapter.md'));
    assert.match(meta(), /AI 生成/);
    await view.render(page('viking://resources/wiki/chapter.md', 'zh-CN', []));
    assert.match(meta(), /AI 生成/);
    await act(() => initI18n('en'));
    await view.render(page('viking://system/compile/task/output.md', 'en-US'));
    assert.match(meta(), /AI generated/);
    await view.render(
      h(
        OpenVikingProvider,
        { baseURL: 'https://ov.test', fetch },
        h(FileBrowser, {
          uri: 'viking://system/compile/task/output.md',
          labels: { previewAiGenerated: '' },
        }),
      ),
    );
    assert.doesNotMatch(meta(), /AI generated|·\s*$/);
    await act(() => initI18n('zh'));
    for (const uri of [
      'viking://system/compile/example-skills/llm-wiki/SKILL.md',
      'viking://system/compile/global/manual.md',
      'viking://user/alice/soul.md',
      'viking://resources/raw.md',
      'viking://user/alice/resources/events/raw.md',
      'viking://user/alice/sessions/run/messages.jsonl',
    ]) {
      await view.render(page(uri));
      assert.doesNotMatch(meta(), /AI 生成/);
    }
    await view.render(page('viking://resources/raw/.abstract.md'));
    assert.match(meta(), /AI 生成/);
    await view.render(page('viking://resources/raw/.overview.md'));
    assert.match(meta(), /AI 生成/);
  } finally {
    await view.unmount();
  }
});
