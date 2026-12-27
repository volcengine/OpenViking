import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { act, createElement as h } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getI18n, initI18n } from './helpers/internal-i18n.mjs';
import { mount } from './helpers/module-dom.mjs';
const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);
const warning = () =>
  [...document.querySelectorAll('.arco-message-warning')].find(
    ({ style }) => style.opacity !== '0',
  ) ?? null;

test('native attachment validation uses Toast before accepting input and does not replay on language changes', async () => {
  await initI18n('en');
  let state;
  let draftChanges = 0;
  function Host() {
    state = useConversation({}, () => draftChanges++);
    return state.feedback;
  }
  const invalid = {
    text: 'Retain this draft',
    attachments: [
      {
        id: 'image',
        name: 'image.png',
        mimeType: 'image/png',
        previewUrl: 'http://example.com/image.png',
      },
    ],
  };
  const view = await mount(h(Host));
  try {
    await act(() => state.onSend(invalid));
    assert.match(warning().textContent, /HTTPS/);
    assert.equal(draftChanges, 0);
    assert.equal(state.messages.length, 0);
    assert.equal(state.sending, false);
    assert.equal(view.container.textContent, warning().textContent);
    const currentWarning = warning();
    await view.render(h(Host));
    assert.ok(
      warning() === currentWarning,
      'A parent render must not restart the notice',
    );
    assert.equal(
      Boolean(document.querySelector('.ov-notification--error')),
      false,
    );
    await act(() => warning().querySelector('.arco-message-close-btn').click());
    // Arco 先淡出，再收起高度；第二段动画结束后才会回调关闭。
    await act(() => delay(150));
    await act(() => delay(350));
    assert.equal(warning()?.textContent ?? null, null, 'warning was closed');
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(warning()?.textContent ?? null, null);
    await act(() => state.onSend(invalid));
    assert.match(warning().textContent, /图片/);
    assert.equal(draftChanges, 0);
  } finally {
    await view.unmount();
  }
});
