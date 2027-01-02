// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEvent } from '../src/event.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { TimerRepository, TimerConnector } from '../src/timers.mjs';
import { setup, logger, OWNER, TOKEN } from './timer-fixture.mjs';

const now = 1_790_000_000_000;
const chat = 'oc_timer_setup123';
const valid = { message_id: 'om_delivery123456', chat_id: chat };
const text = { markdown: 'Report' };

async function due(t, run, tool = 'notify_owner') {
  const channel = 'lark';
  const ctx = setup(t, { now, run, channel, ids: [channel, 'lark-other'] });
  ctx.connectors.owners['lark-other'] = OWNER;
  const { store, admit, acceptChat, repository, call } = ctx;
  const original = acceptChat();
  const delivery = tool === 'notify_owner' ? { mode: 'owner' } : { mode: 'chat', source: channel, chat_id: chat };
  repository.create({ timerId: 'tm_check', title: 'Report', text: 'Summary', timezone: 'UTC', delivery,
    schedule: { type: 'once', run_at_ms: now }, nextRunAtMs: now, maxRuns: 1, createdAtMs: now,
    createdFromEventId: original.eventId, createdFromSource: 'lark' });
  let event;
  const connector = new TimerConnector({ repository, now: () => now, autoStart: false, logger,
    submitEvent: value => { event = value; admit(normalizeEvent(value)); } });
  t.after(() => connector.stop());
  assert.ok(await connector.fireDueOnce());
  const occurrence = event.data.timer.occurrence_id;
  const finish = (content = text) => call('timer', { action: 'finish', occurrence_id: occurrence, result_delivery: {
    tool, input: { decision_id: event.id, ...(tool === 'send_message' ? { source: channel, chat_id: chat }
      : tool === 'reply_message' ? { source: channel, message_id: original.messageId } : {}), ...content },
  } });
  return { ...ctx, finish, status: () => repository.getOccurrenceCheck(occurrence).status,
    row: () => store.db.prepare('SELECT * FROM outbox').get() };
}

async function held(ctx, content) {
  await assert.rejects(ctx.finish(content));
  assert.equal(ctx.row().status, 'UNCERTAIN');
  await assert.rejects(ctx.finish(content));
  await assert.rejects(ctx.finish({ markdown: 'Different', idempotency_key: 'changed' }));
  assert.equal(ctx.connectors.calls.length, 1);
  assert.equal(ctx.status(), 'pending');
  assert.equal(ctx.row().attempt_count, 1);
}

for (const tool of ['notify_owner', 'send_message', 'reply_message']) {
  test(tool + ' checks the actual target', async t => {
    const wrong = tool === 'notify_owner' ? { user_id: 'ou_someone_else' } : { chat_id: 'oc_other' };
    await held(await due(t, async () => ({ ...valid, ...wrong }), tool), text);
  });
  test(tool + ' verifies persisted proof and recovers without another provider call', async t => {
    const ctx = await due(t, async () => valid, tool);
    const mark = ctx.repository.markOccurrenceCompleted;
    ctx.repository.markOccurrenceCompleted = () => { throw new Error('not persisted'); };
    await assert.rejects(ctx.finish(), /not persisted/);
    ctx.repository.markOccurrenceCompleted = mark;
    const { db } = ctx.store;
    const row = ctx.row();
    for (const [key, value] of [['result_json', '{'], ['result_json', '{}'], ['remote_message_id', 'om_wrong'],
      ['result_json', JSON.stringify({ ...valid, error: 'failed' })], ['sent_at_ms', null]]) {
      const update = db.prepare('UPDATE outbox SET ' + key + ' = ? WHERE id = ?');
      update.run(value, row.id);
      await assert.rejects(ctx.finish());
      assert.equal(ctx.status(), 'pending');
      update.run(row[key], row.id);
    }
    assert.equal((await ctx.finish()).data.completed, true);
    assert.equal((await ctx.finish()).data.duplicate, true);
    assert.equal(ctx.connectors.calls.length, 1);
  });
}

test('unknown outcome cannot be moved to a new connector for the same owner', async t => {
  const ctx = await due(t, async () => { throw new Error('timeout'); });
  await assert.rejects(ctx.finish());
  ctx.service.config.channel = 'lark-other';
  await assert.rejects(ctx.finish());
  assert.equal(ctx.connectors.calls.length, 1);
  assert.equal(ctx.status(), 'pending');
});

test('ordinary timeout can still retry idempotently outside the timer final path', async t => {
  let calls = 0;
  const ctx = setup(t, { run: async (id, action, input) => {
    assert.equal(input.require_receipt, undefined);
    if (!calls++) throw new Error('ordinary timeout');
    return valid;
  } });
  const decision_id = ctx.acceptChat().eventId;
  const send = () => ctx.call('notify_owner', { decision_id, ...text });
  await assert.rejects(send(), /ordinary timeout/);
  await send();
  assert.equal(calls, 2);
  const row = ctx.store.db.prepare('SELECT * FROM outbox').get();
  assert.equal(row.attempt_count, 2);
  assert.equal(row.status, 'SENT');
});

test('a provider success with no identifier cannot complete the occurrence', async t => {
  await held(await due(t, async () => ({})), text);
});

for (const outcome of ['sent', 'unknown']) {
  test('reopening the store after ' + outcome + ' cannot repeat a final send', async t => {
    const ctx = await due(t, async () => outcome === 'sent' ? valid : {});
    ctx.repository.markOccurrenceCompleted = () => { throw new Error('not saved'); };
    await assert.rejects(ctx.finish());
    const store = new Store(ctx.store.db.prepare('PRAGMA database_list').get().file, logger);
    try {
      const timers = new TimerRepository(store.db);
      const service = new ActionService({ config: ctx.service.config, store, connectors: ctx.connectors, timers, logger, clock: () => now });
      const occurrence_id = 'tm_check:' + now;
      const input = { decision_id: 'timer:' + occurrence_id, ...text };
      const finish = () => service.call('timer', { action: 'finish', occurrence_id,
        result_delivery: { tool: 'notify_owner', input } }, { authority: TOKEN });
      await assert.rejects(service.call('timer', { action: 'finish', occurrence_id, reason: 'skip' }, { authority: TOKEN }));
      if (outcome === 'sent') {
        await assert.rejects(ctx.finish({ markdown: 'Changed' }));
        assert.equal((await finish()).data.completed, true);
      } else {
        await assert.rejects(finish());
        await assert.rejects(service.call('notify_owner', input, { authority: TOKEN }));
        assert.equal(timers.getOccurrenceCheck(occurrence_id).status, 'pending');
      }
      assert.equal(ctx.connectors.calls.length, 1);
    } finally {
      store.close();
    }
  });
}

test('a rebind during owner message preparation vetoes the reservation', async t => {
  const ctx = await due(t, async () => valid);
  const prepare = ctx.service.content.bind(ctx.service);
  ctx.service.content = async (...args) => {
    const result = await prepare(...args);
    ctx.connectors.owners.lark = { id: 'ou_new', target: { user_id: 'ou_new' } };
    return result;
  };
  await assert.rejects(ctx.finish(), { code: 'timer_delivery_target' });
  assert.equal(ctx.connectors.calls.length, 0);
  assert.equal(ctx.row(), undefined);
});

test('a withdrawn reply is a definite rejection, not an uncertain send', async t => {
  const ctx = await due(t, async () => { throw Object.assign(new Error('withdrawn'), { code: 'message_recalled' }); }, 'reply_message');
  await assert.rejects(ctx.finish(), { code: 'message_recalled' });
  assert.equal(ctx.row().status, 'FAILED');
  assert.equal(ctx.status(), 'pending');
  assert.equal(ctx.store.db.prepare('SELECT 1 FROM timer_delivery_claims').get(), undefined);
});
