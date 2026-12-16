import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import { ContextPicker } from './helpers/internal-hooks.mjs';
import { VikingBot, Console } from '@openviking/react';
import { mount, settle, deferred } from './helpers/module-dom.mjs';

const row = (id) => ({
  kind: 'entry',
  id,
  name: id,
  depth: 0,
  uri: 'viking://resources/' + id,
  type: 'file',
});
const click = (node) => act(async () => node.click());
test('local selection survives paging and resets from the last confirmed value on reopen', async () => {
  let saved = [row('a')];
  const picker = (open, items, extra = {}) =>
    h(ContextPicker, {
      open,
      rows: items.map(row),
      multiple: true,
      defaultValue: saved,
      onConfirm: (v) => {
        saved = v;
      },
      onCancel() {},
      ...extra,
    });
  const view = await mount(picker(true, ['b']));
  const option = () => document.querySelector('[role=treeitem]');
  const confirm = () =>
    document.querySelector(
      '[role=dialog] button[type=submit],.ov-context-picker .arco-btn-primary',
    );
  try {
    await click(option());
    assert.equal(option().getAttribute('aria-selected'), 'true');
    await view.render(picker(true, ['c'], { confirming: true }));
    assert.ok(confirm().disabled);
    await view.render(picker(true, ['c']));
    await click(confirm());
    assert.deepEqual(
      saved.map((x) => x.name),
      ['a', 'b'],
    );
    await click(option());
    await view.render(picker(false, []));
    await view.render(picker(true, ['c']));
    assert.notEqual(option().getAttribute('aria-selected'), 'true');
    await view.render(picker(true, ['b']));
    assert.equal(option().getAttribute('aria-selected'), 'true');
  } finally {
    await view.unmount();
  }
});

test('messages alone stay read-only; local sends preserve newer drafts and isolate sessions', async () => {
  const ref = createRef();
  const calls = [];
  const pending = deferred();
  const send = (d) => {
    calls.push(d.text);
    return calls.length === 1 ? pending.promise : undefined;
  };
  const chat = (key) =>
    h(VikingBot, {
      messages: [],
      onSend: send,
      key,
      ref: ref,
    });
  const view = await mount(h(VikingBot, { messages: [] }));
  const button = () => view.container.querySelector('.ov-viking-bot__submit');
  const ready = async () => {
    for (let n = 0; n < 100 && !ref.current; n++)
      await act(() => new Promise((r) => setTimeout(r, 15)));
    assert.ok(ref.current, 'editable composer');
  };
  const text = async (value) => act(async () => ref.current.setText(value));
  try {
    assert.equal(button(), null);
    await view.render(chat('a'));
    await ready();
    await text('first');
    await click(button());
    assert.deepEqual(calls, ['first']);
    await text('second');
    assert.ok(button().disabled);
    await act(async () => pending.resolve());
    await click(button());
    assert.deepEqual(calls, ['first', 'second']);
    assert.ok(button().disabled);
    await text('private');
    await view.render(chat('b'));
    await ready();
    assert.ok(button().disabled);
  } finally {
    await view.unmount();
  }
});

test('a service without history retains only the new-session action', async () => {
  const service = {
    async createSession() {
      return { id: 'a', title: 'a' };
    },
    async *stream() {
      yield { type: 'complete', text: 'reply' };
    },
  };
  const view = await mount(h(Console, { chatOptions: { service } }));
  try {
    await settle();
    assert.equal(
      view.container.querySelector(
        '.ov-viking-bot__header-action[aria-expanded]',
      ),
      null,
    );
    assert.equal(
      view.container.querySelectorAll('.ov-viking-bot__header-action').length,
      1,
    );
  } finally {
    await view.unmount();
  }
});

test('a controlled draft stays host-owned and an explicit composer slot still wins', async () => {
  const editor = createRef();
  const sent = [];
  const view = await mount(
    h(VikingBotComposer, {
      value: 'preset',
      ref: editor,
      onChange() {},
      onSend: ({ text }) => sent.push(text),
    }),
  );
  try {
    for (let n = 0; n < 100 && !editor.current; n++)
      await act(() => new Promise((r) => setTimeout(r, 15)));
    const submit = () => view.container.querySelector('.ov-viking-bot__submit');
    await click(submit());
    assert.deepEqual(sent, ['preset']);
    assert.equal(submit().disabled, false);
    await view.render(
      h(VikingBot, { messages: [], onSend() {}, slots: { composer: false } }),
    );
    assert.equal(submit(), null);
  } finally {
    await view.unmount();
  }
});
