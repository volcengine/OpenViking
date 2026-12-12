// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { TaskProgress } from '../src/extensions/task-progress.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const GROUP = 'oc_test_oncall';
const TOKEN = 'router-token';
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function clock() {
  let current = 1_790_000_000_000;
  const timers = new Set();
  return {
    now: () => current,
    setTimer: (call, delay) => {
      const timer = { call, at: current + delay };
      timers.add(timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer),
    async advance(ms) {
      current += ms;
      for (const timer of [...timers]) if (timer.at <= current) {
        timers.delete(timer);
        timer.call();
      }
      await settle();
    },
  };
}

function setup(t, { groups = [`primary:${GROUP}`], connectorSend = null, eventFields = {}, dryRun = false } = {}) {
  const time = clock();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'task-progress-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', TOKEN);
  const inbound = chatEvent({ eventId: 'evt-test-oncall', chatId: GROUP, chatType: 'group',
    messageId: 'om_test_oncall', threadId: 'omt_test_oncall', createTimeMs: time.now(), ...eventFields });
  const accepted = store.ingest(inbound).inbound;
  const config = { workspace, tempDir: workspace, channel: 'lark', scheduler: 'workers', maxReplyChars: 1000, dryRun };
  const connectors = fakeConnectors({ run: connectorSend ?? (() => ({ message_id: `om_test_outbox_${connectors.calls.length}` })) });
  const service = new ActionService({ config, store, connectors, logger, clock: time.now });
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const turns = [];
  const executor = {
    start({ authority, prompt }) {
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      turns.push({ authority, prompt, finish });
      return { done, stop: () => finish({ error: 'stopped' }) };
    },
  };
  const progress = new TaskProgress({ groups, instanceId: 'primary', eventFor: (seq) => store.inboundBySeq(seq),
    deliver: (event, text, purpose) => service.replyTaskProgress(event, text, purpose), ...time });
  const tasks = new TaskManager({ config, db: store.db, executor, inbox, progress, lineFor: (row) => row.content, now: time.now });
  service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
  const call = (name, args, authority = TOKEN) => service.call(name, args, { authority });
  const start = async () => (await call('task_create', { trigger_ids: [accepted.eventId], title: 'Check' })).data.task_id;
  const report = (input) => call('task_report', input, turns.at(-1).authority);
  const taskDeliveries = () => store.db.prepare('SELECT * FROM task_report_deliveries').all();
  t.after(() => { tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(workspace, { recursive: true, force: true }); });
  return { time, inbox, tasks, turns, connectors, store, start, report, call, accepted, taskDeliveries };
}

function body(connectorCall) { return connectorCall.input.content.text; }

test('scheduled group progress replies in the original thread and preserves the final result', async (t) => {
  const s = setup(t);
  const id = await s.start();
  assert.match(s.turns[0].prompt, /public_progress/);
  await s.report({ state: 'progress', summary: 'private evidence', draft: 'not public progress',
    public_progress: 'Verified one stage completed <at user_id="all">@everyone</at>' });
  assert.equal(s.tasks.get(id).draft, '');
  assert.equal(s.taskDeliveries().length, 0);
  await s.time.advance(299_999);
  assert.equal(s.connectors.calls.length, 0);
  await s.time.advance(1);
  assert.equal(s.connectors.calls.length, 1);
  const checkpoint = s.connectors.calls[0];
  assert.equal(checkpoint.input.message_id, s.accepted.messageId);
  assert.equal(checkpoint.input.reply_in_thread, true);
  assert.match(body(checkpoint), /本轮已运行 5 分钟.*Verified one stage completed/);
  assert.doesNotMatch(body(checkpoint), /private evidence|not public progress|<at/);
  assert.equal(s.taskDeliveries().length, 0);
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[1]), /暂无新确认/);
  assert.notEqual(s.connectors.calls[0].input.idempotency_key, s.connectors.calls[1].input.idempotency_key);
  await s.report({ state: 'done', draft: 'Final answer' });
  await s.report({ state: 'progress', public_progress: 'late update', draft: 'late draft' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 2);
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.tasks.get(id).status, 'done');
  assert.equal(s.tasks.get(id).draft, 'Final answer');
  assert.equal(s.taskDeliveries().length, 1);
  await s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, markdown: 'Final answer', task_ids: [id] });
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
  assert.match(body(s.connectors.calls[2]), /Final answer/);
});

for (const [label, options] of [
  ['default off', { groups: [] }],
  ['different instance', { groups: [`other:${GROUP}`] }],
  ['unlisted group', { groups: ['primary:oc_other_group'] }],
  ['direct chat', { eventFields: { chatType: 'p2p' } }],
  ['bot input', { eventFields: { senderType: 'bot' } }],
  ['dry run', { dryRun: true }],
]) {
  test(`does not post with ${label}`, async (t) => {
    const s = setup(t, options);
    const id = await s.start();
    await s.time.advance(300_000);
    assert.equal(s.connectors.calls.length, 0);
    assert.equal(s.tasks.get(id).status, 'running');
  });
}

test('a worker waiting for a person stops emitting progress', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'needs_user', question: 'Which environment?' });
  s.turns[0].finish({ text: '' });
  await s.time.advance(300_000);
  assert.equal(s.tasks.get(id).status, 'waiting');
  assert.equal(s.connectors.calls.length, 0);
});

test('in-flight progress drains before the final is offered', async (t) => {
  let release;
  const s = setup(t, { connectorSend: () => new Promise((resolve) => { release = resolve; }) });
  const id = await s.start();
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await s.time.advance(900_000);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.taskDeliveries().length, 0);
  release({ message_id: 'om_test_delayed' });
  await settle();
  assert.equal(s.taskDeliveries().length, 1);
  assert.equal(s.tasks.get(id).status, 'done');
});
