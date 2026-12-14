import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode, useState } from 'react';
import { VikingBotSessionActions } from '@openviking/react/components/viking-bot';

test('session selection notifies once for current and different sessions', async () => {
  const selected = [];
  function Host() {
    const [activeKey, setCurrent] = useState('first');
    return h(VikingBotSessionActions, {
      sessions: {
        activeKey,
        items: [
          { id: 'first', title: 'First' },
          { id: 'second', title: 'Second' },
        ],
        onNew() {},
        onActiveChange(id) {
          selected.push(id);
          setCurrent(id);
        },
      },
    });
  }
  const app = await mount(h(StrictMode, null, h(Host)));
  const trigger = app.container.querySelector('[aria-haspopup="menu"]');
  const choose = async (title) => {
    await act(() => trigger.click());
    const option = [
      ...document.querySelectorAll('.ov-viking-bot__history-option'),
    ].find((node) => node.textContent === title);
    await act(() => option.click());
    assert.equal(document.querySelector('[role=menu]'), null);
    assert.equal(document.activeElement, trigger);
  };
  try {
    await choose('First');
    assert.deepEqual(selected, ['first']);
    await choose('Second');
    assert.deepEqual(selected, ['first', 'second']);
    await choose('Second');
    assert.deepEqual(selected, ['first', 'second', 'second']);
  } finally {
    await app.unmount();
  }
});
