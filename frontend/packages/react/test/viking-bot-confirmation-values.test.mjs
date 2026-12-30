import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { VikingBotConfirmation } from './viking-bot-confirmation-fixture.mjs';

test('truncated text and URI lists reveal the complete row value', async () => {
  const rows = [
    { label: 'Name', value: 'Wiki' },
    {
      label: 'Source',
      value: 'viking://resources/my%20project\nviking://resources/reports',
    },
    {
      label: 'Instructions',
      value: 'Keep all citations and source details\nAdd an index.',
    },
    { label: 'Custom', value: h('a', { href: '#details' }, 'Details') },
  ];
  const prototype = window.Element.prototype;
  const clientWidth = Object.getOwnPropertyDescriptor(prototype, 'clientWidth');
  const scrollWidth = Object.getOwnPropertyDescriptor(prototype, 'scrollWidth');
  Object.defineProperties(prototype, {
    clientWidth: { configurable: true, get: () => 16 },
    scrollWidth: {
      configurable: true,
      get() {
        return this.textContent.length;
      },
    },
  });
  try {
    const view = await mount(h(VikingBotConfirmation, { rows }));
    try {
      const [short, list, instructions] = view.container.querySelectorAll(
        '.ov-viking-bot__confirmation-value-text',
      );
      assert.equal(short.tabIndex, -1);
      assert.equal(
        list.textContent,
        'viking://resources/my project\nviking://resources/reports',
      );
      assert.equal(
        view.container.querySelector('a[href="#details"]')?.textContent,
        'Details',
      );

      for (const [index, trigger] of [list, instructions].entries()) {
        assert.equal(trigger.hasAttribute('data-truncated'), true);
        assert.equal(trigger.tabIndex, 0);
        await act(async () => {
          trigger.focus();
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.equal(
          document.querySelector('[role=tooltip]')?.textContent,
          rows[index + 1].value,
        );
        await act(async () => {
          trigger.blur();
          await new Promise((resolve) => setTimeout(resolve, 220));
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
        });
      }
    } finally {
      await view.unmount();
    }
  } finally {
    Object.defineProperties(prototype, { clientWidth, scrollWidth });
  }
});
