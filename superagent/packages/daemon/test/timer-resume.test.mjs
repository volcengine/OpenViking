// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVToolClient } from '../src/ov-tools.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { TimerConnector, TimerRepository, timerRecordUri } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const start = 1_790_000_000_000;
const occurrence = `tm_test:${start}`;
const due = `timer:${occurrence}`;
const uri = timerRecordUri(occurrence);
const inactive = { code: 'inactive_decision' };

async function setup(t, backend = 'sqlite', runs = 1, waitForWorker = false, completion) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-resume-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'router');
  const { db } = store;
  const config = { workspace, channel: 'lark', scheduler: 'workers' };
  const events = [];
  const writes = [];
  const client = backend === 'ov' && new OVConnection({ url: (await fakeOV(t)).url, user: 'alice' });
  let now = start;
  let active, turn, inbox, tasks, repository, received;
  const clock = () => now;
  const service = new ActionService({
    config, store, logger, clock, connectors: fakeConnectors(), hasTurnInput: (id) => id === active,
    ovTools: { write: async (file) => { writes.push(file); return { text: 'written' }; } },
  });
  const connector = new TimerConnector({
    now: clock, autoStart: false, timerWorkerState: (id) => tasks.timerWorkerState(id),
    submitEvent: async (event) => {
      events.push(event.id);
      active = store.ingest(normalizeEvent(event)).inbound.seq;
    },
  });
  function stop() {
    inbox?.stop();
    tasks?.shutdown();
  }
  t.after(() => {
    stop();
    connector.stop();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  async function restart() {
    stop();
    active = null;
    repository = client ? await new OVTimerRepository(client, 'primary').load() : new TimerRepository(db);
    service.timers = connector.repository = repository;
    const runtime = {
      snapshot: () => ({ work: { turnInProgress: true } }),
      submit([item]) {
        received = item;
        active = item.receiptId;
        return { accepted: true };
      },
    };
    inbox = new MessageInbox({ db, now: clock, runtime });
    const executor = {
      start({ authority }) {
        const { promise, resolve } = Promise.withResolvers();
        turn = { authority, finish: resolve };
        return { done: promise, stop: () => resolve({ error: 'stopped' }) };
      },
    };
    tasks = new TaskManager({ config, db, executor, inbox, now: clock, lineFor: (row) => row.content });
    service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
    inbox.restore();
    tasks.restore();
  }
  await restart();
  await repository.create({
    waitForWorker, timerId: 'tm_test', title: 'Reminder', ...(completion ? { completion } : {}), text: 'Check', timezone: 'UTC', delivery: { mode: 'owner' },
    schedule: runs === 1 ? { type: 'once', run_at_ms: start } : { type: 'interval', interval_ms: 60_000, anchor_at_ms: start },
    nextRunAtMs: start, maxRuns: runs,
    createdFromSource: 'lark', createdFromEventId: 'evt-test', createdAtMs: start,
  });
  await connector.fireDueOnce();
  const call = (name, input, authority = 'router') => service.call(name, input, { authority });
  return {
    service, store, events, writes, call, restart,
    get tasks() { return tasks; },
    get repository() { return repository; },
    activate(id) { active = id; },
    get worker() { return turn; },
    state: () => tasks.timerWorkerState(occurrence),
    advance(minutes) { now = start + minutes * 60_000; },
    async end(result, worker = turn) {
      worker.finish(result);
      await new Promise((resolve) => setImmediate(resolve));
    },
    async tick(minutes) {
      active = null;
      now = start + minutes * 60_000;
      return connector.fireDueOnce();
    },
    async delegate(event = due) {
      const result = await call('task', { action: 'create', title: 'Check', trigger_ids: [event] });
      active = null;
      return result.data.task_id;
    },
    progress: () => call('task_report', { state: 'progress', summary: 'working' }, turn.authority),
    async report(state = 'done', worker = turn) {
      await call('task_report', { state, draft: 'result', summary: 'summary' }, worker.authority);
      await this.end({ text: '' }, worker);
    },
    take() {
      assert.equal(inbox.check({ limit: 1 }).delivered, 1);
      assert.match(received.receiptId, /^task-report:\d+$/);
      return received;
    },
    write: (input) => call('openviking_write', { decision_id: due, uri, mode: 'replace', content: 'record', ...input }),
  };
}

for (const backend of ['sqlite', 'ov']) {
  it(`${backend}: a verified timer resumes from its worker report and binds just one final delivery`, async (t) => {
    const rule = 'viking://resources/control/rule.md';
    const f = await setup(t, backend, 1, true, { delivery: 'required', record: 'openviking', rules: [{ uri: rule }] });
    const { state, url } = await fakeOV(t);
    state.files.set(rule, 'Read the required rule.');
    const client = new OVToolClient({});
    client.connection = new OVConnection({ url, user: 'alice' });
    f.service.ovTools = client;
    const id = 'ou_owner12345678';
    f.service.connectors.owners.lark = { id, target: { user_id: id } };
    const progress = (action, options) => f.call('timer_progress',
      { action, occurrence_id: occurrence, decision_id: due, ...options });
    await progress('prepare');
    const task = await f.delegate();
    await f.tick(5);
    await f.tick(6);
    await f.report();
    const item = f.take();
    assert.match(item.text, /timer_progress result/);
    assert.doesNotMatch(item.text, /openviking_write/);
    await assert.rejects(f.write(), { code: 'timer_scope' });
    await progress('result', { content: 'Actual result' });
    const report = Number(item.receiptId.split(':')[1]);
    const finish = (fields) => f.call('timer', {
      action: 'finish', occurrence_id: occurrence, result_delivery: {
        tool: 'notify_owner', input: { decision_id: due, markdown: 'Result', ...fields },
      },
    });
    await assert.rejects(finish({}), { code: 'timer_scope' });
    await assert.rejects(finish({ task_ids: [task], report_ids: [report + 1] }), { code: 'timer_scope' });
    const binding = { task_ids: [task], report_ids: [report] };
    for (const index of [1, 2]) {
      await assert.rejects(finish({ ...binding, report_part: { index, total: 2 } }), { code: "invalid_input" });
    }
    assert.equal(f.service.connectors.calls.length, 0);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM timer_results").get().n, 0);
    assert.equal((await finish(binding)).data.completed, true);
    assert.equal((await finish(binding)).data.duplicate, true);
    assert.equal(f.service.connectors.calls.length, 1);
    assert.equal(f.store.db.prepare(`SELECT count(*) n FROM task_report_deliveries d
      JOIN outbox o ON o.id = d.outbox_id WHERE d.report_id = ? AND o.status = 'SENT'`).get(report).n, 1);
  });

  it(`${backend}: a minute-six report resumes only its own record, once, in the accepting turn`, async (t) => {
    const f = await setup(t, backend, 1, true);
    await f.delegate();
    assert.equal(await f.tick(5), true);
    assert.deepEqual(f.events, [due]);
    await f.tick(6);
    await f.report();
    await assert.rejects(f.write(), inactive); // in the inbox, not in this turn
    const item = f.take();
    assert.ok(item.text.includes(`decision_id=${due}`));
    assert.ok(item.text.includes(uri));
    f.activate('task-report:999');
    await assert.rejects(f.write(), inactive);
    f.activate(item.receiptId);
    await assert.rejects(f.call('timer', { action: 'list', decision_id: due }), inactive);
    await assert.rejects(f.write({ mode: 'append' }), { code: 'timer_scope' });
    await assert.rejects(f.write({ uri: timerRecordUri(`tm_test:${start + 1}`) }), { code: 'timer_scope' });
    const writing = f.write();
    await assert.rejects(f.write(), inactive);
    await writing;
    await assert.rejects(f.write(), inactive);
    assert.deepEqual(f.writes, [{ uri, mode: 'replace', content: 'record' }]);
  });

  it(`${backend}: a worker outlives five checks and restarts, then resumes at minute 38`, async (t) => {
    const f = await setup(t, backend, 1, true);
    await f.delegate();
    for (const minute of [5, 10, 15, 20, 25]) {
      if (minute === 15) await f.restart();
      assert.equal(await f.tick(minute), true);
    }
    assert.deepEqual(f.events, [due, `timer-check:${occurrence}:5`]);
    assert.equal(f.repository.getOccurrenceCheck(occurrence).status, 'exhausted');
    await assert.rejects(f.call('task', {
      action: 'create', title: 'Extra', trigger_ids: [f.events.at(-1)], work_key: 'extra',
    }), { code: 'task_exists' });
    assert.equal(f.tasks.get('t2'), null);
    assert.equal(await f.tick(38), false);
    await f.report();
    await f.restart();
    f.take();
    await assert.rejects(f.write({ decision_id: f.events[1] }), inactive);
    await f.write();
    assert.equal(f.writes.length, 1);
  });

  for (const action of ['complete', 'cancel']) {
    it(`${backend}: no continuation after ${action}, even with a live report`, async (t) => {
      const f = await setup(t, backend);
      await f.delegate();
      await f.report();
      f.take();
      if (action === 'cancel') await f.repository.cancel('tm_test');
      else await f.repository.markOccurrenceCompleted(occurrence);
      await assert.rejects(f.write(), inactive);
      assert.equal(f.writes.length, 0);
    });
  }
}

it('the delegated check stays bound as attempts advance, including after a failed write and reoffer', async (t) => {
  const f = await setup(t);
  await f.tick(5); // no worker: an ordinary check
  const decision_id = f.events[1];
  await f.delegate(decision_id);
  await f.tick(10);
  await f.report('failed');
  const item = f.take();
  await assert.rejects(f.write(), inactive);
  const write = f.service.ovTools.write;
  f.service.ovTools.write = async () => { throw Object.assign(new Error('unavailable'), { code: 'openviking_forbidden' }); };
  await assert.rejects(f.write({ decision_id }), /unavailable/);
  f.tasks.routerTurnEnded({ receiptIds: [item.receiptId], ok: false });
  f.service.ovTools.write = write;
  f.take();
  await f.write({ decision_id });
  await f.restart(); // the original offer was taken, but not settled
  f.take();
  await assert.rejects(f.write({ decision_id }), inactive);
  assert.equal(f.writes.length, 1);
});

it('an OV snapshot needing a refresh cannot authorize a record until storage recovers', async (t) => {
  const f = await setup(t, 'ov');
  await f.delegate();
  await f.report();
  f.take();
  f.repository.needsRefresh = true;
  await assert.rejects(f.write(), inactive);
  await f.repository.load();
  await f.write();
  assert.equal(f.writes.length, 1);
});

it('an expired report cannot race cleanup of its exhausted check', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.report();
  f.take();
  await f.repository.rescheduleOccurrenceCheck(occurrence, { attempt: 5, nextCheckAtMs: start - 8 * 86_400_000 });
  await assert.rejects(f.write(), inactive);
});

it('a historical trigger cannot mint a continuation or suppress ordinary checks', async (t) => {
  const f = await setup(t);
  f.activate(null);
  await f.delegate();
  await f.tick(5);
  assert.equal(f.events.length, 2);
  await f.report();
  assert.doesNotMatch(f.take().text, /Resume occurrence_id=/);
  await assert.rejects(f.write(), inactive);
});

it('two occurrences of the same timer cannot exchange reports or record paths', async (t) => {
  const f = await setup(t, 'sqlite', 2);
  await f.delegate();
  await f.report();
  await f.tick(1);
  const decision_id = f.events[1];
  const second = { decision_id, uri: timerRecordUri(`tm_test:${start + 60_000}`) };
  await f.delegate(decision_id);
  await f.report();
  f.take();
  await assert.rejects(f.write(second), inactive);
  await assert.rejects(f.write({ uri: second.uri }), { code: 'timer_scope' });
  f.take();
  await assert.rejects(f.write(), inactive);
  await assert.rejects(f.write({ ...second, response_to_id: due }), inactive);
  await f.write(second);
});

for (const backend of ['sqlite', 'ov']) {
  it(`${backend}: two active occurrences can finish in reverse order without sharing authority`, async (t) => {
    const f = await setup(t, backend, 2);
    f.tasks.slots = 2;
    await f.delegate();
    const first = f.worker;
    await f.tick(1);
    const second = { decision_id: f.events[1], uri: timerRecordUri(`tm_test:${start + 60_000}`) };
    await f.delegate(second.decision_id);
    assert.equal(f.tasks.running.size, 2);
    await f.report();
    f.take();
    await assert.rejects(f.write(), inactive);
    await f.write(second);
    await f.report('done', first);
    f.take();
    await assert.rejects(f.write(second), inactive);
    await f.write();
    assert.deepEqual(f.writes.map((file) => file.uri), [second.uri, uri]);
  });
}

it('a reopened round does not renew a consumed occurrence write', async (t) => {
  const f = await setup(t);
  const task_id = await f.delegate();
  await f.report('blocked');
  f.take();
  await f.write();
  await f.tick(5);
  const decision_id = f.events[1];
  await f.call('task', { action: 'route', task_id, role: 'owner', trigger_ids: [decision_id] });
  await f.report();
  assert.doesNotMatch(f.take().text, /Resume occurrence_id=/);
  assert.equal(f.state().recordWritten, true);
  await assert.rejects(f.write({ decision_id }), inactive);
  assert.equal(f.writes.length, 1);
});

it('a newer round cannot use a previous report, even when the same timer fired the check', async (t) => {
  const f = await setup(t);
  const task_id = await f.delegate();
  await f.report();
  const first = f.take();
  await f.tick(5);
  const decision_id = f.events[1];
  await f.call('task', { action: 'route', task_id, role: 'owner', trigger_ids: [decision_id] });
  await f.report();
  const next = f.take();
  f.activate(first.receiptId);
  await assert.rejects(f.write(), inactive);
  await assert.rejects(f.write({ decision_id }), inactive);
  f.activate(next.receiptId);
  await assert.rejects(f.write({ decision_id, response_to_id: due }), inactive);
  await f.write({ decision_id });
});

it('a follow-up from another conversation revokes continuation of the timer record', async (t) => {
  const f = await setup(t);
  const task_id = await f.delegate();
  const row = f.store.ingest(chatEvent({ eventId: 'other' })).inbound;
  f.activate(row.seq);
  await f.call('task', { action: 'route', task_id, role: 'context', trigger_ids: [row.eventId] });
  await f.report();
  f.take();
  await assert.rejects(f.write(), inactive);
});

it('neither progress nor a question authorizes a record', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.progress();
  f.activate('task-report:1');
  await assert.rejects(f.write(), inactive);
  await f.report('needs_user');
  f.take();
  await assert.rejects(f.write(), inactive);
});

it('settlement disarms the current report while leaving the occurrence pending', async (t) => {
  const f = await setup(t);
  const id = await f.delegate();
  await f.report();
  f.take();
  f.tasks.settleReports({ taskIds: [id], seqs: [], by: 'stay_silent' });
  await assert.rejects(f.write(), inactive);
  assert.equal(f.repository.getOccurrenceCheck(occurrence).status, 'pending');
});

it('a stopped worker no longer suppresses checks', async (t) => {
  const f = await setup(t, 'sqlite', 1, true);
  const task_id = await f.delegate();
  await f.tick(5);
  await f.call('task', { action: 'stop', task_id });
  await f.tick(10);
  assert.deepEqual(f.events, [due, `timer-check:${occurrence}:2`]);
  await f.write({ decision_id: f.events[1] });
});

for (const backend of ['sqlite', 'ov']) {
  it(`${backend}: default cadence survives delegation and a pending report wins the last check`, async (t) => {
    const f = await setup(t, backend);
    await f.delegate();
    for (const minute of [5, 10, 15, 20]) {
      await f.tick(minute);
      await assert.rejects(f.delegate(f.events.at(-1)), { code: 'task_exists' });
    }
    await f.report();
    assert.equal(f.state().phase, 'report_pending');
    await f.tick(25);
    assert.equal(f.events.length, 6);
    await assert.rejects(f.delegate(f.events.at(-1)), { code: 'task_exists' });
    await assert.rejects(f.write({ decision_id: f.events.at(-1) }), { code: 'task_working' });
    await assert.rejects(f.call('timer', { action: 'finish', occurrence_id: occurrence, reason: 'early' }), { code: 'task_working' });
    f.take();
    assert.equal(f.state().phase, 'report_active');
    assert.ok(f.state().canComplete && f.state().canResume);
    await f.write();
    assert.equal(f.state().canResume, false);
    assert.equal(f.writes.length, 1);
  });

  it(`${backend}: a pending run cannot gain time from a late check or restart`, async (t) => {
    const f = await setup(t, backend, 1, true);
    await f.delegate();
    const until = f.state().expiresAtMs;
    await f.tick(100);
    await f.report();
    await f.restart();
    f.take();
    assert.equal(f.state().expiresAtMs, until);
    f.advance(8 * 24 * 60);
    assert.equal(f.state().phase, 'expired');
    await assert.rejects(f.write(), inactive);
    await f.tick(8 * 24 * 60);
    assert.deepEqual(f.events, [due]);
  });

  for (const compact of [false, true]) {
    it(`${backend}: wait_for_worker is optional and round-trips in ${compact ? 'compact' : 'legacy'} mode`, async (t) => {
      const f = await setup(t, backend);
      const owner = 'ou_owner12345678';
      f.service.config.compactTools = compact;
      f.service.connectors.owners.lark = { id: owner, target: { user_id: owner } };
      const event = f.store.ingest(chatEvent({ senderId: owner, eventId: 'configure' })).inbound;
      f.activate(event.seq);
      const request = { title: 'Check', text: 'Check', timezone: 'UTC', decision_id: event.eventId,
        schedule: { type: 'once', run_at_ms: start + 60_000 }, delivery: { mode: 'owner' } };
      const create = (wait_for_worker) => compact ? f.call('timer', { action: 'create', ...request, wait_for_worker })
        : f.call('create_timer', { ...request, wait_for_worker });
      await assert.rejects(create('yes'), { code: 'invalid_input' });
      assert.equal((await create(true)).data.wait_for_worker, true);
      await f.restart();
      f.activate(event.seq);
      const listed = await f.call(compact ? 'timer' : 'list_timers',
        { decision_id: event.eventId, ...(compact ? { action: 'list' } : {}) });
      assert.equal(listed.data.timers[0].wait_for_worker, true);
      await f.tick(1);
      const check = f.repository.getOccurrenceCheck(f.events.at(-1).slice('timer:'.length));
      assert.equal(check.event.data.timer.wait_for_worker, true);
    });
  }
}

it('the task and its timer decision commit together or neither survives', async (t) => {
  const f = await setup(t);
  f.store.db.exec(`CREATE TRIGGER reject_binding BEFORE UPDATE OF timer_resume ON task_rounds
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await assert.rejects(f.delegate(), /interrupted/);
  assert.equal(f.store.decisionFor('timer', due), null);
  assert.equal(f.tasks.get('t1'), null);
  assert.equal(f.tasks.running.size, 0);
  f.store.db.exec('DROP TRIGGER reject_binding');
  await f.delegate();
  assert.equal(f.state().phase, 'running');
});

it('a queued or retrying worker and a human question cannot be bypassed by another check', async (t) => {
  const f = await setup(t, 'sqlite', 1, true);
  f.tasks.slots = f.tasks.reservedSlots = 0;
  const task_id = await f.delegate();
  assert.equal(f.state().phase, 'queued');
  await f.tick(5);
  await assert.rejects(f.delegate(f.events.at(-1)), { code: 'task_exists' });
  f.tasks.slots = 1;
  f.tasks.pump();
  assert.equal(f.state().phase, 'running');
  await f.end({ error: 'try again', transient: true });
  assert.equal(f.state().phase, 'retrying');
  await f.tick(10);
  await assert.rejects(f.delegate(f.events.at(-1)), { code: 'task_exists' });
  await f.report('needs_user');
  f.take();
  assert.equal(f.state().phase, 'waiting');
  await f.tick(15);
  await assert.rejects(f.call('task', { action: 'route', task_id, role: 'owner', trigger_ids: [f.events.at(-1)] }),
    { code: 'task_exists' });
  await assert.rejects(f.call('timer', { action: 'finish', occurrence_id: occurrence, reason: 'skip' }), { code: 'task_working' });
  assert.equal(f.tasks.get(task_id).status, 'waiting');
});

it('only a structured done report can supply worker success', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.end({ text: 'done' });
  f.take();
  assert.equal(f.state().structured, false);
  assert.equal(f.state().canComplete, false);
  assert.equal(f.state().canResume, true);
});

it('an interrupted write stays held after a restart, without repeating the external operation', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.report();
  f.take();
  f.service.ovTools.write = async (file) => { f.writes.push(file); throw new Error('lost acknowledgement'); };
  await assert.rejects(f.write(), /lost acknowledgement/);
  await f.restart();
  f.take();
  assert.equal(f.state().reason, 'verify_record');
  await assert.rejects(f.write(), inactive);
  assert.equal(f.writes.length, 1);
});

it('missing input evidence cannot be reconstructed from a title, task or live receipt', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.report();
  f.take();
  f.store.db.prepare('DELETE FROM connector_events WHERE seq = ?').run(f.state().originSeq);
  assert.equal(f.state().reason, 'missing_origin');
  await assert.rejects(f.write(), { code: 'unknown_decision' });
  await f.tick(5);
  await assert.rejects(f.delegate(f.events.at(-1)), { code: 'task_exists' });
});

it('cancellation while queued survives the next free slot and a restart', async (t) => {
  const f = await setup(t);
  f.tasks.slots = f.tasks.reservedSlots = 0;
  await f.delegate();
  await f.repository.cancel('tm_test');
  f.tasks.slots = 1;
  f.tasks.pump();
  assert.equal(f.state().phase, 'cancelled');
  assert.equal(f.tasks.running.size, 0);
  await f.restart();
  assert.equal(f.tasks.running.size, 0);
  assert.match(f.tasks.card(f.tasks.get('t1'), { detail: true }), /phase=cancelled/);
});

it('old in-flight rounds are never granted authority by migration', async (t) => {
  const f = await setup(t, 'sqlite', 1, true);
  await f.delegate();
  f.store.db.exec('DROP INDEX task_rounds_timer; ALTER TABLE task_rounds DROP COLUMN timer_resume_state; ALTER TABLE task_rounds DROP COLUMN timer_resume');
  await f.restart();
  await f.restart();
  assert.equal(f.state().phase, 'none');
  await f.tick(5);
  assert.equal(f.events.length, 2);
  await f.report();
  f.take();
  await assert.rejects(f.write(), inactive);
});

it('changed target, revoked authority and multiple workers cannot reuse a report', async (t) => {
  const f = await setup(t);
  await f.delegate();
  await f.report();
  f.take();
  await assert.rejects(f.call('openviking_write', { decision_id: due, uri, content: 'record' }, 'revoked'),
    { code: 'authority_revoked' });
  const check = f.repository.getOccurrenceCheck(occurrence);
  const change = f.store.db.prepare('UPDATE timer_occurrence_checks SET event_json = ? WHERE occurrence_id = ?');
  const original = JSON.stringify(check.event);
  check.event.data.timer.delivery = { mode: 'chat', source: 'other', chat_id: 'other' };
  change.run(JSON.stringify(check.event), occurrence);
  assert.equal(f.state().reason, 'changed_origin');
  await assert.rejects(f.write(), inactive);
  change.run(original, occurrence);
  const origin = f.store.acceptedRow(f.state().originSeq);
  f.tasks.create({ rows: [origin], title: 'Parallel work' });
  assert.equal(f.state().phase, 'multiple');
  assert.equal(f.state().canComplete, false);
  await assert.rejects(f.write(), inactive);
  assert.equal(f.writes.length, 0);
});

it('a failed report identifies the retryable round and never signals success', async (t) => {
  const f = await setup(t);
  const task_id = await f.delegate();
  await f.report('blocked');
  f.take();
  const state = f.state();
  assert.equal(state.phase, 'failed');
  assert.equal(state.canComplete, false);
  assert.ok(state.canRetry && state.canResume);
  await f.tick(5);
  await f.call('task', { action: 'route', task_id, role: 'owner', trigger_ids: [f.events.at(-1)] });
  assert.equal(f.state().round, 2);
  assert.equal(f.state().phase, 'running');
  assert.equal(f.state().canComplete, false);
});
