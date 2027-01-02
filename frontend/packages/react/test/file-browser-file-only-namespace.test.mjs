import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';

import { OpenVikingProvider } from './helpers/internal-hooks.mjs';
// 从打包产物导入：Hook 内部的相对引用带 `.js` 后缀，只有构建后的目录能解析。
// Import from the built package: the Hook's relative imports carry a `.js` suffix,
// which only resolves inside the build output.
import { useFileBrowser } from './helpers/internal-hooks.mjs';
import { initI18n } from '@openviking/react/i18n';
import {
  mount,
  ok,
  recordingFetch,
  tree,
} from './helpers/preview-native-dom.mjs';

const ROOT = 'viking://';
const BUCKETS = 'viking://buckets';
const TEMP = `${BUCKETS}/temp`;
const DAY = `${TEMP}/2026-12-25`;
const summaryPath = /^\/api\/v1\/content\/(abstract|overview)$/;

/** 服务端对 FILE_ONLY 命名空间拒绝语义参数时的那 400。
 * The 400 the server returns when a FILE_ONLY namespace is asked for semantics. */
const reject = (message) =>
  Promise.resolve(
    Response.json(
      { status: 'error', error: { code: 'INVALID_ARGUMENT', message } },
      { status: 400 },
    ),
  );

const fileOnly = (uri) =>
  /^viking:\/\/(?:system|buckets|upload|temp|queue)(?:\/|$)/.test(uri);

/** 目录列表请求里是否带了 `include_tags`。Whether a listing sent `include_tags`. */
const sendsTags = (call) => Object.hasOwn(call.query, 'include_tags');

test('buckets listings omit include_tags at every depth', async () => {
  // `viking://buckets` 是 v0.6.0 新增的 FILE_ONLY 命名空间：不写向量库，带上
  // `include_tags` 会被服务端判为非法参数（400），目录展开成「加载失败」。
  // 这条规则按命名空间生效，`buckets/temp`、按天分桶的子目录同样要跳过。
  //
  // `viking://buckets` is a FILE_ONLY namespace added in v0.6.0: it never writes to
  // the vector store, so `include_tags` is rejected as an invalid argument (400)
  // and the directory opens as "load failed". The rule is per namespace, so
  // `buckets/temp` and its day buckets have to skip it as well.
  const fetch = recordingFetch((call) => {
    if (call.path !== '/api/v1/fs/ls') return ok({});
    // 服务端的真实行为：FILE_ONLY 命名空间带标签列表参数就是 400。
    // What the server does: a tagged listing inside a FILE_ONLY namespace is a 400.
    if (call.query.include_tags && fileOnly(call.uri))
      return reject('tags are not supported');
    const children = new Map([
      [ROOT, [BUCKETS]],
      // 每个目录给两个子节点：单子节点链路会被目录树合并成一行，
      // 合并后就看不到中间那一层是否真的展开了。
      // Two children each: the tree folds single-child chains into one row, which
      // would hide whether a level actually expanded.
      [BUCKETS, [TEMP, `${BUCKETS}/audit`]],
      [TEMP, [DAY, `${TEMP}/scratch`]],
    ]);
    return ok(
      (children.get(call.uri) ?? []).map((uri) => ({ uri, isDir: true })),
    );
  });

  const api = { current: undefined };
  const Probe = ({ notify }) => {
    api.current = useFileBrowser({
      rootUri: ROOT,
      currentUri: null,
      onUriChange: notify,
    });
    return null;
  };
  const mountTree = () =>
    createElement(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      createElement(Probe, { notify() {} }),
    );

  const view = await mount(mountTree());
  for (const [uri, child] of [
    [BUCKETS, TEMP],
    [TEMP, DAY],
  ]) {
    const row = api.current.rows.find((entry) => entry.uri === uri);
    assert.ok(
      row,
      `${uri} must be listed before it can be expanded: ${api.current.rows.map((entry) => entry.uri).join(',')}`,
    );
    await api.current.actions.toggleExpand(row);
    await view.render(mountTree());
    assert.equal(
      api.current.rows.some((entry) => entry.uri.startsWith(child)),
      true,
      `${uri} must expand into ${child}: ${api.current.rows.map((entry) => entry.uri).join(',')}`,
    );
  }

  const listed = fetch.calls.filter(
    (call) => call.path === '/api/v1/fs/ls' && fileOnly(call.uri),
  );
  assert.deepEqual(
    listed.map((call) => call.uri),
    [BUCKETS, TEMP],
  );
  assert.deepEqual(listed.map(sendsTags), [false, false]);
  await view.unmount();
});

test('a buckets directory previews without summary levels or summary requests', async () => {
  // 不给摘要页签还不够：只要请求发出，abstract/overview 两个 400 会让整个预览
  // 变成失败态。这两级请求必须一个都不发。
  //
  // Skipping the summary tabs is not enough: as long as the requests go out, the two
  // 400s turn the whole preview into a failure. Neither request may be sent.
  await initI18n('zh');
  const fetch = recordingFetch((call) => {
    if (call.path.endsWith('/fs/ls')) {
      if (call.uri === BUCKETS) return ok([{ uri: TEMP, isDir: true }]);
      if (call.uri === TEMP) return ok([{ uri: DAY, isDir: true }]);
      return ok([{ uri: `${DAY}/note.txt` }]);
    }
    if (call.path.endsWith('/fs/stat'))
      return ok({ isDir: true, access: 'manage' });
    if (summaryPath.test(call.path))
      return reject(
        `${call.path.includes('abstract') ? 'abstract' : 'overview'} is not supported for namespace`,
      );
    return ok('');
  });
  const render = (uri) =>
    tree(fetch, uri, {
      rootUri: BUCKETS,
      locale: 'zh-CN',
      slots: { dashboard: null },
    });

  const view = await mount(render(BUCKETS));
  const levels = () =>
    Array.from(
      view.container.querySelectorAll('.ov-file-preview__levels [role="tab"]'),
      (item) => item.textContent.trim(),
    );
  try {
    for (const uri of [BUCKETS, TEMP, DAY]) {
      await view.render(render(uri));
      assert.deepEqual(levels(), [], uri);
      assert.equal(
        view.container.querySelector('.ov-file-preview__state-title')
          ?.textContent,
        '选择此目录中的文件以预览内容。',
        uri,
      );
    }
    assert.deepEqual(
      fetch.calls
        .filter((call) => summaryPath.test(call.path))
        .map((call) => call.path),
      [],
    );
  } finally {
    await view.unmount();
  }
});
