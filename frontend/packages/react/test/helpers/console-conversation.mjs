import assert from 'node:assert/strict';
import { createElement as h, act } from 'react';
import { Console } from '@openviking/react';
import { mount, settle } from './module-dom.mjs';

export async function mountConversation(t, service, send) {
  const view = await mount(
    h(Console, {
      modes: ['conversation'],
      chatOptions: { service },
      conversation: {
        labels: { send, sessionHistory: 'test-history' },
      },
    }),
  );
  // jsdom lacks the Range geometry used when the editor scrolls to a selection.
  window.Range.prototype.getClientRects = () => [];
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect();
  // The virtualized list needs a visible viewport in jsdom.
  t.mock.getter(HTMLElement.prototype, 'offsetHeight', function () {
    return this.getAttribute('role') === 'log' ? 480 : 0;
  });

  t.after(async () => {
    await view.unmount();
    delete window.Range.prototype.getClientRects;
    delete window.Range.prototype.getBoundingClientRect;
  });
  const find = async (selector, text = '') => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const element = view.container.querySelector(selector);
      if (element?.textContent.includes(text)) return element;
      await settle();
    }
    assert.fail(`Missing ${selector} ${text}`);
  };

  const submit = async (text) => {
    const editor = await find('[role="textbox"][contenteditable]');
    // Let the lazy editor apply its initial value before the first input.
    await settle();
    await act(async () => {
      editor.focus();
      editor.querySelector('p').textContent = text;
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    });

    const button = await find(`button[aria-label="${send}"]:enabled`);
    await act(async () => button.click());
  };
  return { find, submit, container: view.container };
}
