// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { allowsDirectDelegation, updateDirectDelegation } from '../src/lark-delegation.mjs';
import { LarkMessageEdits } from '../src/lark-message-edits.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { chatEvent } from './event-fixture.mjs';
import { startMockEnv, textMessage } from './mock-env.mjs';

it('checks the owner of the receiving Lark account and leaves unrelated inputs alone', () => {
  const store = new Store(':memory:', {});
  try {
    const connectors = { owner: (id) => id === 'lark' ? { id: 'sender' } : null };
    const allow = (fields) => allowsDirectDelegation(store, connectors,
      { source: 'lark', connectorInstance: 'lark', chatType: 'p2p', senderType: 'user', senderId: 'sender', ...fields });
    store.setSetting('group_permissions', 'true');
    assert.equal(allow({ senderId: 'other' }), true);
    updateDirectDelegation(store, { ownerOnly: true, expected: 'initial' });
    store.setSetting('group_permissions', 'false');
    assert.equal(allow({}), true);
    assert.equal(allow({ senderType: 'bot' }), false);
    assert.equal(allow({ connectorInstance: 'lark-second' }), false);
    assert.equal(allow({ senderId: 'other' }), false);
    assert.equal(allow({ senderId: 'other', chatType: 'group' }), true);
    assert.equal(allow({ senderId: 'other', source: 'slack' }), true);
    assert.equal(allow({ source: 'timer', senderId: null }), true);
  } finally { store.close(); }
});

it('does not bypass private delegation when a previously assigned input is edited', () => {
  const store = new Store(':memory:', {});
  try {
    const original = chatEvent({ messageId: 'om_delegateEdit1' });
    const routed = [];
    const edits = new LarkMessageEdits({ store, connectors: { isOwner: () => false },
      router: (event) => routed.push(event), maxEventBytes: 100000 });
    store.setSetting('lark_direct_delegation', 'invalid');
    edits.routeEdit('t1', original, { chatId: original.chatId, updatedAt: Date.now() + 1000, text: 'changed' });
    assert.equal(routed.length, 1);
    assert.equal(routed[0].kind, 'message.edited');
  } finally { store.close(); }
});

it('routes Lark edits to the same worker and extends the watch after each new version', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-task-edits-'));
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const store = new Store(':memory:', logger);
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  let finishTurn;
  const executor = {
    start: () => ({ done: new Promise((resolve) => { finishTurn = resolve; }), stop() {} }),
  };
  const since = Date.now();
  let now = since;
  const tasks = new TaskManager({
    db: store.db, config: { workspace }, executor, inbox, now: () => now,
    lineFor: (row) => row.content,
  });
  t.after(() => {
    tasks.shutdown();
    inbox.stop();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const message = chatEvent({ messageId: 'om_request', createTimeMs: since, content: 'Check whether the skill is generic.' });
  store.ingest(message, null, since);
  store.ingest(chatEvent({ messageId: 'om_not_assigned', chatId: 'oc_other', chatType: 'group', createTimeMs: since }), null, since);
  const task = tasks.create({ rows: store.acceptedEvents(message.eventId, 'lark'), runtime: 'pi', title: 'Review the skill' });
  now += 30_000;
  let version = { id: message.messageId, chatId: 'oc_wrong_chat', updatedAt: now,
    text: 'Check whether the skill is generic. Also explain the score changes.' };
  let reads = 0;
  let lookupDelayMs = 0;
  const edits = new LarkMessageEdits({
    store, tasks, logger, maxEventBytes: 10_000, now: () => now,
    router: () => assert.fail('a task-owned edit should go to the worker'),
    connectors: {
      available: () => true,
      async invoke(connector, operation, input) {
        assert.deepEqual([connector, operation, input], ['lark', 'message.versions', { message_ids: [message.messageId] }]);
        reads += 1;
        now += lookupDelayMs;
        return [version];
      },
    },
  });

  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);
  version = { ...version, chatId: message.chatId };
  await edits.check();
  const [edit] = tasks.check(task.id);
  assert.equal(edit.text, version.text);
  const updated = store.inboundBySeq(edit.seq);
  assert.equal(updated.kind, 'message.task_edited');
  assert.equal(updated.messageId, message.messageId);
  assert.equal(updated.replyRoute.input.message_id, message.messageId);
  assert.equal(store.decisionFor('lark', updated.eventId).outcome, 'silent');
  const [original] = store.acceptedMessageEvents(message.messageId, 'lark');
  assert.equal(original.content, message.content);
  assert.equal(store.newerAcceptedSeq(original.scope_key, original.seq), null);
  assert.equal(store.decisionOutcome(original.seq), null);

  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);
  // The original window ended at 300 seconds. The first edit moved it to 330.
  // Start this lookup before the deadline and finish after it.
  now = since + 329_000;
  version = { ...version, updatedAt: since + 310_000, text: message.content };
  lookupDelayMs = 2_000;
  await edits.check();
  lookupDelayMs = 0;
  assert.deepEqual(tasks.check(task.id).map(({ text }) => text), [message.content]);

  finishTurn({ text: 'First report' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tasks.get(task.id).status, 'done');
  version = { ...version, updatedAt: ++now, text: 'One more correction to the original message.' };
  await edits.check();
  assert.equal(tasks.get(task.id).round, 2);
  assert.equal(tasks.roundOf(tasks.get(task.id)).origin_message, message.messageId);

  const latestAcceptedAt = now;
  now = latestAcceptedAt + 299_000;
  version = { ...version, updatedAt: now };
  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);

  // A newer timestamp with unchanged text did not extend the window.
  now = latestAcceptedAt + 300_001;
  version = { ...version, updatedAt: now, text: 'Outside the observation window.' };
  await edits.check();
  assert.equal(reads, 6);
  assert.deepEqual(tasks.check(task.id), []);
});

it('watches private messages and groups that address the bot without scanning group traffic', async (t) => {
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  const now = Date.now();
  const direct = chatEvent({ messageId: 'om_direct' });
  const group = chatEvent({ messageId: 'om_addressed', chatType: 'group', mentions: [{ id: 'ou_bot' }] });
  const unrelated = chatEvent({ messageId: 'om_background', chatType: 'group', mentions: [{ id: 'ou_someone_else' }] });
  for (const event of [direct, group, unrelated]) store.ingest(event, null, now);
  const lookedUp = [];
  const edits = new LarkMessageEdits({
    store, logger, now: () => now, botId: () => 'ou_bot',
    router: () => assert.fail('the lookup has no edits'),
    connectors: {
      available: () => true,
      async invoke(_connector, _operation, input) {
        lookedUp.push(...input.message_ids);
        return [];
      },
    },
  });
  await edits.check();
  assert.deepEqual(new Set(lookedUp), new Set(['om_direct', 'om_addressed']));
});

it('rotates full lookup batches and admits edits in update order within each batch', async (t) => {
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  const now = Date.now();
  const ids = Array.from({ length: 51 }, (_, i) => `om_batch_${String(i).padStart(2, '0')}`);
  for (const messageId of ids) store.ingest(chatEvent({ messageId, createTimeMs: now - 1_000 }), null, now);
  const batches = [];
  const edits = new LarkMessageEdits({
    store, logger, maxEventBytes: 10_000, now: () => now,
    router: (event) => store.ingest(normalizeEvent(event), null, now),
    connectors: {
      available: () => true,
      async invoke(_connector, _operation, { message_ids: selected }) {
        batches.push(selected);
        return [{ id: ids[0], updatedAt: now - 10 }, { id: ids[1], updatedAt: now - 20 }]
          .filter(({ id }) => selected.includes(id)).map((version) => ({ ...version, chatId: 'oc-chat', text: 'changed' }));
      },
    },
  });
  await edits.check();
  await edits.check();
  assert.deepEqual(batches.map((batch) => batch.length), [50, 50]);
  assert.deepEqual(new Set(batches.flat()), new Set(ids));
  const rows = store.db.prepare("SELECT message_id FROM connector_events WHERE kind = 'message.edited' ORDER BY seq").all();
  assert.deepEqual(rows.map(({ message_id }) => message_id), [ids[1], ids[0]]);
});

for (const scheduler of ['legacy', 'inbox', 'workers']) {
  it(`delivers an unassigned Lark edit to the primary agent and fences out the original in ${scheduler}`, async () => {
    const env = await startMockEnv({ codex: { behavior: 'inbox' }, config: { scheduler } });
    try {
      const messageId = 'om_originalEdit';
      const chatId = 'oc_edited';
      const createdAt = Date.now();
      env.receive(textMessage({ messageId, chatId, createTimeMs: createdAt, text: 'LONG original request' }));
      await env.waitForCodexInput(/LONG original request/);
      const { daemon } = env;
      const invoke = daemon.connectors.invoke.bind(daemon.connectors);
      const updatedAt = createdAt + 200;
      const revised = 'Corrected request with a second question';
      daemon.connectors.invoke = (connector, operation, ...args) => {
        if (connector !== 'lark' || operation !== 'message.versions') return invoke(connector, operation, ...args);
        assert.deepEqual(args[0], { message_ids: [messageId] });
        return Promise.resolve([{ id: messageId, chatId, updatedAt, text: revised }]);
      };
      await daemon.larkMessageEdits.check();
      const eventId = `message_edit:${messageId}:${updatedAt}`;
      const [original] = daemon.store.acceptedMessageEvents(messageId, 'lark');
      const [edit] = daemon.store.acceptedEvents(eventId, 'lark');
      assert.ok(edit.seq > original.seq);
      assert.equal(edit.message_id, original.message_id);
      assert.equal(edit.scope_key, original.scope_key);

      const authority = daemon.store.getCognitionState().authorityToken;
      await assert.rejects(daemon.actions.call('reply_message', {
        message_id: messageId, markdown: 'Stale result', decision_id: original.event_id,
      }, { authority }), { code: 'stale_decision' });
      await env.waitForCodexInput(/\[Lark edit of message_id=om_originalEdit\. Use this full text in place of earlier versions\.\].*Corrected request/);
      const reply = await daemon.actions.call('reply_message', {
        message_id: messageId, markdown: 'Result for the corrected request', decision_id: eventId,
      }, { authority });
      assert.match(reply.text, /Delivered/);

      await daemon.larkMessageEdits.check();
      assert.equal(daemon.store.acceptedEvents(eventId, 'lark').length, 1);
    } finally {
      await env.stop();
    }
  });
}
