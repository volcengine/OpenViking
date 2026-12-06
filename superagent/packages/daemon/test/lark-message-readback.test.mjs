// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LarkMessageReadBack, applyMessageVersion, orderedEmit, readBackWanted } from '../src/lark-message-readback.mjs';

const BOT = 'ou_bot000000000000';

function envelope(overrides = {}) {
  return {
    protocol_version: 1,
    type: 'EVENT',
    connector: 'lark',
    instance: 'lark',
    id: 'evt-1',
    kind: 'message.created',
    occurred_at: 1_000,
    subject: { type: 'conversation', id: 'oc_chat1' },
    actor: { id: 'ou_user1', type: 'user' },
    content: { title: '', text: 'v我50', attachments: [] },
    conversation: { id: 'oc_chat1', type: 'p2p', tenant_id: 't1', thread_id: null },
    message: { id: 'om_message1', type: 'text', parent_id: null, root_id: null, thread_root_id: null, mentions: [] },
    reply_route: { action: 'message.reply', input: { message_id: 'om_message1' } },
    data: { supported: true },
    ...overrides,
  };
}

const mentioned = (id) => [{ id, key: '@_user_1', name: 'bot' }];

test('only a private or a calling group text message is read back', () => {
  assert.equal(readBackWanted(envelope(), BOT), true);
  assert.equal(readBackWanted(envelope({
    conversation: { id: 'oc_chat1', type: 'group', tenant_id: 't1' },
    message: { ...envelope().message, mentions: mentioned(BOT) },
  }), BOT), true);
  assert.equal(readBackWanted(envelope({
    conversation: { id: 'oc_chat1', type: 'group', tenant_id: 't1' },
    message: { ...envelope().message, mentions: [...mentioned(BOT), ...mentioned('ou_other00000000000')] },
  }), BOT), true);
  assert.equal(readBackWanted(envelope({
    conversation: { id: 'oc_chat1', type: 'group', tenant_id: 't1' },
    message: { ...envelope().message, mentions: mentioned('ou_other00000000000') },
  }), BOT), false);
  assert.equal(readBackWanted(envelope({
    conversation: { id: 'oc_chat1', type: 'group', tenant_id: 't1' },
  }), BOT), false);
  assert.equal(readBackWanted(envelope({ actor: { id: 'ou_bot2', type: 'bot' } }), BOT), false);
  assert.equal(readBackWanted(envelope({ message: { ...envelope().message, type: 'post' } }), BOT), false);
  assert.equal(readBackWanted(envelope({ message: { ...envelope().message, type: 'image' } }), BOT), false);
  assert.equal(readBackWanted(envelope({ message: { ...envelope().message, id: 'not-a-message' } }), BOT), false);
  assert.equal(readBackWanted(envelope({ kind: 'message.edited' }), BOT), false);
  assert.equal(readBackWanted(envelope({ kind: 'message.reaction.created' }), BOT), false);
  assert.equal(readBackWanted(null, BOT), false);
});

test('a newer version replaces the text and records its update time', () => {
  const original = envelope();
  const refreshed = applyMessageVersion(original, { id: 'om_message1', chatId: 'oc_chat1', updatedAt: 5_000, text: 'v我60' });
  assert.equal(refreshed.content.text, 'v我60');
  assert.equal(refreshed.data.message_updated_at, 5_000);
  // The rest of the event still says which message this is and where it lives.
  assert.equal(refreshed.message.id, 'om_message1');
  assert.equal(refreshed.conversation.id, 'oc_chat1');
  assert.equal(refreshed.occurred_at, 1_000);
  assert.equal(original.content.text, 'v我50');
});

test('a version that is not newer, not in the same chat, or unchanged is ignored', () => {
  const original = envelope();
  const same = (version) => assert.equal(applyMessageVersion(original, version), original);
  same({ id: 'om_message1', chatId: 'oc_chat1', updatedAt: 1_000, text: 'v我60' });
  same({ id: 'om_message1', chatId: 'oc_chat1', updatedAt: 900, text: 'v我60' });
  same({ id: 'om_message1', chatId: 'oc_other1', updatedAt: 5_000, text: 'v我60' });
  same({ id: 'om_message1', chatId: 'oc_chat1', updatedAt: 5_000, text: 'v我50' });
  same({ id: 'om_message1', chatId: 'oc_chat1', updatedAt: 5_000, text: '' });
  same({ id: 'om_message1', chatId: 'oc_chat1', updatedAt: Number.NaN, text: 'v我60' });
  same(null);
});

test('the lookup runs for one addressed message and applies the edited text', async () => {
  const calls = [];
  const readBack = new LarkMessageReadBack({
    lookup: async (ids) => {
      calls.push(ids);
      return [{ id: ids[0], chatId: 'oc_chat1', updatedAt: 4_000, text: 'v我60' }];
    },
    botId: () => BOT,
    now: () => 10_000,
  });
  const refreshed = await readBack.refresh(envelope());
  assert.deepEqual(calls, [['om_message1']]);
  assert.equal(refreshed.content.text, 'v我60');
  assert.equal(refreshed.data.message_updated_at, 4_000);
});

test('a message nobody will answer costs no lookup', async () => {
  let calls = 0;
  const readBack = new LarkMessageReadBack({
    lookup: async () => { calls += 1; return []; },
    botId: () => BOT,
  });
  await readBack.refresh(envelope({
    conversation: { id: 'oc_chat1', type: 'group', tenant_id: 't1' },
  }));
  await readBack.refresh(envelope({ kind: 'message.reaction.created' }));
  assert.equal(calls, 0);
});

test('a failed lookup leaves the text alone and pauses the next reads', async () => {
  let clock = 10_000;
  let calls = 0;
  const readBack = new LarkMessageReadBack({
    lookup: async () => { calls += 1; throw new Error('lark-cli exited 1'); },
    botId: () => BOT,
    now: () => clock,
  });
  const first = await readBack.refresh(envelope());
  assert.equal(first.content.text, 'v我50');
  assert.equal(calls, 1);
  // A message arriving inside the pause is written unchanged, without a call.
  await readBack.refresh(envelope({ message: { ...envelope().message, id: 'om_message2' } }));
  assert.equal(calls, 1);
  // After the pause a retry is attempted.
  clock += 30_000;
  await readBack.refresh(envelope());
  assert.equal(calls, 2);
});

test('a throttled lookup holds off longer than an ordinary failure', async () => {
  let clock = 10_000;
  let calls = 0;
  const readBack = new LarkMessageReadBack({
    lookup: async () => { calls += 1; throw new Error('request trigger frequency limit (429)'); },
    botId: () => BOT,
    now: () => clock,
  });
  await readBack.refresh(envelope());
  clock += 30_000;
  await readBack.refresh(envelope());
  assert.equal(calls, 1);
  clock += 30_000;
  await readBack.refresh(envelope());
  assert.equal(calls, 2);
});

test('a lookup that does not answer in time leaves the event as it was', async () => {
  let calls = 0;
  const readBack = new LarkMessageReadBack({
    lookup: () => { calls += 1; return new Promise(() => {}); },
    botId: () => BOT,
    timeoutMs: 20,
  });
  const refreshed = await readBack.refresh(envelope());
  assert.equal(refreshed.content.text, 'v我50');
  assert.equal(calls, 1);
  // The timed-out call counts as a failure and pauses the next reads.
  const paused = await readBack.refresh(envelope({ message: { ...envelope().message, id: 'om_message2' } }));
  assert.equal(paused.content.text, 'v我50');
  assert.equal(calls, 1);
});

test('events are emitted in arrival order even when the first lookup is slower', async () => {
  const emitted = [];
  const emit = orderedEmit({
    refresh: async (value) => {
      if (value.id === 'evt-1') await new Promise((resolve) => setTimeout(resolve, 20));
      return { ...value, content: { ...value.content, text: `${value.content.text} (read ${value.id})` } };
    },
    write: (value) => emitted.push(value.content.text),
  });
  void emit(envelope({ id: 'evt-1' }));
  void emit(envelope({ id: 'evt-2' }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(emitted, ['v我50 (read evt-1)', 'v我50 (read evt-2)']);
});

test('a refresh that throws emits the original event and keeps the order', async () => {
  const emitted = [];
  const failures = [];
  const emit = orderedEmit({
    refresh: async (value) => {
      if (value.id === 'evt-1') throw new Error('lookup exploded');
      return { ...value, content: { ...value.content, text: 'v我60' } };
    },
    write: (value) => emitted.push(value.content.text),
    onError: (error) => failures.push(error.message),
  });
  void emit(envelope({ id: 'evt-1' }));
  void emit(envelope({ id: 'evt-2' }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(emitted, ['v我50', 'v我60']);
  assert.deepEqual(failures, ['lookup exploded']);
});
