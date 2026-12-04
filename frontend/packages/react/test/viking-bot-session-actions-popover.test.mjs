import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { mount } from './helpers/module-dom.mjs';
import { VikingBotSessionActions } from '@openviking/react/components/viking-bot';
import { sizePopup } from './helpers/popup-dom.mjs';

test('session history retains the full trigger geometry and session actions expose a tooltip', async () => {
  const view = await mount(
    createElement(
      'div',
      { style: { overflowX: 'auto' } },
      createElement(VikingBotSessionActions, {
        sessions: { items: [], onSelect() {}, onNew() {} },
      }),
    ),
  );
  try {
    const scrollport = view.container.firstElementChild;
    scrollport.getBoundingClientRect = () =>
      new window.DOMRect(28, 20, 336, 300);
    Object.defineProperties(scrollport, {
      clientWidth: { value: 336 },
      clientHeight: { value: 300 },
    });
    const anchor = scrollport.querySelector('.ov-viking-bot__popover-anchor');
    const button = anchor.querySelector('button');
    button.getBoundingClientRect = () => new window.DOMRect(28, 60, 625, 32);
    button.getClientRects = () => [button.getBoundingClientRect()];
    await act(() => button.click());
    const surface = document.querySelector('.ov-viking-bot__history-popover');
    assert.ok(surface);
    sizePopup(surface);
    await act(async () => {
      window.dispatchEvent(new window.Event('resize'));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(button.classList.contains('arco-popover-open'), true);
    assert.equal(surface.style.left, '453px');

    await act(() => button.click());
    const newSession = scrollport.querySelectorAll('button')[1];
    newSession.getBoundingClientRect = () =>
      new window.DOMRect(28, 60, 625, 32);
    await act(async () => {
      newSession.dispatchEvent(
        new window.MouseEvent('mouseover', { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 330));
    });
    const tooltip = document.querySelector('[role="tooltip"]');
    assert.ok(tooltip);
    assert.equal(tooltip.textContent, 'New session');
    assert.ok(tooltip.closest('.arco-tooltip'));
  } finally {
    await view.unmount();
  }
});
