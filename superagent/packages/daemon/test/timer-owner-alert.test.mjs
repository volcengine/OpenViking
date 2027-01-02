// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { getConnectorManifest } from '../src/connectors/catalog.mjs';
import { ConnectorManager } from '../src/connectors/process.mjs';
import { LarkClient } from '../src/lark.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { chatEvent } from './event-fixture.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { Store } from '../src/store.mjs';
import { TimerConnector, TimerRepository } from '../src/timers.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const start = 1790000000000;
const occurrence = 'tm_private:' + start;
const owner = { id: 'ou_test_owner', target: { user_id: 'ou_test_owner' } };
const valid = { message_id: 'om_notice1234' };

test('a completion operation suppresses alerts', async t => {
  const f = await rig(t);
  await f.exhaust();
  f.service.timerOperations = new Set([occurrence]);
  await f.tick(32);
  assert.equal(f.calls.length, 0);
  assert.equal(f.warnings(), 0);
  f.service.timerOperations.clear();
  await f.repository.markOccurrenceCompleted(occurrence);
  await f.tick(33);
  assert.equal(f.calls.length, 0);
});

for (const [reason, mutate] of Object.entries({
  'different configured owner': f => { f.config.larkOwnerOpenId = 'ou_other'; },
  'ambiguous target': f => f.bind({ ...owner, target: { ...owner.target, chat_id: 'oc_other' } }),
  'external program': f => { f.connector.instance.command = 'untrusted'; },
  'another primary': f => { f.config.channel = 'slack'; },
  'missing owner': f => f.bind(null),
})) {
  test(reason + ' never falls back to the timer destination or another channel', async t => {
    const f = await rig(t);
    await f.exhaust();
    await mutate(f);
    await f.tick(32);
    assert.equal(f.calls.length, 0);
    assert.equal(f.outbox().length, 0);
    assert.equal(f.warnings(), 1);
  });
}

test('auth-only Lark binding recovers after cold start without a configured owner id', async t => {
  const f = await rig(t, { timezone: 'Asia/Tokyo' });
  assert.equal(f.config.larkOwnerOpenId, undefined);
  await f.exhaust();
  f.connector.checked = false;
  await f.tick(30);
  assert.equal(f.calls.length, 0);
  const client = new LarkClient({ profile: 'fixture', larkCliBin: 'mock' }, {
    async run() {
      return { code: 0, stdout: JSON.stringify({ identities: { user: { openId: 'ou_checked' } } }) };
    },
  }, logger);
  await f.bind(await client.owner(['--profile', 'fixture']));
  await f.tick(31);
  await f.drain();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].input.user_id, 'ou_checked');
  assert.match(f.calls[0].input.content.text, /2026-09-21 23:13 Asia\/Tokyo/);
  assert.equal(f.outbox()[0].status, 'SENT');
});

test('an outage past the bounded review window stays local after reconnect', async t => {
  const f = await rig(t);
  await f.exhaust();
  f.connector.checked = false;
  await f.tick(30);
  await f.tick(32);
  assert.equal(f.warnings(), 1);
  await f.bind(owner);
  await f.tick(33);
  assert.equal(f.calls.length, 0);
  assert.equal(f.outbox().length, 0);
});

test('invalid time zone is never copied into the private message', async t => {
  const f = await rig(t);
  await f.exhaust();
  const event = f.repository.getOccurrenceCheck(occurrence).event;
  event.data.timer.timezone = 'Bad zone https://example.invalid @all';
  f.db.prepare('UPDATE timer_occurrence_checks SET event_json = ? WHERE occurrence_id = ?').run(JSON.stringify(event), occurrence);
  await f.tick(30);
  assert.match(f.calls[0].input.content.text, /2026-09-21 14:13 UTC/);
  assert.doesNotMatch(f.calls[0].input.content.text, /Bad|https|@/);
});

test('the outbox cannot reclaim an uncertain notice even if the activity was pruned', async t => {
  const f = await rig(t, { send: async () => ({}) });
  const attempts = [];
  const reserve = f.store.reserveOutbox.bind(f.store);
  f.store.reserveOutbox = options => { attempts.push(options); return reserve(options); };
  await f.exhaust();
  await f.tick(30);
  await f.drain();
  const record = f.store.recordActivity.bind(f.store);
  f.store.recordActivity = activity => activity.kind === 'timer.unresolved' || record(activity);
  f.service.timerRecords.schedule(f.repository.getOccurrenceCheck(occurrence));
  f.review();
  await f.drain();
  assert.equal(attempts[0].retryUncertain, false);
  assert.equal(reserve(attempts[0]).claimed, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.outbox()[0].status, 'UNCERTAIN');
});

async function rig(t, { backend = 'sqlite', channel = 'lark', identity = owner,
  send = async () => valid, disk = false, runs = 1, timezone = 'UTC' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-alert-'));
  const config = { channel, workspace: dir, instanceId: 'primary', connectors: [channel] };
  const manager = new ConnectorManager(config, {}, logger);
  const connector = manager.connector(channel);
  const calls = [];
  connector.spawn = () => { connector.child = {}; };
  async function bind(value) {
    connector.request = async op => op === 'spec' ? { manifest: getConnectorManifest(channel) } : { owner: value };
    await connector.preflight();
  }
  await bind(identity);
  connector.invoke = async (action, input) => {
    calls.push({ action, input });
    return send(input);
  };
  const client = backend === 'ov' && new OVConnection({ url: (await fakeOV(t)).url, user: 'tester' });
  let now = start, store, service, repository, scheduler, active;
  const clock = () => now;
  const events = [];
  async function open() {
    store?.close();
    store = new Store(disk ? path.join(dir, 'local.db') : ':memory:', logger);
    if (!events.length) store.initializeCognition('codex', 'token');
    repository = client ? await new OVTimerRepository(client, 'primary').load() : new TimerRepository(store.db);
    service = new ActionService({ config, connectors: manager, store, timers: repository, logger, clock,
      hasTurnInput: seq => seq === active });
    scheduler = new TimerConnector({ autoStart: false, now: clock, repository,
      reviewChecks: at => service.timerRecords.review(at),
      onExhausted: check => service.timerRecords.schedule(check),
      submitEvent: async event => { events.push(store.ingest(normalizeEvent(event)).inbound.seq); } });
  }
  await open();
  t.after(async () => {
    await service.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await repository.create({ timerId: 'tm_private', title: 'omit-title', text: 'omit-contents https://example.invalid',
    delivery: { mode: 'chat', source: 'lark', chat_id: 'oc_secret' }, timezone,
    createdFromSource: 'lark', createdFromEventId: 'omit-source', createdAtMs: start,
    schedule: runs === 1 ? { type: 'once', run_at_ms: start } : { type: 'interval', interval_ms: 3600000, anchor_at_ms: start },
    maxRuns: runs, nextRunAtMs: start });
  async function tick(minute) {
    now = start + minute * 60000;
    await scheduler.fireDueOnce();
  }
  async function exhaust(offset = 0) {
    for (const minute of [0, 5, 10, 15, 20, 25]) await tick(offset + minute);
  }
  return { config, manager, connector, calls, events, bind, open, tick, exhaust,
    active(value) { active = value; },
    get service() { return service; }, get repository() { return repository; },
    get db() { return store.db; }, get store() { return store; },
    outbox: () => store.db.prepare('SELECT * FROM outbox ORDER BY id').all(),
    warnings: () => store.db.prepare("SELECT count(*) AS n FROM activities WHERE kind='timer.unresolved'").get().n,
    review: () => service.timerRecords.review(now),
    drain: () => Promise.all([...service.timerAlerts]),
  };
}

for (const backend of ['sqlite', 'ov']) {
  test(backend + ' sends one private notice, never a result', async t => {
    const f = await rig(t, { backend, disk: true });
    await f.exhaust();
    await f.tick(29);
    assert.equal(f.calls.length, 0);
    f.active(f.events.at(-1));
    await f.tick(30);
    assert.equal(f.warnings(), 0);
    f.active(null);
    await f.open();
    await f.tick(31);
    await f.drain();
    const [call] = f.calls;
    assert.equal(call.action, 'message.send');
    assert.equal(call.input.user_id, owner.id);
    assert.equal(call.input.chat_id, undefined);
    assert.equal(call.input.require_receipt, true);
    assert.match(call.input.content.text, /UTC.*检查次数.*核实/);
    assert.doesNotMatch(call.input.content.text, /omit|https?:|oc_secret|tm_private|ou_test/);
    const [row] = f.outbox();
    assert.equal(row.inbound_seq, null);
    assert.equal(row.caller, 'daemon');
    assert.equal(row.status, 'SENT');
    assert.equal(row.remote_message_id, valid.message_id);
    assert.equal(f.db.prepare('SELECT 1 FROM timer_delivery_claims').get(), undefined);
    assert.equal(f.db.prepare('SELECT 1 FROM decisions').get(), undefined);
    await f.open();
    await f.bind({ id: 'ou_rebound', target: { user_id: 'ou_rebound' } });
    f.service.timerRecords.schedule(f.repository.getOccurrenceCheck(occurrence));
    await f.tick(32);
    assert.equal(f.calls.length, 1);
    assert.equal(f.events.length, 6);
    assert.equal(f.warnings(), 1);
    assert.equal(f.repository.getOccurrenceCheck(occurrence).status, 'exhausted');
  });

  test(backend + ': settlement during the last turn and cancellation suppress the notice', async t => {
    for (const method of ['markOccurrenceCompleted', 'deleteOccurrenceCheck']) {
      const f = await rig(t, { backend });
      await f.exhaust();
      await f.repository[method](occurrence);
      await f.tick(30);
      assert.equal(f.warnings(), 0);
      assert.equal(f.calls.length, 0);
    }
  });
}

test('a second occurrence has its own claim, including when the first send is outstanding', async t => {
  const gate = Promise.withResolvers();
  const f = await rig(t, { runs: 2, send: () => gate.promise });
  try {
    await f.exhaust();
    await f.tick(30);
    f.service.timerRecords.schedule(f.repository.getOccurrenceCheck(occurrence));
    f.review();
    assert.equal(f.calls.length, 1);
    assert.equal(f.outbox()[0].status, 'PENDING');
    await f.exhaust(60);
    await f.tick(90);
    assert.equal(f.calls.length, 2);
    assert.notEqual(f.calls[0].input.idempotency_key, f.calls[1].input.idempotency_key);
  } finally { gate.resolve(valid); }
});

for (const [cause, send] of Object.entries({
  missing: async () => ({}),
  timeout: async () => { throw new Error('lost response'); },
  conflict: async () => ({ ...valid, data: { message_id: 'other' } }),
  negative: async () => ({ ...valid, ok: false }),
  recipient: async () => ({ ...valid, user_id: 'ou_someone_else' }),
  group: async () => ({ ...valid, chat_type: 'group', chat_id: 'oc_unknown' }),
})) {
  test(cause + ' keeps an uncertain private alert without retry', async t => {
    const f = await rig(t, { disk: true, send });
    await f.exhaust();
    await f.tick(30);
    await f.drain();
    assert.equal(f.outbox()[0].status, 'UNCERTAIN');
    await f.open();
    f.service.timerRecords.schedule(f.repository.getOccurrenceCheck(occurrence));
    f.review();
    assert.equal(f.calls.length, 1);
    assert.equal(f.outbox()[0].attempt_count, 1);
  });
}

test('an interrupted send survives restart as uncertain without blocking other work', async t => {
  const f = await rig(t, { disk: true, send: () => new Promise(() => {}) });
  await f.exhaust();
  await f.tick(30);
  assert.equal(f.outbox()[0].status, 'PENDING');
  await f.open();
  f.service.timerRecords.schedule(f.repository.getOccurrenceCheck(occurrence));
  f.review();
  assert.equal(f.outbox()[0].status, 'UNCERTAIN');
  assert.equal(f.calls.length, 1);
});

test('the last known owner is not the latest checked owner after a failed rebind', async t => {
  const f = await rig(t);
  await f.exhaust();
  await f.bind(null);
  assert.deepEqual(f.manager.owner('lark'), owner);
  await f.tick(30);
  assert.equal(f.warnings(), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.outbox().length, 0);
});

test('pre-upgrade exhausted entries do not create owner notices', async t => {
  const f = await rig(t, { disk: true });
  await f.tick(0);
  f.repository.rescheduleOccurrenceCheck(occurrence, { attempt: 5, nextCheckAtMs: start });
  await f.open();
  await f.tick(31);
  assert.equal(f.calls.length, 0);
  assert.equal(f.warnings(), 0);
});

for (const [channel, id, target, group] of [
  ['lark', owner.id, owner.target, { chat_id: 'oc_group' }],
  ['dingtalk', '~dingtalk-owner:' + 'a'.repeat(64), { user_id: '~dingtalk-owner:' + 'a'.repeat(64) }, { chat_id: 'dtc_group' }],
  ['slack', 'U1234', { chat_id: 'D1234' }, { chat_id: 'C1234' }],
  ['onebot', '1234', { chat_id: 'private:1234' }, { chat_id: 'group:1234' }],
  ['telegram', '1234', { chat_id: '1234' }, { chat_id: '-1234' }],
  ['qq', 'owner_42', { chat_id: 'owner_42' }, { chat_id: 'other' }],
  ['weixin', 'peer@im.wechat', { chat_id: 'peer@im.wechat' }, { chat_id: 'group@chatroom' }],
]) {
  test(channel + ' only accepts its checked private owner target', async t => {
    const f = await rig(t, { channel, identity: { id, target } });
    assert.deepEqual(f.manager.privateOwner(channel), { id, target });
    await f.exhaust();
    await f.bind({ id, target: group });
    await f.tick(30);
    assert.equal(f.warnings(), 1);
    assert.equal(f.calls.length, 0);
  });
}

test('a pending legacy console review remains local even across restart', async t => {
  const f = await rig(t, { disk: true });
  await f.tick(0);
  f.repository.rescheduleOccurrenceCheck(occurrence, { attempt: 5, nextCheckAtMs: start + 1800000 });
  f.db.prepare('INSERT INTO timer_check_reviews VALUES (?, ?, ?)').run(occurrence, start + 1800000, start + 86400000);
  await f.open();
  await f.tick(30);
  assert.equal(f.warnings(), 1);
  assert.equal(f.calls.length, 0);
});

for (const source of ['lark', 'other', null]) {
  test('private alert receipt checks known group evidence on this connector only: ' + source, async t => {
    const chatId = 'oc_notice_result';
    const f = await rig(t, { send: async () => ({ ...valid, chat_id: chatId }) });
    if (source) f.store.ingest(chatEvent({ chatType: 'group', chatId, connectorInstance: source }));
    await f.exhaust();
    await f.tick(30);
    await f.drain();
    assert.equal(f.outbox()[0].status, source === 'lark' ? 'UNCERTAIN' : 'SENT');
    assert.equal(f.calls.length, 1);
  });
}

function workers(f) {
  const { db } = f;
  const tasks = new TaskManager({ db, config: f.config, executor: {}, inbox: { db } });
  f.service.attachTasks(tasks);
  const row = f.store.acceptedRow(f.events[0]);
  for (const [id, status] of [['a', 'running'], ['b', 'queued']]) {
    db.prepare(`INSERT INTO tasks (id, title, status, session_id, workdir, created_at_ms, updated_at_ms)
      VALUES (?, 'review', ?, ?, '', ?, ?)`).run(id, status, id, start, start);
    db.prepare(`INSERT INTO task_rounds(task_id, round, origin_seq, origin_event, origin_instance, origin_scope,
      opened_at_ms) VALUES (?, 1, ?, ?, 'timer', ?, ?)`)
      .run(id, row.seq, row.event_id, row.scope_key, start);
    db.prepare(`INSERT INTO task_inputs(task_id, round, seq, role, text, created_at_ms)
      VALUES (?, 1, ?, 'owner', 'work', ?)`).run(id, row.seq, start);
  }
}

for (const backend of ['sqlite', 'ov']) {
  test(backend + ': multiple current workers defer only the warning until all reports are settled', async t => {
    const f = await rig(t, { backend });
    await f.exhaust();
    workers(f);
    await f.tick(30);
    assert.equal(f.calls.length, 0);
    f.db.exec("UPDATE tasks SET status='done' WHERE id='a'");
    await f.tick(31);
    assert.equal(f.calls.length, 0);
    f.db.exec("UPDATE tasks SET status='waiting' WHERE id='b'");
    await f.tick(32);
    assert.equal(f.calls.length, 0);
    f.db.exec("UPDATE tasks SET status='done' WHERE id='b'");
    const report = f.db.prepare(`INSERT INTO task_reports(task_id,round,state,structured,created_at_ms)
      VALUES ('b',1,'done',1,?)`).run(start).lastInsertRowid;
    f.db.prepare('INSERT INTO task_report_deliveries(report_id,created_at_ms) VALUES (?,?)').run(report, start);
    await f.tick(33);
    assert.equal(f.warnings(), 0);
    f.db.prepare("UPDATE task_report_deliveries SET settled_by='unrelayed',settled_at_ms=? WHERE report_id=?").run(start, report);
    await f.tick(34);
    await f.drain();
    await f.tick(35);
    assert.equal(f.calls.length, 1);
    assert.equal(f.warnings(), 1);
  });
}

test('a later task round and a handed-back input cannot hold this review indefinitely', async t => {
  const f = await rig(t);
  await f.exhaust();
  workers(f);
  f.db.exec("UPDATE tasks SET round=2 WHERE id='a'");
  f.db.prepare("UPDATE task_inputs SET handed_back_at_ms=? WHERE task_id='b'").run(start);
  await f.tick(30);
  assert.equal(f.calls.length, 1);
});

test('the last check still held by the inbox cannot trigger a notice', async t => {
  const f = await rig(t);
  await f.exhaust();
  f.db.exec('CREATE TABLE IF NOT EXISTS inbox_pending(seq INTEGER)');
  f.db.prepare('INSERT INTO inbox_pending(seq) VALUES (?)').run(f.events.at(-1));
  await f.tick(30);
  assert.equal(f.warnings(), 0);
  f.db.exec('DELETE FROM inbox_pending');
  await f.tick(31);
  assert.equal(f.calls.length, 1);
});

test('a failed final check commit cannot manufacture an unresolved occurrence', async t => {
  const f = await rig(t);
  for (const minute of [0, 5, 10, 15, 20]) await f.tick(minute);
  f.repository.rescheduleOccurrenceCheck = () => { throw new Error('unavailable'); };
  await assert.rejects(f.tick(25), /unavailable/);
  await assert.rejects(f.tick(30), /unavailable/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.warnings(), 0);
});
