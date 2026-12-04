import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { OpenVikingProvider } from '@openviking/react/client';
import { renderMarkup } from './helpers/csr-render.mjs';
import { FileTree } from '@openviking/react/components/file-tree';
import { FilePreview } from '@openviking/react/components/file-preview';
import { FileBrowserActionBar } from '@openviking/react/components/file-browser-action-bar';
import { ScopeSelector } from '@openviking/react/components/scope-switcher';
import { CommandConsole } from '@openviking/react/components/command-console';
import {
  VikingBot,
  VikingBotMessageList,
  VikingBotSessionActions,
} from '@openviking/react/components/viking-bot';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { Console } from '@openviking/react/modules/console';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';
import { mount } from './helpers/module-dom.mjs';

const render = (Component, props) => renderMarkup(h(Component, props));
const previewTabs = [
  { kind: 'file', key: 'file', source: { content: '', fileName: 'empty.txt' } },
];
const cases = [
  [FileTree, { rows: [] }, '暂无文件', 'No files yet'],
  [FilePreview, { tabs: previewTabs }, '该文件为空', 'This file is empty'],
  [
    FileBrowserActionBar,
    { onConnectAgent() {}, onImportResources() {} },
    '导入资源',
    'Import resources',
  ],
  [
    ScopeSelector,
    {
      kind: 'selectable',
      identity: { key: 'test' },
      data: { selectedId: '', options: [] },
      state: { visible: true, error: true },
    },
    '选项加载失败',
    'Unable to load options',
  ],
  [
    CommandConsole,
    {
      records: [],
      value: '',
      commands: [{ name: 'ls', description: 'List', usage: 'ov ls' }],
      quickCommands: [{ name: 'ls', value: '' }],
    },
    'CLI 直接操作上下文',
    'Work directly with your context through the CLI',
  ],
  [VikingBot, { messages: [] }, '欢迎使用 VikingBot', 'Welcome to VikingBot'],
  [VikingBotMessageList, { messages: [] }, '开始对话', 'Start a conversation'],
  [
    VikingBotSessionActions,
    { sessions: { items: [], onNew() {}, onSelect() {} } },
    '新建会话',
    'New session',
  ],
  [
    FileBrowser,
    {},
    '从左侧选中一个文件预览',
    'Select a file on the left to preview it',
  ],
  [
    Console,
    { defaultMode: 'command' },
    'CLI 直接操作上下文',
    'Work directly with your context through the CLI',
  ],
];

for (const [Component, props, zh, en] of cases) {
  test(`${typeof Component === 'function' ? Component.name : Component.render.name} follows the shared language`, async () => {
    await initI18n();
    const chinese = render(Component, { ...props, locale: 'en-US' });
    assert.ok(chinese.includes(zh), chinese);
    assert.ok(!chinese.includes(en), chinese);
    await getI18n().changeLanguage('en');
    const english = renderMarkup(
      h(
        OpenVikingProvider,
        { locale: 'zh-CN' },
        h(Component, { ...props, locale: 'zh-CN' }),
      ),
    );
    assert.ok(english.includes(en), english);
  });
}

test('changing the shared language updates copy while preserving host overrides', async () => {
  await initI18n();
  const props = {
    onConnectAgent() {},
    onImportResources() {},
    labels: { connectAgent: 'Host agent' },
  };
  const view = await mount(
    h(FileBrowserActionBar, { ...props, locale: 'zh-CN' }),
  );
  assert.equal(view.container.textContent, 'Host agent导入资源');
  await act(() => getI18n().changeLanguage('en'));
  assert.equal(view.container.textContent, 'Host agentImport resources');
  await view.unmount();
});

test('tree directory descriptions and per-key overrides use the selected language', async () => {
  await initI18n();
  const props = {
    locale: 'zh-CN',
    rows: [
      {
        kind: 'entry',
        id: 'u',
        uri: 'viking://user/alice',
        name: 'alice',
        type: 'directory',
        depth: 0,
      },
    ],
    labels: { retry: 'Host retry', info: { description: { memories: '' } } },
  };
  assert.match(render(FileTree, props), /当前用户的上下文数据/);
  assert.doesNotMatch(
    render(FileTree, props),
    /Context data for the current user/,
  );
  assert.match(
    render(FileTree, {
      ...props,
      labels: { info: { description: { userRoot: 'Host description' } } },
    }),
    /Host description/,
  );
});

test('preview tab copy overrides outer labels while remaining fields follow the shared language', async () => {
  await initI18n();
  const html = render(FilePreview, {
    locale: 'zh-CN',
    labels: { fileEmpty: 'Outer empty' },
    tabs: [{ ...previewTabs[0], labels: { fileEmpty: 'Tab empty' } }],
  });
  assert.match(html, /Tab empty/);
  assert.doesNotMatch(html, /Outer empty|This file is empty/);
  const loadingDelay = 200;
  const view = await mount(
    h(FilePreview, {
      locale: 'zh-CN',
      tabs: [{ ...previewTabs[0], loading: true }],
    }),
  );
  try {
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, loadingDelay));
    });
    assert.match(view.container.textContent, /加载中/);
  } finally {
    await view.unmount();
  }
});

test('undefined preview tab copy inherits outer or language defaults, while empty strings remain explicit', async () => {
  for (const [language, fallback] of [
    ['zh', '该文件为空'],
    ['en', 'This file is empty'],
  ]) {
    await initI18n(language);
    const props = {
      tabs: [{ ...previewTabs[0], labels: { fileEmpty: undefined } }],
    };
    assert.ok(render(FilePreview, props).includes(fallback));
    assert.match(
      render(FilePreview, { ...props, labels: { fileEmpty: 'Host empty' } }),
      /Host empty/,
    );
    const empty = render(FilePreview, {
      ...props,
      labels: { fileEmpty: 'Host empty' },
      tabs: [{ ...previewTabs[0], labels: { fileEmpty: '' } }],
    });
    assert.doesNotMatch(empty, /Host empty/);
    assert.ok(!empty.includes(fallback));
  }
});

test('ScopeCascade uses the shared language for default level names', async () => {
  await initI18n();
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
  const html = render(ScopeCascade, {
    locale: 'zh-CN',
    controller: { levels: [level, level, level] },
  });
  assert.match(html, /知识库/);
  assert.match(html, /数据空间/);
  assert.match(html, /用户/);
});
