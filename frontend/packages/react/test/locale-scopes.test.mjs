import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { OpenVikingProvider } from '@openviking/react/client';
import { initI18n } from '@openviking/react/i18n';
import { FileTree } from '@openviking/react';
import {
  ScopeSelector,
  ScopeSwitcher,
} from '@openviking/react/components/scope-switcher';
import {
  VikingBot,
  VikingBotSessionActions,
} from '@openviking/react/components/viking-bot';
import { Console } from '@openviking/react/modules/console';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';

const tree = (locale) => h(FileTree, { rows: [], locale });
const render = (node) => renderMarkup(node);

test('nested Providers share interface language with and without a formatting locale', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'zh-CN' },
      h(OpenVikingProvider, null, tree()),
      h(OpenVikingProvider, { locale: 'en-US' }, tree()),
      tree(),
    ),
  );
  assert.equal(html.match(/No files yet/g)?.length, 3);
  assert.doesNotMatch(html, /暂无文件/);
});

test('Console and host slots use the same language across formatting locales', async () => {
  await initI18n('zh');
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'en-US' },
      h(Console, {
        locale: 'zh-CN',
        defaultMode: 'command',
        slots: {
          toolbar: h('section', null, tree(), tree('en-US')),
        },
      }),
    ),
  );
  assert.equal(html.match(/暂无文件/g)?.length, 2);
  assert.doesNotMatch(html, /No files yet/);
  assert.match(html, /CLI 直接操作上下文/);
});

test('conversation, header, footer and toolbar share the interface language', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'zh-CN' },
      h(Console, {
        locale: 'zh-CN',
        conversation: {
          locale: 'en-US',
          headerActions: h('div', null, tree(), tree('zh-CN')),
          footer: tree(),
        },
        slots: { toolbar: tree() },
      }),
    ),
  );
  assert.match(html, /Welcome to VikingBot/);
  assert.doesNotMatch(html, /欢迎使用 VikingBot/);
  assert.equal(html.match(/No files yet/g)?.length, 4);
  assert.doesNotMatch(html, /暂无文件/);
});

test('standalone session actions share interface language with their extra slot and siblings', async () => {
  await initI18n('zh');
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'zh-CN' },
      h(VikingBotSessionActions, {
        locale: 'en-US',
        extra: h('div', null, tree(), tree('zh-CN')),
      }),
      tree(),
    ),
  );
  assert.equal(html.match(/暂无文件/g)?.length, 3);
  assert.doesNotMatch(html, /No files yet/);
});

test('VikingBot custom children follow the shared language', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'en-US' },
      h(VikingBot, { messages: [], locale: 'zh-CN' }, tree()),
    ),
  );
  assert.match(html, /No files yet/);
  assert.doesNotMatch(html, /暂无文件/);
});

test('ScopeSwitcher and its selectors use the shared language for errors and markup', async () => {
  await initI18n('en');
  const selector = (key, locale) =>
    h(ScopeSelector, {
      key,
      locale,
      kind: 'selectable',
      identity: { key },
      data: { selectedId: '', options: [] },
      state: { visible: true, error: true },
    });
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'en-US' },
      h(
        ScopeSwitcher,
        { locale: 'zh-CN' },
        selector('a'),
        selector('b', 'en-US'),
      ),
    ),
  );
  assert.equal(html.match(/Unable to load options/g)?.length, 2);
  assert.doesNotMatch(html, /选项加载失败/);
  assert.match(html, /lang="en-US"/);
});

test('ScopeCascade uses the shared language for level names when locale is omitted', async () => {
  await initI18n('zh');
  const level = {
    getSnapshot: () => ({
      options: [],
      enabled: true,
      loading: false,
      error: null,
      scopeKey: '',
    }),
    subscribe: () => () => {},
  };
  const html = render(
    h(
      OpenVikingProvider,
      { locale: 'en-US' },
      h(ScopeCascade, { controller: { levels: [level, level, level] } }),
    ),
  );
  assert.match(html, /知识库/);
  assert.match(html, /数据空间/);
  assert.match(html, /用户/);
});
