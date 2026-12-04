import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { FileTree } from '@openviking/react/components/file-tree';
import { getI18n, initI18n } from '@openviking/react/i18n';

const render = (props = {}) =>
  renderMarkup(
    createElement(FileTree, { rows: [], locale: 'en-US', ...props }),
  );
const operations = { search: async () => {}, refresh: async () => {} };

test('toolbar controls are visible by default and can be hidden independently', () => {
  const defaults = render({ operations });
  assert.match(defaults, /ov-file-tree__search\b/);
  assert.match(defaults, /ov-file-tree__refresh\b/);
  assert.doesNotMatch(
    render({ search: false, refresh: false, operations }),
    /ov-file-tree__controls/,
  );
  const search = render({ refresh: false, operations });
  assert.match(search, /ov-file-tree__search\b/);
  assert.doesNotMatch(search, /ov-file-tree__refresh\b/);
  const refresh = render({ search: false, operations });
  assert.match(refresh, /ov-file-tree__refresh\b/);
  assert.doesNotMatch(refresh, /ov-file-tree__search\b/);
});

test('missing capabilities and explicit host flags disable the controls', () => {
  for (const props of [
    { search: true, refresh: true },
    { search: { disabled: true }, refresh: { disabled: true }, operations },
  ]) {
    const content = document.createElement('template');
    content.innerHTML = render(props);
    assert.equal(
      content.content.querySelector('button.ov-file-tree__search')?.disabled,
      true,
    );
    assert.equal(
      content.content.querySelector('button.ov-file-tree__refresh')?.disabled,
      true,
    );
  }
});

test('host refresh state is accessible and labels are replaceable without browser globals', () => {
  const html = render({
    search: true,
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
    search: true,
    operations,
    slots: { toolbar: createElement('button', null, 'Import') },
  });
  assert.ok(html.indexOf('Import') < html.indexOf('ov-file-tree__search'));
});

test('built-in toolbar copy follows the shared language and preserves individual host overrides', async () => {
  await initI18n('zh');
  const chinese = render({
    locale: 'zh-CN',
    search: true,
    refresh: true,
    operations,
  });
  assert.match(chinese, /搜索文件 ⌘\+K\.\.\./);
  assert.match(chinese, /aria-label="刷新文件树"/);
  await getI18n().changeLanguage('en');
  const english = render({ search: true, refresh: true, operations });
  assert.match(english, /Search files ⌘\+K\.\.\./);
  assert.match(english, /aria-label="Refresh file tree"/);
  await getI18n().changeLanguage('zh');
  const overridden = render({
    locale: 'zh-CN',
    search: true,
    refresh: true,
    operations,
    labels: { search: 'Host search' },
  });
  assert.match(overridden, /Host search/);
  assert.match(overridden, /aria-label="刷新文件树"/);
});

test('top-level loading controls refresh without leaking onto the root DOM', () => {
  const html = render({ loading: true, operations });
  assert.match(html, /aria-busy="true"[^>]*disabled=""/);
  assert.match(html, /arco-icon-loading/);
  assert.doesNotMatch(html, / loading=/);
});
