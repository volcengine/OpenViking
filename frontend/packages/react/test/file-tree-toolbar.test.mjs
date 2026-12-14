import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { FileTree } from '@openviking/react/components/file-tree';
import { getI18n, initI18n } from '@openviking/react/i18n';

const render = (props = {}) =>
  renderMarkup(createElement(FileTree, { rows: [], ...props }));
const operations = { search: async () => {}, refresh: async () => {} };

test('rows alone render a tree; only supplied actions get controls', () => {
  assert.doesNotMatch(render(), /ov-file-tree__controls/);
  for (const actions of [
    { onSearch() {} },
    { operations: { search: operations.search } },
  ]) {
    const html = render(actions);
    assert.match(html, /ov-file-tree__search\b/);
    assert.doesNotMatch(html, /ov-file-tree__refresh\b/);
  }
  const refresh = render({ onRefresh() {} });
  assert.match(refresh, /ov-file-tree__refresh\b/);
  assert.doesNotMatch(refresh, /ov-file-tree__search\b/);
});

test('state alone never invents an action; temporary disabled state keeps an available action', () => {
  const state = { search: { disabled: true }, refresh: { disabled: true } };
  assert.doesNotMatch(render(state), /ov-file-tree__controls/);
  const template = document.createElement('template');
  template.innerHTML = render({ ...state, operations });
  for (const key of ['search', 'refresh']) {
    assert.equal(
      template.content.querySelector('button.ov-file-tree__' + key)?.disabled,
      true,
    );
  }
});

test('host refresh state is accessible and labels are replaceable without browser globals', () => {
  const html = render({
    refresh: { loading: true },
    operations,
    labels: { search: '搜索文件', refresh: '刷新目录' },
  });
  assert.match(html, /搜索文件/);
  assert.match(html, /aria-label="刷新目录"/);
  assert.match(html, /aria-busy="true"[^>]*disabled=""/);
  assert.match(html, /arco-icon-loading/);
  assert.doesNotMatch(html, / search=| refresh=/);
});

test('custom toolbar remains available above the built-in controls', () => {
  const html = render({
    operations,
    slots: { toolbar: createElement('button', null, 'Import') },
  });
  assert.ok(html.indexOf('Import') < html.indexOf('ov-file-tree__search'));
});

test('built-in toolbar copy follows the shared language and preserves individual host overrides', async () => {
  await initI18n('zh');
  const chinese = render({
    operations,
  });
  assert.match(chinese, /搜索文件 ⌘\+K\.\.\./);
  assert.match(chinese, /aria-label="刷新文件树"/);
  await getI18n().changeLanguage('en');
  const english = render({ operations });
  assert.match(english, /Search files ⌘\+K\.\.\./);
  assert.match(english, /aria-label="Refresh file tree"/);
  await getI18n().changeLanguage('zh');
  const overridden = render({
    operations,
    labels: { search: 'Host search' },
  });
  assert.match(overridden, /Host search/);
  assert.match(overridden, /aria-label="刷新文件树"/);
});
