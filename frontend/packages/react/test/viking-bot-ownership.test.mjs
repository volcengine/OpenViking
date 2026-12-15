import './helpers/arco-node.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { Console, VikingBot } from '@openviking/react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction';
import { mount, settle } from './helpers/module-dom.mjs';

window.Range.prototype.getClientRects = () => [];
window.Range.prototype.getBoundingClientRect = () => new window.DOMRect();
const editor = '[role="textbox"][contenteditable]';
const send = '.ov-viking-bot__submit';
const render = (conversation, props = {}) =>
  h(Console, { modes: ['conversation'], conversation, ...props });
async function find(view, selector) {
  for (let i = 0; i < 160; i++) {
    const node = view.container.querySelector(selector);
    if (node) return node;
    await settle();
  }
  assert.fail('No ' + selector);
}
async function type(view, text) {
  const node = await find(view, editor);
  await settle();
  await act(async () => {
    node.focus();
    node.querySelector('p').textContent = text;
    node.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
  });
}
test('host Console owns only explicit drafts, isolates list and account changes and ignores late success', async () => {
  const sent = [];
  const pending = Promise.withResolvers();
  const onSend = async ({ text }) => {
    sent.push(text);
    if (sent.length === 1) await pending.promise;
  };
  const chat = (listKey, scopeKey = 'x', id) =>
    render(
      {
        listKey,
        messages: [],
        onSend,
        sessions: id ? { activeKey: id, onNew() {} } : undefined,
      },
      { scopeKey },
    );
  const view = await mount(chat('a'));
  try {
    await type(view, 'old');
    await act(async () => view.container.querySelector(send).click());
    await view.render(chat('b'));
    assert.equal((await find(view, editor)).textContent, '');
    await view.render(chat('a'));
    await type(view, 'new');
    await act(async () => pending.resolve());
    assert.equal((await find(view, editor)).textContent, 'new');
    await act(async () => view.container.querySelector(send).click());
    assert.deepEqual(sent, ['old', 'new']);
    assert.equal((await find(view, editor)).textContent, '');
    await type(view, 'private');
    await view.render(chat('a', 'y', 'one'));
    assert.equal((await find(view, editor)).textContent, '');
    await type(view, 'one');
    await view.render(chat('a', 'y', 'two'));
    assert.equal((await find(view, editor)).textContent, '');
    await type(view, 'only-y');
    await view.render(chat('a', 'z', 'two'));
    assert.equal((await find(view, editor)).textContent, '');
  } finally {
    await view.unmount();
  }
});
test('a host transcript shows no inert editor and a fixed value is not editable', async () => {
  const view = await mount(
    render({ messages: [], slots: { emptyState: 'ready' } }),
  );
  try {
    await find(view, '.ov-viking-bot__empty');
    assert.ok(
      !view.container.querySelector('.ov-viking-bot__composer-slot > *'),
    );
    await view.render(h(VikingBotComposer, { value: 'fixed', onSend() {} }));
    assert.equal(
      (await find(view, editor)).getAttribute('contenteditable'),
      'false',
    );
  } finally {
    await view.unmount();
  }
});
test('custom prompts fill locally unless overridden and notifications do not take ownership', async () => {
  const service = {
    async createSession() {
      return 'one';
    },
    async *stream() {},
  };
  const calls = [];
  const prompt = { id: 'a', label: 'Example', prompt: 'body' };
  const chat = (notify, override) =>
    render(
      { quickInputs: [prompt], onQuickInputSelect: override },
      { chatOptions: { service, onQuickInputSelect: notify } },
    );
  const view = await mount(chat());
  const choose = async () => {
    await find(view, editor);
    await settle();
    const b = [...view.container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Example',
    );
    assert.ok(b);
    await act(async () => b.click());
    await settle();
  };
  try {
    await choose();
    assert.equal((await find(view, editor)).textContent, 'body');
    await type(view, 'mine');
    const notify = () => calls.push('notified');
    await view.render(chat(notify));
    await choose();
    const text = (await find(view, editor)).textContent;
    assert.match(text, /mine/);
    assert.match(text, /body/);
    await view.render(chat(notify, () => calls.push('override')));
    await choose();
    assert.equal((await find(view, editor)).textContent, text);
    assert.deepEqual(calls, ['notified', 'override', 'notified']);
  } finally {
    await view.unmount();
  }
});
test('changing the question index within a flow resets the answer, rerendering the same question does not', async () => {
  const question = (index) =>
    h(VikingBotInteraction, {
      requestKey: 'form',
      request: {
        kind: 'text',
        step: { index, total: 2 },
        question: 'q' + index,
      },
      onSubmit() {},
    });
  const view = await mount(question(0));
  try {
    const field = await find(view, 'textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      ).set.call(field, 'keep');
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await view.render(question(0));
    assert.equal(view.container.querySelector('textarea').value, 'keep');
    await view.render(question(1));
    assert.equal(view.container.querySelector('textarea').value, '');
  } finally {
    await view.unmount();
  }
});
test('reusing a request ID in another session never restores the previous answer', async () => {
  const interaction = {
    requestKey: 'same',
    request: { kind: 'text', question: 'Q' },
    onSubmit() {},
  };
  for (const chat of [
    (activeKey) =>
      h(VikingBot, { messages: [], sessions: { activeKey }, interaction }),
    (listKey) => render({ messages: [], listKey, interaction }),
  ]) {
    const view = await mount(chat('a'));
    try {
      const field = await find(view, 'textarea');
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        ).set.call(field, 'private');
        field.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      assert.equal(field.value, 'private');
      await view.render(chat('b'));
      assert.equal((await find(view, 'textarea')).value, '');
    } finally {
      await view.unmount();
    }
  }
});
