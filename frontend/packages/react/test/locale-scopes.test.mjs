import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderMarkup } from './helpers/csr-render.mjs';
import { OpenVikingProvider } from '@openviking/react/client';
import { initI18n } from '@openviking/react/i18n';
import { FileTree } from '@openviking/react';

import { VikingBot } from '@openviking/react/components/viking-bot';
import { Console } from '@openviking/react/modules/console';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';

const tree = () => h(FileTree, { rows: [] });
const render = (node) => renderMarkup(node);

test('nested Providers share interface language', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(OpenVikingProvider, null, tree()),
      h(OpenVikingProvider, null, tree()),
      tree(),
    ),
  );
  assert.equal(html.match(/No files yet/g)?.length, 3);
  assert.doesNotMatch(html, /暂无文件/);
});

test('Console and host slots use the same language across the component tree', async () => {
  await initI18n('zh');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(Console, {
        defaultMode: 'command',
        slots: {
          toolbar: h('section', null, tree(), tree()),
        },
      }),
    ),
  );
  assert.equal(html.match(/暂无文件/g)?.length, 2);
  assert.doesNotMatch(html, /No files yet/);
  assert.match(html, /命令历史/);
});

test('conversation, header, footer and toolbar share the interface language', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(Console, {
        conversation: {
          slots: {
            headerActions: h('div', null, tree(), tree()),
            footer: tree(),
          },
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

test('VikingBot session controls share interface language with header actions and siblings', async () => {
  await initI18n('zh');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(VikingBot, {
        messages: [],
        sessions: { onNew() {} },
        slots: { headerActions: h('div', null, tree(), tree()) },
      }),
      tree(),
    ),
  );
  assert.equal(html.match(/暂无文件/g)?.length, 3);
  assert.doesNotMatch(html, /No files yet/);
});

test('VikingBot message slots follow the shared language', async () => {
  await initI18n('en');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(VikingBot, {
        messages: [],
        slots: { messageList: tree() },
      }),
    ),
  );
  assert.match(html, /No files yet/);
  assert.doesNotMatch(html, /暂无文件/);
});

test('Adjacent selectors use the shared language for errors and markup', async () => {
  await initI18n('en');
  const selector = (key) =>
    h(ScopeCascade, {
      levels: [
        {
          key,
          onSelectionChange() {},
          selectedKey: '',
          options: [],
          open: true,
          onOpenChange() {},
          state: { error: true },
        },
      ],
    });
  const html = render(
    h(OpenVikingProvider, null, h('div', null, selector('a'), selector('b'))),
  );
  assert.equal(html.match(/Unable to load options/g)?.length, 2);
  assert.doesNotMatch(html, /选项加载失败/);
});

test('ScopeCascade uses the shared language for level names', async () => {
  await initI18n('zh');
  const html = render(
    h(
      OpenVikingProvider,
      null,
      h(ScopeCascade, {
        loaders: {
          loadLibraries: async () => [],
          loadSpaces: async () => [],
          loadUsers: async () => [],
        },
      }),
    ),
  );
  assert.match(html, /知识库/);
  assert.match(html, /数据空间/);
  assert.match(html, /用户/);
});
