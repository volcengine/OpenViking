import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import { VikingBot } from '@openviking/react';
import { mount, deferred } from './helpers/module-dom.mjs';

test('temporarily removing the send callback cannot discard a rejected local draft', async () => {
  const ref = createRef();
  const pending = Promise.withResolvers();
  const attempts = [];
  const chat = (onSend) =>
    h(VikingBot, { messages: [], onSend, composerRef: ref });
  function send({ text }) {
    attempts.push(text);
    if (attempts.length === 1) return pending.promise;
  }
  const view = await mount(chat(send));
  async function ready() {
    for (let n = 0; n < 100 && !ref.current; n++)
      await act(() => new Promise((r) => setTimeout(r, 15)));
    assert.ok(ref.current);
  }
  const submit = () =>
    act(async () =>
      view.container.querySelector('.ov-viking-bot__submit').click(),
    );
  try {
    await ready();
    await act(async () => ref.current.setText('retry me'));
    await submit();
    await view.render(chat(undefined));
    await act(async () => pending.reject(new Error('offline')));
    await view.render(chat(send));
    await ready();
    await submit();
    assert.deepEqual(attempts, ['retry me', 'retry me']);
  } finally {
    await view.unmount();
  }
});

const click = (node) => act(async () => node.click());
test('rejected sends retain the local input and a retry clears it exactly once', async () => {
  const editor = createRef();
  const calls = [];
  const view = await mount(
    h(VikingBot, {
      messages: [],
      composerRef: editor,
      onSend: async ({ text }) => {
        calls.push(text);
        if (calls.length === 1) throw new Error('rejected');
      },
    }),
  );
  try {
    for (let n = 0; n < 100 && !editor.current; n++)
      await act(() => new Promise((r) => setTimeout(r, 15)));
    await act(async () => editor.current.setText('retain'));
    const send = () => view.container.querySelector('.ov-viking-bot__submit');
    await click(send());
    assert.equal(send().disabled, false);
    await click(send());
    assert.deepEqual(calls, ['retain', 'retain']);
    assert.equal(send().disabled, true);
  } finally {
    await view.unmount();
  }
});

test('late success after switching away and back cannot clear a new session draft', async () => {
  const ref = createRef(),
    pending = deferred(),
    calls = [];
  const chat = (key) =>
    h(VikingBot, {
      messages: [],
      sessions: {
        scopeKey: key,
        activeKey: 'a',
        onNew() {},
        onActiveChange() {},
      },
      composerRef: ref,
      onSend: ({ text }) => {
        calls.push(text);
        return calls.length === 1 ? pending.promise : undefined;
      },
    });
  const view = await mount(chat('one'));
  const submit = () => view.container.querySelector('.ov-viking-bot__submit');
  try {
    for (let n = 0; n < 100 && !ref.current; n++)
      await act(() => new Promise((r) => setTimeout(r, 15)));
    await act(async () => ref.current.setText('identical'));
    await click(submit());
    await view.render(chat('two'));
    await view.render(chat('one'));
    await act(async () => ref.current.setText('identical'));
    await act(async () => pending.resolve());
    assert.equal(submit().disabled, false);
    await click(submit());
    assert.deepEqual(calls, ['identical', 'identical']);
  } finally {
    await view.unmount();
  }
});
