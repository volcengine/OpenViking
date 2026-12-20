// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessageInbox } from '../src/inbox.mjs';
import { TaskManager } from '../src/tasks.mjs';
import {
  processIdentity, processMatches, WORKER_HEARTBEAT_TIMEOUT_MS,
  workerHeartbeatEveryMs, workerHeartbeatSweepMs, workerHeartbeatTimeoutMs,
} from '../src/worker-heartbeat.mjs';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
let sequence = 0;

function row(fields = {}) {
  sequence += 1;
  return {
    seq: sequence,
    event_id: `e${sequence}`,
    connector_instance: 'lark',
    source: 'lark',
    scope_key: 'lark:oc_a:',
    chat_id: 'oc_a',
    thread_id: null,
    message_id: `om_${sequence}`,
    chat_type: 'p2p',
    sender_id: 'ou_alice',
    content: `line ${sequence}`,
    ...fields,
  };
}

function fakeExecutor() {
  const turns = [];
  return {
    turns,
    start({ task, prompt, authority, onHeartbeat = null, onSession = null }) {
      let alive = true;
      let resolveDone = null;
      const done = new Promise((resolve) => { resolveDone = resolve; });
      const handle = {
        done,
        alive: () => alive,
        stops: 0,
        stop() { this.stops += 1; },
      };
      const turn = {
        task, prompt, authority, onHeartbeat, onSession, handle,
        setAlive(value) { alive = value; },
        finish(result = { text: '' }) { alive = false; resolveDone(result); },
      };
      turns.push(turn);
      return handle;
    },
  };
}

function setup(t, { timeout = 10_000, executor = fakeExecutor(), ...options } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, message_id TEXT)');
  db.exec('CREATE TABLE outbox (id INTEGER PRIMARY KEY, inbound_seq INTEGER, remote_message_id TEXT)');
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const relayed = [];
  const activities = [];
  const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const publish = inbox.publish.bind(inbox);
  inbox.publish = (entry) => { relayed.push({ item: entry.item, meta: entry.meta }); return publish(entry); };
  const tasks = new TaskManager({
    db,
    config: { workspace, workerHeartbeatTimeoutMs: timeout },
    executor,
    inbox,
    lineFor: (input) => `[chat=${input.chat_id} msg=${input.message_id} event=${input.event_id}] ${input.content}`,
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
    now,
    ...options,
  });
  t.after(() => { tasks.shutdown(); inbox.stop(); });
  return {
    db, tasks, executor, inbox, relayed, activities, workspace,
    now: () => clock,
    advance(ms) { clock += ms; },
    setClock(value) { clock = value; },
  };
}

async function createTask(tasks, fields = {}, extra = {}) {
  const input = row(fields);
  const task = tasks.create({ rows: [input], title: extra.title ?? 'heartbeat task', runtime: 'pi', ...extra });
  return { task, input };
}

test.describe('worker heartbeat helpers', () => {
  test('timeouts, renewal and sweep intervals stay bounded and disabled by zero', () => {
    assert.equal(workerHeartbeatTimeoutMs({}), WORKER_HEARTBEAT_TIMEOUT_MS);
    assert.equal(workerHeartbeatTimeoutMs({ workerHeartbeatTimeoutMs: 0 }), 0);
    assert.equal(workerHeartbeatTimeoutMs({ workerHeartbeatTimeoutMs: -100 }), 0);
    assert.equal(workerHeartbeatTimeoutMs({ workerHeartbeatTimeoutMs: 5000 }), 5000);
    assert.equal(workerHeartbeatEveryMs({ workerHeartbeatTimeoutMs: 0 }), 0);
    assert.equal(workerHeartbeatEveryMs({ workerHeartbeatTimeoutMs: 2000 }), 1000);
    assert.equal(workerHeartbeatEveryMs({ workerHeartbeatTimeoutMs: 50_000 }), 12_500);
    assert.equal(workerHeartbeatEveryMs({ workerHeartbeatTimeoutMs: 600_000 }), 30_000);
    assert.equal(workerHeartbeatSweepMs({ workerHeartbeatTimeoutMs: 0 }), 0);
    assert.equal(workerHeartbeatSweepMs({ workerHeartbeatTimeoutMs: 2000 }), 1000);
    assert.equal(workerHeartbeatSweepMs({ workerHeartbeatTimeoutMs: 600_000 }), 60_000);
    assert.equal(workerHeartbeatSweepMs({ workerHeartbeatTimeoutMs: 10_000_000 }), 60_000);
  });

  test('process identity only matches the same process and refuses unknown identities', () => {
    assert.equal(processMatches(process.pid, null), false);
    assert.equal(processMatches(process.pid, ''), false);
    if (process.platform === 'linux') {
      const identity = processIdentity(process.pid);
      assert.ok(identity);
      assert.equal(processMatches(process.pid, identity), true);
      assert.equal(processMatches(process.pid, `${identity}x`), false);
    } else {
      assert.equal(processIdentity(process.pid), null);
      assert.equal(processMatches(process.pid, 'anything'), false);
    }
  });
});

test.describe('worker heartbeat lease', () => {
  test('adds heartbeat columns and their index to an existing task table', (t) => {
    const { db } = setup(t);
    const columns = db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name);
    for (const column of ['heartbeat_at_ms', 'worker_owner', 'worker_pid', 'worker_start']) {
      assert.ok(columns.includes(column), column);
    }
    const indexes = db.prepare('PRAGMA index_list(tasks)').all().map((index) => index.name);
    assert.ok(indexes.includes('tasks_heartbeat'));
  });

  test('renews the lease for the current turn token only and keeps pid identity', (t) => {
    const { tasks, executor, now } = setup(t);
    createTask(tasks, {}, { slots: 10 });
    const turn = executor.turns[0];
    const started = now();

    assert.equal(tasks.touchHeartbeat('t1', 'wrong-token', { pid: 111, start: 'boot:1' }), false);
    assert.equal(tasks.touchHeartbeat(turn.task.id, turn.authority, { pid: 4242, start: 'boot:1' }), true);
    const task = tasks.get(turn.task.id);
    assert.equal(task.heartbeat_at_ms, started);
    assert.equal(task.worker_pid, 4242);
    assert.equal(task.worker_start, 'boot:1');
    assert.ok(task.worker_owner);
  });

  test('renewal advances heartbeat and a heartbeat without a pid keeps the recorded identity', (t) => {
    const { tasks, executor, now, advance } = setup(t);
    createTask(tasks, {}, { slots: 10 });
    const id = executor.turns[0].task.id;
    const turn = executor.turns[0];
    const started = now();
    advance(1000);
    assert.equal(tasks.touchHeartbeat(id, turn.authority, { pid: 4242, start: 'boot:1' }), true);
    assert.equal(tasks.get(id).heartbeat_at_ms, started + 1000);
    advance(500);
    assert.equal(tasks.touchHeartbeat(id, turn.authority, { pid: 5151, start: 'boot:2' }), true);
    advance(500);
    assert.equal(tasks.touchHeartbeat(id, turn.authority, {}), true);
    const task = tasks.get(id);
    assert.equal(task.heartbeat_at_ms, started + 2000);
    assert.equal(task.worker_pid, 5151);
    assert.equal(task.worker_start, 'boot:2');
  });

  test('a lost worker row converges to failed, bound to one report and delivery', async (t) => {
    const { db, tasks, activities, relayed, now } = setup(t, { slots: 0, reservedSlots: 0 });
    const { task } = await createTask(tasks, {}, { slots: 0, reservedSlots: 0 });
    db.prepare("UPDATE tasks SET status = 'running', heartbeat_at_ms = ?, worker_owner = 'old-owner', worker_pid = 999999, worker_start = 'boot:gone' WHERE id = ?")
      .run(now() - 20_000, task.id);

    const converged = await tasks.sweepStaleWorkers();
    assert.deepEqual(converged, [task.id]);
    const settled = tasks.get(task.id);
    assert.equal(settled.status, 'failed');
    assert.ok(settled.ended_at_ms);
    assert.equal(settled.worker_pid, null);
    assert.equal(settled.worker_start, null);
    assert.equal(settled.worker_owner, null);

    const reports = db.prepare('SELECT * FROM task_reports WHERE task_id = ? ORDER BY id').all(task.id);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].state, 'failed');
    assert.match(reports[0].summary, /Worker lost contact at .*heartbeat older than 10s/);
    assert.match(reports[0].summary, /ended without a result/);
    assert.doesNotMatch(reports[0].summary, /surviving process was stopped/);
    const delivery = db.prepare('SELECT * FROM task_report_deliveries WHERE report_id = ?').get(reports[0].id);
    assert.ok(delivery);
    assert.equal(relayed.length, 1);
    assert.match(relayed[0].item.text, /failed|ended without a result|worker/i);
    const roundOutcome = db.prepare('SELECT outcome FROM task_rounds WHERE task_id = ? AND round = 1').get(task.id);
    assert.equal(roundOutcome.outcome, 'failed');
    const lost = activities.find((entry) => entry.kind === 'task.worker_lost');
    assert.ok(lost);
    assert.equal(lost.status, 'FAILED');
    assert.equal(lost.metadata.task, task.id);
    assert.equal(lost.metadata.killed, false);
  });

  test('stops a surviving orphan only when its recorded identity matches', async (t) => {
    if (process.platform !== 'linux') return;
    const identity = processIdentity(process.pid);
    assert.ok(identity);
    const calls = [];
    const { db, tasks, now } = setup(t, {
      slots: 0, reservedSlots: 0,
      terminate: (child, signal) => { calls.push({ pid: child.pid, signal }); },
    });
    const { task } = await createTask(tasks, {}, { slots: 0, reservedSlots: 0 });
    db.prepare("UPDATE tasks SET status = 'running', heartbeat_at_ms = ?, worker_pid = ?, worker_start = ? WHERE id = ?")
      .run(now() - 20_000, process.pid, identity, task.id);

    assert.deepEqual(await tasks.sweepStaleWorkers(), [task.id]);
    assert.deepEqual(calls, [{ pid: process.pid, signal: 'SIGKILL' }]);
    const report = db.prepare('SELECT summary FROM task_reports WHERE task_id = ?').get(task.id);
    assert.match(report.summary, /surviving process was stopped/);
  });

  test('a recycled pid is never signalled', async (t) => {
    const calls = [];
    const { db, tasks, now, activities } = setup(t, {
      slots: 0, reservedSlots: 0,
      terminate: (child, signal) => { calls.push({ pid: child.pid, signal }); },
    });
    const { task } = await createTask(tasks, {}, { slots: 0, reservedSlots: 0 });
    db.prepare("UPDATE tasks SET status = 'running', heartbeat_at_ms = ?, worker_pid = ?, worker_start = ? WHERE id = ?")
      .run(now() - 20_000, process.pid, 'boot:other', task.id);
    assert.deepEqual(await tasks.sweepStaleWorkers(), [task.id]);
    assert.deepEqual(calls, []);
    const lost = activities.find((entry) => entry.kind === 'task.worker_lost');
    assert.equal(lost.metadata.killed, false);
  });

  test('a live in-process worker is not converged even when its heartbeat is old', async (t) => {
    const { db, tasks, executor, now } = setup(t);
    await createTask(tasks, {}, { slots: 10 });
    const turn = executor.turns[0];
    db.prepare('UPDATE tasks SET heartbeat_at_ms = ? WHERE id = ?').run(now() - 20_000, turn.task.id);
    assert.deepEqual(await tasks.sweepStaleWorkers(), []);
    assert.equal(tasks.get(turn.task.id).status, 'running');
    assert.equal(turn.handle.stops, 0);
    turn.finish({ text: '' });
  });

  test('an in-process worker whose process is gone converges and late exit output is ignored', async (t) => {
    const { db, tasks, executor, activities, relayed, now } = setup(t);
    const { task } = await createTask(tasks, {}, { slots: 10 });
    const turn = executor.turns[0];
    turn.onSession('original-session');
    turn.setAlive(false);
    db.prepare('UPDATE tasks SET heartbeat_at_ms = ? WHERE id = ?').run(now() - 20_000, task.id);
    assert.deepEqual(await tasks.sweepStaleWorkers(), [task.id]);
    assert.equal(turn.handle.stops, 1);
    assert.equal(tasks.running.has(task.id), false);
    assert.equal(tasks.get(task.id).status, 'failed');
    assert.equal(tasks.touchHeartbeat(task.id, turn.authority, { pid: 1, start: 'x' }), false);
    const reportCount = db.prepare('SELECT COUNT(*) AS count FROM task_reports WHERE task_id = ?').get(task.id).count;
    assert.equal(reportCount, 1);
    assert.equal(relayed.length, 1);
    turn.onSession('late-session');
    turn.finish({ text: 'late output' });
    await settle();
    assert.equal(tasks.get(task.id).status, 'failed');
    assert.equal(tasks.get(task.id).last_session, 'original-session');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_reports WHERE task_id = ?').get(task.id).count, reportCount);
    assert.equal(relayed.length, 1);
    assert.equal(activities.filter((entry) => entry.kind === 'task.worker_lost').length, 1);
  });

  test('a final report filed before the worker went silent is kept, not replaced by a failure', async (t) => {
    const { db, tasks, executor, relayed, activities, now } = setup(t);
    const { task } = await createTask(tasks, {}, { slots: 10 });
    const turn = executor.turns[0];
    tasks.report(task.id, { state: 'done', summary: 'finished', draft: 'finished result' });
    turn.setAlive(false);
    db.prepare('UPDATE tasks SET heartbeat_at_ms = ? WHERE id = ?').run(now() - 20_000, task.id);
    assert.deepEqual(await tasks.sweepStaleWorkers(), [task.id]);
    const settled = tasks.get(task.id);
    assert.equal(settled.status, 'done');
    assert.equal(settled.draft, 'finished result');
    const reports = db.prepare('SELECT * FROM task_reports WHERE task_id = ? ORDER BY id').all(task.id);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].state, 'done');
    assert.ok(db.prepare('SELECT * FROM task_report_deliveries WHERE report_id = ?').get(reports[0].id));
    assert.equal(relayed.length, 1);
    assert.match(relayed[0].item.text, /finished result/);
    const lost = activities.find((entry) => entry.kind === 'task.worker_lost');
    assert.match(lost.summary, /final report was kept/);
  });

  test('inputs routed to a lost worker are handed back to the router', async (t) => {
    const { db, tasks, executor, relayed, now } = setup(t);
    const { task } = await createTask(tasks, {}, { slots: 10 });
    executor.turns[0].setAlive(false);
    tasks.route(task.id, [row({ content: 'follow up' })], 'owner');
    db.prepare('UPDATE tasks SET heartbeat_at_ms = ? WHERE id = ?').run(now() - 20_000, task.id);
    await tasks.sweepStaleWorkers();
    const inputs = db.prepare("SELECT * FROM task_inputs WHERE task_id = ? AND role = 'owner' AND seq != (SELECT origin_seq FROM tasks WHERE id = ?)").all(task.id, task.id);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0].text, /follow up/);
    assert.ok(inputs[0].handed_back_at_ms);
    assert.ok(relayed.some((entry) => entry.meta?.kind === 'task.handback'));
    executor.turns[0].finish();
    await settle();
  });

  test('zero timeout disables the sweep and its timers', async (t) => {
    const { db, tasks, now } = setup(t, { timeout: 0, slots: 0, reservedSlots: 0 });
    const { task } = await createTask(tasks, {}, { slots: 0, reservedSlots: 0 });
    db.prepare("UPDATE tasks SET status = 'running', heartbeat_at_ms = ? WHERE id = ?").run(now() - 20_000, task.id);
    assert.deepEqual(await tasks.sweepStaleWorkers(), []);
    assert.equal(tasks.get(task.id).status, 'running');
    tasks.startSweeps({ delayMs: 10, everyMs: 20 });
    assert.equal(tasks.heartbeatTimers, null);
    assert.ok(tasks.sweepTimers);
  });

  test('startSweeps installs heartbeat timers and shutdown clears them', (t) => {
    const { tasks } = setup(t, { timeout: 10_000 });
    tasks.startSweeps({ delayMs: 10, everyMs: 20 });
    assert.equal(tasks.heartbeatTimers.length, 2);
    tasks.shutdown();
    assert.equal(tasks.heartbeatTimers, null);
  });

  test('restore stops a matching orphan then requeues the task for a new worker', (t) => {
    if (process.platform !== 'linux') return;
    const identity = processIdentity(process.pid);
    const calls = [];
    const { db, tasks: old, now } = setup(t, { slots: 0, reservedSlots: 0 });
    const { task } = { task: old.create({ rows: [row()], title: 'orphan', runtime: 'pi' }) };
    db.prepare("UPDATE tasks SET status = 'running', heartbeat_at_ms = ?, worker_pid = ?, worker_start = ?, turns = 0 WHERE id = ?")
      .run(now() - 20_000, process.pid, identity, task.id);
    old.shutdown();

    const executor = fakeExecutor();
    const next = new TaskManager({
      db,
      config: { workspace: fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-restore-')), workerHeartbeatTimeoutMs: 10_000 },
      executor,
      inbox: new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } }),
      lineFor: (input) => input.content,
      now: () => now(),
      slots: 2,
      terminate: (child, signal) => { calls.push({ pid: child.pid, signal }); },
    });
    t.after(() => next.shutdown());
    next.restore();
    assert.deepEqual(calls, [{ pid: process.pid, signal: 'SIGKILL' }]);
    assert.equal(executor.turns.length, 1);
    assert.equal(next.get(task.id).status, 'running');
    assert.equal(next.get(task.id).worker_pid, null);
    assert.equal(next.get(task.id).worker_start, null);
  });
});
