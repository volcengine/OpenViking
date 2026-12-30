// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { TimerConnector, TimerRepository } from '../src/timers.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const chat = 'oc_scheduled_results';
const message = 'om_scheduled_origin';
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const part = index => ({ report_part: { index, total: 2 } });
const conflict = { code: 'report_part_conflict' };
const wrongTarget = { code: 'timer_delivery_target' };

async function setup(t, { compact = true, ov = false, owner = false, run, delegate = true, completion } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-result-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'router');
  const { db } = store;
  let now = 1_790_000_000_000;
  const clock = () => now;
  const add = (messageId, fields) => store.ingest(chatEvent({
    messageId, chatId: chat, chatType: 'group', tenantKey: 'first', ...fields,
  })).inbound;
  const origin = add(message);
  const config = { workspace, channel: 'lark', scheduler: 'workers', compactTools: compact };
  const connectors = fakeConnectors({ owners: { lark: { id: 'ou_owner', target: { user_id: 'ou_owner' } } },
    run: run ?? (() => ({ message_id: 'om_out_' + connectors.calls.length })) });
  const repository = ov ? await new OVTimerRepository(new OVConnection({ url: (await fakeOV(t)).url, user: 'test' }), 'primary').load()
    : new TimerRepository(db);
  let event, turn, active;
  const service = new ActionService({ config, store, connectors, timers: repository, logger, clock, hasTurnInput: id => id === active });
  const inbox = new MessageInbox({ db, runtime: {
    snapshot: () => ({ work: { turnInProgress: true } }),
    submit([item]) { active = item.receiptId; return { accepted: true }; },
  }, now: clock });
  const executor = { start({ authority }) {
    const { promise, resolve } = Promise.withResolvers();
    turn = { authority, finish: resolve };
    return { done: promise, stop: () => resolve({ error: 'stopped' }) };
  } };
  const tasks = new TaskManager({ config, db, executor, inbox, now: clock, lineFor: row => row.content });
  service.attachTasks(tasks, { runtime: () => 'codex', supports: id => id === 'codex' });
  const connector = new TimerConnector({ repository, now: clock, autoStart: false, logger,
    submitEvent: value => { event = value; active = store.ingest(normalizeEvent(value)).inbound.seq; } });
  t.after(() => { connector.stop(); tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(workspace, { force: true, recursive: true }); });
  await repository.create({
    timerId: 'tm_once', ...(completion && { completion }), title: 'Result', text: 'Check', timezone: 'UTC',
    delivery: owner ? { mode: 'owner' } : { mode: 'chat', source: 'lark', chat_id: chat },
    schedule: { type: 'once', run_at_ms: now }, nextRunAtMs: now, maxRuns: 1,
    createdFromEventId: origin.eventId, createdFromSource: 'lark', createdAtMs: now,
  });
  await connector.fireDueOnce();
  const occurrence_id = event.data.timer.occurrence_id;
  const call = (name, input) => service.call(name, input, { authority: 'router' });
  const fields = {};
  async function delegateReport(key) {
    const input = { title: key ?? 'Result', trigger_ids: [event.id], report_to_owner: owner, ...(key && { work_key: key }) };
    const result = await (compact ? call('task', { action: 'create', ...input }) : call('task_create', input));
    const id = result.data.task_id;
    await service.call('task_report', { state: 'done', draft: 'Report' }, { authority: turn.authority });
    turn.finish({ text: '' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inbox.check({ limit: 1 }).delivered, 1);
    return id;
  }
  if (delegate) fields.task_ids = [await delegateReport()];
  const delivery = (tool, extra) => ({ tool, input: {
    decision_id: event.id, markdown: 'Report', ...fields,
    ...(tool === 'send_message' ? { source: 'lark', chat_id: chat }
      : tool === 'reply_message' ? { source: 'lark', message_id: message } : {}), ...extra,
  } });
  return {
    db, add, fields, service, delegateReport, repository, calls: connectors.calls, occurrence_id, origin, due: event.id,
    current: () => tasks.delivery(tasks.get(fields.task_ids[0])),
    status: () => repository.getOccurrenceCheck(occurrence_id).status,
    check: async () => {
      const report = active;
      now += 300_000;
      assert.ok(await connector.fireDueOnce());
      active = report;
    },
    send: (tool, extra) => call(tool, delivery(tool, extra).input),
    finish: (tool, extra) => compact
      ? call('timer', { action: 'finish', occurrence_id, result_delivery: delivery(tool, extra) })
      : call('finish_timer_occurrence', { occurrence_id, delivery: delivery(tool, extra) }),
    silent: () => call('timer', { action: 'finish', occurrence_id, reason: 'No message' }),
  };
}

for (const compact of [true, false]) {
  test('tenant reply binds the one-shot report and recovers on a later check, compact=' + compact, async t => {
    const f = await setup(t, { compact, ov: !compact });
    const mark = f.repository.markOccurrenceCompleted.bind(f.repository);
    f.repository.markOccurrenceCompleted = () => { throw new Error('storage unavailable'); };
    const ids = compact ? {} : { report_ids: [f.current().reportId] };
    await assert.rejects(f.finish('reply_message', ids), /storage unavailable/);
    assert.equal(f.current().state, 'sent');
    assert.equal(f.status(), 'pending');
    f.repository.markOccurrenceCompleted = mark;
    await f.check();
    assert.ok((await f.finish('reply_message', ids)).data.completed);
    assert.equal(f.calls.length, 1);
  });
}

for (const tool of ['reply_message', 'send_message', 'notify_owner']) {
  test(tool + ' binds a numbered prefix, retries once and finishes only on a confirmed last part', async t => {
    const f = await setup(t, { owner: tool === 'notify_owner', ov: tool === 'reply_message' });
    await assert.rejects(f.finish(tool, part(2)), conflict);
    await assert.rejects(f.send(tool, part(2)), { code: 'invalid_input' });
    assert.equal(f.calls.length, 0);
    await f.send(tool, part(1));
    await f.send(tool, part(1));
    assert.equal(f.calls.length, 1);
    assert.equal(f.current().state, 'partial');
    assert.equal(f.status(), 'pending');
    await assert.rejects(f.silent(), { code: 'ambiguous_report' });
    await assert.rejects(f.finish(tool), conflict);
    await f.check();
    assert.ok((await f.finish(tool, part(2))).data.completed);
    assert.equal(f.current().state, 'sent');
    assert.equal(f.current().parts.confirmed, 2);
    assert.equal(f.calls.length, 2);
    assert.ok((await f.finish(tool, part(2))).data.duplicate);
    assert.equal(f.calls.length, 2);
  });
}

test('another tenant, thread or chat cannot supply the reply target', async t => {
  const f = await setup(t);
  for (const [id, fields] of [['om_other_tenant', { tenantKey: 'second' }], ['om_other_chat', { chatId: 'oc_other' }],
    ['om_other_thread', { threadId: 'omt_other' }]]) {
    f.add(id, fields);
    await assert.rejects(f.finish('reply_message', { message_id: id }), wrongTarget);
    await assert.rejects(f.send('reply_message', { message_id: id, ...part(1) }), wrongTarget);
  }
  await assert.rejects(f.finish('reply_message', { reply_in_thread: true }), wrongTarget);
  assert.equal(f.calls.length, 0);
  await f.finish('reply_message');
  assert.equal(f.calls.length, 1);
});

test('a pending timer report cannot be silently omitted on a later check', async t => {
  const f = await setup(t);
  await f.check();
  const ids = f.fields.task_ids;
  delete f.fields.task_ids;
  await assert.rejects(f.finish('reply_message'), { code: 'ambiguous_report' });
  f.fields.task_ids = ids;
  assert.equal(f.calls.length, 0);
  assert.equal(f.status(), 'pending');
  await f.finish('reply_message');
  assert.equal(f.current().state, 'sent');
});

test('a timer without delegation can still deliver its reminder', async t => {
  const f = await setup(t, { delegate: false });
  assert.ok((await f.finish('reply_message')).data.completed);
  assert.equal(f.calls.length, 1);
});

test('a missing creator cannot authorize a tenant reply, but the configured direct send remains available', async t => {
  const f = await setup(t);
  f.db.prepare('DELETE FROM connector_events WHERE seq = ?').run(f.origin.seq);
  await assert.rejects(f.finish('reply_message'), wrongTarget);
  assert.equal(f.calls.length, 0);
  await f.finish('send_message');
  assert.equal(f.current().state, 'sent');
});

test('unknown delivery of the first part holds the last part and changed retries', async t => {
  const f = await setup(t, { run: () => { throw new Error('lost result'); } });
  await assert.rejects(f.send('send_message', part(1)), /lost result/);
  await assert.rejects(f.send('send_message', { ...part(1), markdown: 'Changed' }), conflict);
  await assert.rejects(f.finish('send_message', part(2)), conflict);
  assert.equal(f.status(), 'pending');
  assert.equal(f.calls.length, 1);
});

test('a reply prefix cannot switch messages, even in the same tenant and chat', async t => {
  const f = await setup(t);
  f.add('om_another');
  await f.send('reply_message', part(1));
  await assert.rejects(f.finish('reply_message', { message_id: 'om_another', ...part(2) }), conflict);
  await assert.rejects(f.finish('send_message', part(2)), conflict);
  assert.equal(f.calls.length, 1);
  await f.finish('reply_message', part(2));
  assert.equal(f.calls.length, 2);
});

test('an outstanding multipart report cannot be abandoned by finishing a sibling instead', async t => {
  const f = await setup(t, { delegate: false });
  const first = await f.delegateReport('first');
  const second = await f.delegateReport('second');
  await f.send('send_message', { task_ids: [first], ...part(1) });
  await assert.rejects(f.finish('send_message', { task_ids: [second] }), conflict);
  assert.equal(f.calls.length, 1);
  assert.equal(f.status(), 'pending');
});

test('incorrect prefix attribution holds the last part before send and on completion retry', async t => {
  const f = await setup(t);
  await f.send('send_message', part(1));
  const row = f.db.prepare('SELECT id, inbound_seq FROM outbox').get();
  const move = seq => f.db.prepare('UPDATE outbox SET inbound_seq = ? WHERE id = ?').run(seq, row.id);
  move(f.origin.seq);
  await assert.rejects(f.finish('send_message', part(2)), conflict);
  assert.equal(f.calls.length, 1);
  move(row.inbound_seq);
  const mark = f.repository.markOccurrenceCompleted.bind(f.repository);
  f.repository.markOccurrenceCompleted = () => { throw new Error('not saved'); };
  await assert.rejects(f.finish('send_message', part(2)), /not saved/);
  f.repository.markOccurrenceCompleted = mark;
  move(f.origin.seq);
  await assert.rejects(f.finish('send_message', part(2)), conflict);
  assert.equal(f.status(), 'pending');
  move(row.inbound_seq);
  await f.check();
  await f.finish('send_message', part(2));
  assert.equal(f.calls.length, 2);
  assert.equal(f.status(), 'completed');
});

test('numbered delivery requires a live run, a task and a final finish call', async t => {
  const f = await setup(t);
  await assert.rejects(f.send('send_message', { interim: true }), { code: 'invalid_input' });
  await assert.rejects(f.finish('send_message', part(1)), { code: 'invalid_input' });
  await assert.rejects(f.send('send_message', { task_ids: [], ...part(1) }), { code: 'invalid_input' });
  await f.repository.deleteOccurrenceCheck(f.occurrence_id);
  await assert.rejects(f.send('send_message', part(1)), { code: 'inactive_occurrence' });
  assert.equal(f.calls.length, 0);
});

test('a scheduled prefix requires the worker report in the current turn', async t => {
  const f = await setup(t);
  const hasInput = f.service.hasTurnInput;
  f.service.hasTurnInput = () => false;
  await assert.rejects(f.send('send_message', part(1)), { code: 'task_working' });
  assert.equal(f.calls.length, 0);
  f.service.hasTurnInput = hasInput;
  await f.send('send_message', part(1));
  await f.finish('send_message', part(2));
  assert.equal(f.calls.length, 2);
});

test('a verified tenant timer only allows one final, unnumbered reply', async t => {
  const f = await setup(t, { completion: { delivery: 'required' } });
  const ids = { report_ids: [f.current().reportId] };
  await assert.rejects(f.send('reply_message', { ...ids, ...part(1) }), { code: 'timer_scope' });
  await assert.rejects(f.finish('reply_message', { ...ids, ...part(2) }), { code: 'invalid_input' });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.finish('reply_message', ids)).data.completed, true);
  assert.equal((await f.finish('reply_message', ids)).data.duplicate, true);
  assert.equal(f.calls.length, 1);
});
