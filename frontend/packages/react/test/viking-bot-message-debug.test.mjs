import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mount } from './helpers/module-dom.mjs';

const {
  groupMessages,
  toRenderItems,
  createMessageDebugText,
  MessageFooter,
  resolveVikingBotLabels,
} = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-message-debug.js'))
);
const early = '2026-11-19T14:02:00.000Z';
const late = '2026-11-19T14:03:00.000Z';

test('message and session copy labels keep specific host overrides ahead of generic overrides and defaults', () => {
  const defaults = resolveVikingBotLabels('en-US');
  assert.equal(defaults.copyMessage, 'Copy message');
  assert.equal(defaults.copySessionId, 'Copy session ID');
  const generic = resolveVikingBotLabels('en-US', {
    copy: 'Copy from host',
    copied: 'Copied from host',
  });
  assert.equal(generic.copyMessage, generic.copy);
  assert.equal(generic.copySessionId, generic.copy);
  assert.equal(generic.messageCopied, generic.copied);
  assert.equal(generic.sessionIdCopied, generic.copied);

  const specific = resolveVikingBotLabels('en-US', {
    copy: generic.copy,
    copied: generic.copied,
    copyMessage: 'Copy this message',
    messageCopied: 'This message is copied',
    copySessionId: 'Copy this session ID',
    sessionIdCopied: '',
  });
  assert.equal(specific.copyMessage, 'Copy this message');
  assert.equal(specific.messageCopied, 'This message is copied');
  assert.equal(specific.copySessionId, 'Copy this session ID');
  assert.equal(specific.sessionIdCopied, '');
});
const assistant = (id, createdAt, extra = {}) => ({
  id,
  role: 'assistant',
  turnId: 'turn-1',
  createdAt,
  parts: [{ type: 'text', text: `Private body: ${id}` }],
  ...extra,
});
const debug = (message, messages, extra = {}) =>
  JSON.parse(
    createMessageDebugText({
      message,
      messages,
      isStreaming: false,
      ...extra,
    }),
  );

test('merged reply diagnostics use the displayed timestamp source without changing row or action ids', () => {
  for (const turnId of ['turn-1', undefined]) {
    const messages = [
      assistant('tool-step', early, {
        turnId,
        action: { key: 'step-action' },
        parts: [
          {
            type: 'tool',
            id: 'call-1',
            name: 'list',
            status: 'completed',
            output: 'Private tool output',
          },
        ],
      }),
      assistant('reply', late, { turnId, action: { key: 'reply-action' } }),
    ];
    const snapshot = structuredClone(messages);
    const [item] = toRenderItems(messages, undefined, groupMessages);
    assert.equal(item.id, 'tool-step');
    assert.equal(item.message.createdAt, late);
    assert.deepEqual(
      item.message.actions.map(({ messageId }) => messageId),
      ['tool-step', 'reply'],
    );
    const copied = debug(item.message, messages);
    assert.equal(copied.message.message_id, 'reply');
    assert.equal(copied.message.created_at, item.message.createdAt);
    assert.equal(copied.message.turn_id, turnId);
    assert.equal(copied.type, 'vikingbot_message_debug');
    assert.equal(copied.messages, undefined);
    assert.doesNotMatch(JSON.stringify(copied), /Private/);
    assert.deepEqual(messages, snapshot);
  }
});

test('missing segment dates retain the original date and its matching message id', () => {
  for (const [firstDate, lastDate, expected] of [
    [early, undefined, 'step'],
    [undefined, late, 'reply'],
  ]) {
    const messages = [
      assistant('step', firstDate),
      assistant('reply', lastDate),
    ];
    const [grouped] = groupMessages(messages);
    const copied = debug(grouped, messages);
    assert.equal(copied.message.message_id, expected);
    assert.equal(copied.message.created_at, grouped.createdAt);
    const [regrouped] = groupMessages([grouped]);
    assert.deepEqual(debug(regrouped, messages).message, copied.message);
  }
});

test('stream insertion keeps timestamp sources on their own side even with repeated dates and turn ids', () => {
  const messages = [
    assistant('step-a', early),
    assistant('reply-a', late),
    assistant('step-b', early),
    assistant('reply-b', late),
  ];
  const items = toRenderItems(
    messages,
    { parts: [], insertIndex: 2 },
    groupMessages,
  );
  assert.deepEqual(
    items.map(({ id }) => id),
    ['step-a', '__streaming__', 'step-b'],
  );
  for (const [index, expected] of [
    [0, 'reply-a'],
    [2, 'reply-b'],
  ]) {
    const copied = debug(items[index].message, messages, { isStreaming: true });
    assert.equal(copied.message.message_id, expected);
    assert.equal(copied.message.created_at, items[index].message.createdAt);
    assert.equal(copied.session.is_streaming, true);
  }
});

test('user dates still copy all currently loaded original message metadata', () => {
  const user = {
    id: 'user',
    role: 'user',
    createdAt: early,
    parts: [{ type: 'text', text: 'Private question' }],
  };
  const messages = [user, assistant('step', early), assistant('reply', late)];
  const [item] = toRenderItems(messages, undefined, groupMessages);
  const copied = debug(item.message, messages, {
    context: { sessionId: 'session' },
  });
  assert.equal(copied.type, 'vikingbot_loaded_session_debug');
  assert.equal(copied.message.message_id, 'user');
  assert.equal(copied.scope, 'loaded_messages');
  assert.equal(copied.session.session_id, 'session');
  assert.deepEqual(
    copied.messages.map(({ message_id, created_at }) => [
      message_id,
      created_at,
    ]),
    [
      ['user', early],
      ['step', early],
      ['reply', late],
    ],
  );
  assert.doesNotMatch(JSON.stringify(copied), /Private/);
});

// 日期是纯文本，双击才复制；单击不触发。
const doubleClick = (element) =>
  act(() =>
    element.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true })),
  );

test('timestamp copy keeps feedback through rerenders and reads the latest diagnostics on double click', async () => {
  const copied = [];
  const message = assistant('message-a', early);
  const render = (mode, sessionId = 'session-a') =>
    createElement(MessageFooter, {
      message,
      showTime: true,
      debugSource: JSON.stringify([sessionId, message.id]),
      debugText: () => debugText(mode, sessionId),
      labels: {
        copyMessageDebug: 'Copy message diagnostics',
        debugCopied: 'Diagnostic information copied',
      },
      onCopy: (text) => copied.push(JSON.parse(text)),
    });
  const debugText = (mode, sessionId) =>
    createMessageDebugText({
      message,
      messages: [message],
      context: { sessionId, mode },
      isStreaming: true,
    });
  const view = await mount(render('initial'));
  const date = () => view.container.querySelector('time');
  const copy = () => doubleClick(date());
  try {
    await copy();
    const surface = document.querySelector('.ov-path-copy-feedback');
    assert.equal(surface?.textContent, 'Diagnostic information copied');
    await view.render(render('updated'));
    assert.equal(document.querySelector('.ov-path-copy-feedback'), surface);
    await copy();
    assert.deepEqual(
      copied.map(({ session }) => session.mode),
      ['initial', 'updated'],
    );
    await view.render(render('updated', 'session-b'));
    assert.equal(document.querySelector('.ov-path-copy-feedback'), null);
  } finally {
    await view.unmount();
  }
});

// 直接渲染消息脚标。不要在夹具里导出消息行：它经 BubbleTools 引入
// @arco-design/web-react/es/Dropdown 这类目录式导入，测试构建把它留作外部依赖，
// Node ESM 加载会报 ERR_UNSUPPORTED_DIR_IMPORT，整个夹具都无法加载。
const labels = resolveVikingBotLabels('zh-CN');
const userMessage = {
  id: 'user',
  role: 'user',
  createdAt: early,
  parts: [{ type: 'text', text: 'Private question' }],
};
const reply = assistant('reply', late);
const footerDebugText = (message) => () =>
  createMessageDebugText({
    message,
    messages: [userMessage, reply],
    context: { sessionId: 'session' },
    isStreaming: false,
  });
async function renderFooter(message, extra = {}) {
  const copied = [];
  const view = await mount(
    createElement(MessageFooter, {
      message,
      labels,
      showTime: true,
      debugText: footerDebugText(message),
      onCopy: (text) => copied.push(text),
      ...extra,
    }),
  );
  return {
    ...view,
    copied,
    date: view.container.querySelector('.ov-viking-bot__message-footer time'),
  };
}

test('message dates are plain text that copies diagnostics on double click only', async () => {
  for (const [message, type] of [
    [userMessage, 'vikingbot_loaded_session_debug'],
    [reply, 'vikingbot_message_debug'],
  ]) {
    const view = await renderFooter(message);
    try {
      const { date } = view;
      // 内部入口：不是按钮，不进入 Tab 顺序，也没有无障碍名称。
      assert.equal(date.tagName, 'TIME');
      assert.equal(date.closest('button'), null);
      assert.equal(date.getAttribute('aria-label'), null);
      assert.equal(date.tabIndex, -1);
      date.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(document.querySelectorAll('[role="tooltip"]').length, 0);
      // 单击不触发，避免误复制。
      await act(() => date.click());
      assert.equal(view.copied.length, 0);
      await doubleClick(date);
      assert.equal(view.copied.length, 1);
      assert.equal(JSON.parse(view.copied[0]).type, type);
      assert.equal(JSON.parse(view.copied[0]).session.session_id, 'session');
      assert.match(
        document.querySelector('.ov-path-copy-feedback')?.textContent ?? '',
        /已复制/,
      );
    } finally {
      await view.unmount();
    }
  }
});

test('the regular copy action still copies on a single click with its hover hint', async () => {
  const view = await renderFooter(userMessage, { debugText: undefined });
  try {
    assert.equal(view.date.tagName, 'TIME');
    const copy = view.container.querySelector('.ov-viking-bot__copy');
    assert.ok(copy);
    copy.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(document.querySelectorAll('[role="tooltip"]').length > 0);
    await act(() => copy.click());
    assert.equal(view.copied.length, 1);
  } finally {
    await view.unmount();
  }
});
