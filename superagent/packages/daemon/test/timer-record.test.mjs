// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEvent } from '../src/event.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { TimerConnector, timerRecordUri } from '../src/timers.mjs';
import { fakeOV } from './ov-server-fixture.mjs';
import { setup } from './timer-fixture.mjs';

const start = 1_790_000_000_000;
const id = 'tm_result:' + start;
const body = 'Synthetic result 世界\n';
const uri = timerRecordUri(id);

async function fixture(t, { backend = 'sqlite', compact = true, run, delivery = { mode: 'owner' } } = {}) {
  let now = start;
  const f = setup(t, { now: () => now, run });
  const { service, store, call, admit } = f;
  if (backend === 'ov') {
    const server = await fakeOV(t);
    service.timers = f.repository = await new OVTimerRepository(new OVConnection({ url: server.url, user: 'tester' }), 'sample').load();
  }
  service.config.compactTools = compact;
  const { repository } = f;
  const state = { writes: 0, reads: 0, content: body, user: 'tester' };
  service.ovTools = {
    conn: () => ({ user: state.user }),
    async write(input) {
      state.writes++;
      assert.equal(input.uri, uri);
      assert.equal(input.content, body);
      assert.ok(service.timerRecords.get(id));
      throw new Error('lost response');
    },
    async call(route, _data, timeout) {
      state.reads++;
      assert.equal(route, '/api/v1/content/read?uri=' + encodeURIComponent(uri) + '&limit=-1&raw=true&with_meta=true');
      assert.ok(timeout <= 5000);
      return { result: state.content };
    },
  };
  const timer = new TimerConnector({ repository, now: () => now, autoStart: false,
    submitEvent: async event => {
      state.event = event;
      state.row = admit(normalizeEvent(event));
    },
    verifyRecord: key => service.timerRecords.verify(key).catch(() => null),
  });
  await repository.create({ timerId: 'tm_result', title: 'Test', text: 'Prepare a result', timezone: 'UTC',
    schedule: { type: 'once', run_at_ms: start }, nextRunAtMs: start, maxRuns: 1, delivery,
    createdFromSource: 'lark', createdFromEventId: 'evt-test', createdAtMs: start });
  await timer.fireDueOnce();
  const write = (content = body) => call('openviking_write', { decision_id: state.event.id, uri, content, mode: 'replace' });
  const finish = (extra = {}) => {
    const delivery = { tool: 'notify_owner', input: { decision_id: state.event.id, markdown: 'Ready', ...extra } };
    return compact ? call('timer', { action: 'finish', occurrence_id: id, result_delivery: delivery })
      : call('finish_timer_occurrence', { occurrence_id: id, delivery });
  };
  return { ...f, state, write, finish,
    check: () => repository.getOccurrenceCheck(id),
    advance: async () => { now += 300000; await timer.fireDueOnce(); },
    expire: () => { now += 8 * 86400000; },
  };
}

for (const backend of ['sqlite', 'ov']) {
  for (const compact of [true, false]) {
    test(`${backend} compact=${compact} verifies a lost write response and finishes once`, async t => {
      const f = await fixture(t, { backend, compact });
      assert.equal((await f.write()).data.stored, true);
      assert.equal(f.state.reads, 1);
      assert.equal(f.service.timerRecords.get(id).binding.includes('Synthetic result'), false);
      assert.equal((await f.write()).data.stored, true);
      await assert.rejects(f.write('other'));
      assert.equal((await f.finish()).data.completed, true);
      assert.equal((await f.finish()).data.duplicate, true);
      assert.equal(f.state.writes, 1);
      assert.equal(f.connectors.calls.length, 1);
    });
  }

  test(backend + ' a subsequent check recovers from an interrupted write without another write', async t => {
    const f = await fixture(t, { backend });
    f.state.content = 'truncated';
    await assert.rejects(f.write(), /lost response/);
    await assert.rejects(f.finish());
    f.state.content = body;
    await f.advance();
    assert.match(f.state.event.content.text, /Record verified/);
    assert.equal(f.state.writes, 1);
    assert.equal((await f.finish()).data.completed, true);
    assert.equal(f.connectors.calls.length, 1);
  });
}

for (const [name, mutate] of Object.entries({
  cancelled: f => f.repository.cancel('tm_result'),
  expired: f => f.expire(),
  handled: f => f.store.recordDecision({ row: f.store.acceptedRow(f.state.row.seq), outcome: 'delivered' }),
  identity: f => { f.state.user = 'different'; },
  record: f => { f.state.content = 'changed'; },
  'cached owner only': f => { f.connectors.privateOwner = () => null; },
  'new bot': f => { f.connectors.self = () => ({ id: 'other' }); },
})) {
  test('rechecks after preparing the delivery: ' + name, async t => {
    const f = await fixture(t);
    await f.write();
    const prepare = f.service.content.bind(f.service);
    f.service.content = async (...args) => {
      const result = await prepare(...args);
      await mutate(f);
      return result;
    };
    await assert.rejects(f.finish());
    assert.equal(f.connectors.calls.length, 0);
    assert.equal(f.store.db.prepare('SELECT 1 FROM outbox').get(), undefined);
  });
}

function addReport(f) {
  const { db } = f.store;
  f.service.attachTasks(new TaskManager({ db, config: f.service.config, executor: {}, inbox: { db } }));
  const row = f.store.acceptedRow(f.state.row.seq);
  db.prepare(`INSERT INTO tasks (id, title, status, session_id, workdir, created_at_ms, updated_at_ms)
    VALUES ('a', 'test', 'done', 'task', '', ?, ?)`).run(start, start);
  db.prepare(`INSERT INTO task_rounds(task_id, round, origin_seq, origin_event, origin_instance, origin_scope, opened_at_ms)
    VALUES ('a', 1, ?, ?, 'timer', ?, ?)`).run(row.seq, row.event_id, row.scope_key, start);
  db.prepare(`INSERT INTO task_inputs(task_id, round, seq, role, text, created_at_ms)
    VALUES ('a', 1, ?, 'owner', 'work', ?)`).run(row.seq, start);
  db.prepare(`INSERT INTO task_reports(task_id, round, state, structured, created_at_ms)
    VALUES ('a', 1, 'done', 1, ?)`).run(start);
  db.prepare('INSERT INTO task_report_deliveries(report_id, inbox_id, created_at_ms) VALUES (1, 1, ?)').run(start);
}

for (const mutation of [null, "UPDATE tasks SET round=2", "UPDATE task_reports SET summary='changed'",
  'UPDATE task_inputs SET handed_back_at_ms=1', "UPDATE task_report_deliveries SET settled_by='stay_silent'"]) {
  test('report binding survives only its own unrelayed transition: ' + (mutation ?? 'unchanged'), async t => {
    const f = await fixture(t);
    addReport(f);
    await f.write();
    const { db } = f.store;
    db.exec("UPDATE task_report_deliveries SET settled_by='unrelayed', settled_at_ms=1");
    if (mutation) db.exec(mutation);
    await f.advance();
    if (mutation) {
      await assert.rejects(f.finish());
      assert.equal(f.connectors.calls.length, 0);
    } else {
      await assert.rejects(f.finish({ task_ids: ['other'] }));
      assert.equal((await f.finish()).data.completed, true);
      assert.equal(db.prepare('SELECT outbox_id FROM task_report_deliveries').get().outbox_id, 1);
    }
  });
}

for (const change of ["UPDATE tasks SET status='running'", 'UPDATE task_reports SET structured=0',
  "INSERT INTO task_inputs(task_id, round, seq, role, text, created_at_ms) VALUES ('a',1,99,'owner','other',1)"]) {
  test('ordinary progress writes remain available without granting recovery: ' + change, async t => {
    const f = await fixture(t);
    addReport(f);
    f.store.db.exec(change);
    f.service.ovTools.write = async () => ({ data: { stored: true } });
    assert.equal((await f.write()).data.stored, true);
    assert.equal(f.service.timerRecords.get(id), undefined);
  });
}

test('a confirmed result with a recovered record needs only completion after a new check', async t => {
  const f = await fixture(t);
  await f.write();
  const mark = f.repository.markOccurrenceCompleted;
  f.repository.markOccurrenceCompleted = () => { throw new Error('completion was interrupted'); };
  await assert.rejects(f.finish(), /completion was interrupted/);
  f.repository.markOccurrenceCompleted = mark;
  await f.advance();
  assert.equal((await f.finish()).data.completed, true);
  assert.equal(f.state.writes, 1);
  assert.equal(f.connectors.calls.length, 1);
});

for (const backend of ['sqlite', 'ov']) {
  for (const when of ['before write', 'before finish', 'after send']) {
    test(`${backend}: one allowed deferral ${when} preserves the original occurrence`, async t => {
      const f = await fixture(t, { backend });
      const defer = () => f.call('timer', { action: 'create', decision_id: f.state.event.id,
        title: 'Later', text: 'Check again', timezone: 'UTC', delivery: { mode: 'owner' },
        schedule: { type: 'once', run_at_ms: start + 3600000 } });
      if (when === 'before write') await defer();
      await f.write();
      if (when === 'before finish') await defer();
      if (when === 'after send') {
        const mark = f.repository.markOccurrenceCompleted;
        f.repository.markOccurrenceCompleted = () => { throw new Error('interrupted'); };
        await assert.rejects(f.finish(), /interrupted/);
        f.repository.markOccurrenceCompleted = mark;
        await f.advance();
        await defer();
      }
      assert.ok(f.check().event.data.timer.deferred_timer);
      assert.equal((await f.finish()).data.completed, true);
      assert.equal(f.connectors.calls.length, 1);
      assert.equal(f.state.writes, 1);
    });
  }
}

test('a pending progress write cannot race completion or another write', async t => {
  const f = await fixture(t);
  addReport(f);
  f.store.db.exec("UPDATE tasks SET status='running'");
  const gate = Promise.withResolvers();
  f.service.ovTools.write = () => gate.promise;
  const pending = f.write();
  try {
    await assert.rejects(f.finish(), { code: 'in_progress' });
    await assert.rejects(f.write());
    assert.equal(f.connectors.calls.length, 0);
  } finally {
    gate.reject(new Error('lost response'));
    await assert.rejects(pending, /lost response/);
  }
  assert.equal(f.check().status, 'pending');
  assert.equal(f.service.timerRecords.busy.size, 0);
});

test('a recovered report can still reach its chat after an explicitly rejected reply', async t => {
  const chat_id = 'oc_report_chat';
  const message_id = 'om_original123';
  const f = await fixture(t, { delivery: { mode: 'chat', source: 'lark', chat_id },
    run: async (_, action) => {
      if (action === 'message.reply') throw Object.assign(new Error('withdrawn'), { code: 'message_recalled' });
      return { message_id: 'om_finalresult', chat_id };
    } });
  addReport(f);
  await f.write();
  f.acceptChat({ chatId: chat_id, messageId: message_id });
  await f.advance();
  const send = (tool, target) => f.call('timer', { action: 'finish', occurrence_id: id, result_delivery: {
    tool, input: { decision_id: f.state.event.id, source: 'lark', markdown: 'Report', ...target },
  } });
  await assert.rejects(send('reply_message', { message_id }), { code: 'message_recalled' });
  assert.equal(f.store.db.prepare('SELECT status FROM outbox').get().status, 'FAILED');
  assert.equal(f.store.db.prepare('SELECT outbox_id FROM task_report_deliveries').get().outbox_id, null);
  assert.equal((await send('send_message', { chat_id })).data.completed, true);
  assert.equal(f.connectors.calls.length, 2);
  assert.equal(f.store.db.prepare('SELECT outbox_id FROM task_report_deliveries').get().outbox_id, 2);
});
