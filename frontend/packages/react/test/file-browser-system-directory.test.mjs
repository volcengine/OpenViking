import assert from 'node:assert/strict';
import test from 'node:test';
import { initI18n } from '@openviking/react/i18n';
import {
  mount,
  ok,
  recordingFetch,
  tree,
} from './helpers/preview-native-dom.mjs';

const SYSTEM = 'viking://system';
const COMPILE = `${SYSTEM}/compile`;
const EXAMPLES = `${COMPILE}/example-skills`;
const REGULAR = 'viking://resources/example';
const summaryPath = /^\/api\/v1\/content\/(abstract|overview)$/;

test('system directories show no content without summary tabs or requests', async () => {
  await initI18n('zh');
  const children = new Map([
    ['viking://', [SYSTEM, REGULAR]],
    [SYSTEM, [COMPILE]],
    [COMPILE, [EXAMPLES]],
  ]);
  const fetch = recordingFetch((call) => {
    if (call.path.endsWith('/fs/ls'))
      return ok(
        (children.get(call.uri) ?? []).map((uri) => ({ uri, isDir: true })),
      );
    if (call.path.endsWith('/fs/stat')) return ok({ isDir: true });
    return ok('');
  });
  const render = (uri) =>
    tree(fetch, uri, {
      rootUri: 'viking://',
      locale: 'zh-CN',
      slots: { dashboard: null },
    });
  const view = await mount(render(REGULAR));
  const levels = () =>
    Array.from(
      view.container.querySelectorAll('.ov-file-preview__levels [role="tab"]'),
      (item) => item.textContent.trim(),
    );
  try {
    assert.deepEqual(levels(), ['L0 摘要', 'L1 概览', '目录']);
    for (const uri of [SYSTEM, COMPILE, EXAMPLES]) {
      await view.render(render(uri));
      assert.deepEqual(levels(), []);
      const state = view.container.querySelector(
        '.ov-file-preview__state-title',
      );
      assert.equal(state?.textContent, '选择此目录中的文件以预览内容。');
      assert.equal(
        view.container.querySelector('.ov-file-preview__footer')?.textContent,
        undefined,
      );
    }
    const summaryCalls = fetch.calls.filter((call) =>
      summaryPath.test(call.path),
    );
    assert.ok(summaryCalls.length >= 2);
    assert.ok(summaryCalls.every((call) => call.uri === REGULAR));
  } finally {
    await view.unmount();
  }
});
