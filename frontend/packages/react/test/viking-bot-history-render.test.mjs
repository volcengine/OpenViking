import './helpers/arco-node.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { VikingBot } from '@openviking/react';
import { groupByActivity } from './helpers/internal-hooks.mjs';
import { mount, settle } from './helpers/module-dom.mjs';
async function find(view, selector) {
  for (let i = 0; i < 160; i++) {
    const node = view.container.querySelector(selector);
    if (node) return node;
    await settle();
  }
  assert.fail('No ' + selector);
}
test('history preserves per-iteration tool results, result tasks and the original action owner', async (t) => {
  t.mock.getter(HTMLElement.prototype, 'offsetHeight', function () {
    return this.getAttribute('role') === 'log' ? 480 : 0;
  });
  const parts = [1, 2].flatMap((i) => [
    { type: 'iteration', iteration: i },
    {
      type: 'tool',
      id: 'reuse',
      name: 'call' + i,
      groupId: 'g' + i,
      status: 'running',
    },
    {
      type: 'tool_result',
      id: 'reuse',
      groupId: 'g' + i,
      name: 'call' + i,
      output: 'output-' + i,
      tasks: [{ id: 'job-' + i, status: 'running', kind: 'resource' }],
    },
  ]);
  const messages = [
    { id: 'a', role: 'assistant', parts },
    {
      id: 'b',
      role: 'assistant',
      parts: [{ type: 'text', text: 'complete' }],
      action: { key: 'retry' },
    },
  ];
  const view = await mount(h(VikingBot, { messages }));
  try {
    await find(view, '.ov-viking-bot__message');
    for (let n = 0; n < 8; n++) {
      const b = view.container.querySelector('[aria-expanded=false]');
      if (!b) break;
      await act(async () => b.click());
      await settle();
    }
    for (const i of [1, 2]) {
      assert.ok(view.container.textContent.includes('output-' + i));
      assert.ok(view.container.textContent.includes('job-' + i));
    }
    assert.ok(
      !view.container.querySelector('.ov-viking-bot__message-action:enabled'),
    );
    const calls = [];
    await view.render(
      h(VikingBot, {
        messages,
        onMessageAction: (...args) => calls.push(args),
      }),
    );
    await act(async () =>
      view.container.querySelector('.ov-viking-bot__message-action').click(),
    );
    assert.deepEqual(calls, [['b', 'retry']]);
  } finally {
    await view.unmount();
  }
});

test('activity blocks keep independent tool results separate in either arrival order', () => {
  const reasoning = { type: 'reasoning', text: 'Reasoning', groupId: 'g' };
  const result = {
    type: 'tool_result',
    id: 'orphan',
    name: 'search',
    output: 'Result body',
    groupId: 'g',
  };
  for (const parts of [
    [reasoning, result],
    [result, reasoning],
  ]) {
    assert.deepEqual(
      groupByActivity(parts).map((block) => block.parts),
      parts.map((part) => [part]),
    );
  }
});
