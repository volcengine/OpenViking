import './helpers/arco-node.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initI18n } from '@openviking/react/i18n';
import { act, createElement as h } from 'react';
import {
  VikingBotComposer,
  VikingBot,
} from '@openviking/react/components/viking-bot';
import { mount, settle } from './helpers/module-dom.mjs';

async function find(host, selector) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const node = host.container.querySelector(selector);
    if (node) return node;
    await settle();
  }
  assert.fail(
    'Missing ' + selector + ' in ' + host.container.textContent.slice(0, 100),
  );
}

test('the message log is named and defers live updates while the assistant streams', async () => {
  const view = (streaming) =>
    h(VikingBot, {
      messages: [
        {
          id: 'answer',
          role: 'assistant',
          streaming,
          parts: [{ type: 'text', text: 'Answer' }],
        },
      ],
    });
  await initI18n('en');
  const host = await mount(view(true));
  try {
    const log = await find(host, '[role="log"]');
    assert.equal(log.getAttribute('aria-label'), 'Conversation messages');
    await act(async () => {
      await initI18n('zh');
    });
    assert.equal(log.getAttribute('aria-label'), '对话消息');
    assert.equal(log.getAttribute('aria-live'), 'polite');
    assert.equal(log.getAttribute('aria-busy'), 'true');
    await host.render(view(false));
    assert.equal(
      (await find(host, '[role="log"]')).getAttribute('aria-busy'),
      'false',
    );
  } finally {
    await host.unmount();
    await initI18n('en');
  }
});

test('the editor exposes its current label and multi-line input state', async () => {
  const view = (placeholder, disabled = false) =>
    h(VikingBotComposer, {
      labels: { placeholder },
      status: disabled ? 'disabled' : undefined,
      onSend: () => {},
    });
  const host = await mount(view('Write a message'));
  try {
    const box = await find(host, '[role="textbox"][contenteditable]');
    assert.equal(box.getAttribute('aria-label'), 'Write a message');
    assert.equal(box.getAttribute('aria-multiline'), 'true');
    await host.render(view('输入消息', true));
    assert.equal(box.getAttribute('aria-label'), '输入消息');
    assert.equal(box.getAttribute('aria-disabled'), 'true');
  } finally {
    await host.unmount();
  }
});
