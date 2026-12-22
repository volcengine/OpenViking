import { initI18n } from './helpers/internal-i18n.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { mount } from './helpers/module-dom.mjs';

const { MessageFooter, createMessageDebugText, resolveVikingBotLabels } =
  await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-message-debug.js'))
  );
const early = '2026-11-19T14:02:00.000Z';
const late = '2026-11-19T14:03:00.000Z';

const assistant = (id, createdAt, extra = {}) => ({
  id,
  role: 'assistant',
  turnId: 'turn-1',
  createdAt,
  parts: [{ type: 'text', text: `Private body: ${id}` }],
  ...extra,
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
      labels: resolveVikingBotLabels(),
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
  await initI18n('zh');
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

test('message copy waits for the writer, rejects false results and permits retry', async () => {
  const pending = Promise.withResolvers();
  let attempts = 0;
  const view = await renderFooter(userMessage, {
    onCopy: () => (++attempts === 1 ? pending.promise : Promise.resolve()),
  });
  try {
    const copy = view.container.querySelector('.ov-viking-bot__copy');
    await act(async () => {
      copy.click();
      copy.click();
    });
    assert.equal(attempts, 1);
    assert.equal(copy.hasAttribute('data-copied'), false);
    await act(async () => pending.resolve(false));
    assert.equal(copy.hasAttribute('data-copied'), false);
    await act(async () => copy.click());
    assert.equal(attempts, 2);
    assert.equal(copy.getAttribute('data-copied'), 'true');
  } finally {
    await view.unmount();
  }
});

test('message controls stay accessible without joining the live reply', async () => {
  await initI18n('en');
  const view = await renderFooter(reply, { showTime: false });
  try {
    const button = view.container.querySelector(
      'button[aria-label="Copy message"]',
    );
    assert.ok(button);
    assert.ok(button.closest('[aria-live="off"]'));
    assert.equal(button.closest('[aria-hidden="true"]'), null);
    button.focus();
    assert.equal(document.activeElement, button);
    await act(async () => button.click());
    assert.deepEqual(view.copied, ['Private body: reply']);
    const feedback = view.container.querySelectorAll('[role="status"]');
    assert.equal(feedback.length, 1);
    assert.ok(feedback[0].textContent.trim());
  } finally {
    await view.unmount();
  }
});
