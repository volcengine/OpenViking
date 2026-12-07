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

export {
  FileBrowserActionBar,
  FilePreview,
  FileTree,
  OpenVikingProvider,
  ScopeCascade,
  act,
  assert,
  cases,
  getI18n,
  h,
  initI18n,
  mount,
  previewTabs,
  render,
  renderMarkup,
  test,
};
