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

function setup(t, { enabled = true, separateThread = false, connectorSend = null, eventFields = {}, dryRun = false,
  maxReplyChars = 1000, slots } = {}) {
  const time = clock();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'task-progress-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', TOKEN);
  const inbound = chatEvent({ eventId: 'evt-test-oncall', chatId: GROUP, chatType: 'group',
    messageId: 'om_test_oncall', threadId: 'omt_test_oncall', createTimeMs: time.now(), ...eventFields });
  const accepted = store.ingest(inbound).inbound;
  const config = { workspace, tempDir: workspace, channel: 'lark', scheduler: 'workers', maxReplyChars, dryRun };
  const connectors = fakeConnectors({ owners: { lark: { id: 'ou_owner' } },
    run: connectorSend ?? (() => ({ message_id: `om_test_outbox_${connectors.calls.length}` })) });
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
  const progress = enabled ? new TaskProgress({ eventFor: (seq) => store.inboundBySeq(seq), separateThread,
    deliver: (...args) => service.replyTaskProgress(...args), ...time }) : null;
  const tasks = new TaskManager({ config, db: store.db, executor, inbox, progress, slots, reservedSlots: 0,
    lineFor: (row) => row.content, now: time.now });
  service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
  const call = (name, args, authority = TOKEN) => service.call(name, args, { authority });
  const start = async (fields = {}) => (await call('task_create', { trigger_ids: [accepted.eventId], title: 'Check', ...fields })).data.task_id;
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
    public_progress: 'Verified one stage completed in payment_api <at user_id="all">@everyone</at>' });
  assert.equal(s.tasks.get(id).draft, 'not public progress');
  assert.equal(s.taskDeliveries().length, 0);
  await s.time.advance(299_999);
  assert.equal(s.connectors.calls.length, 0);
  await s.time.advance(1);
  assert.equal(s.connectors.calls.length, 1);
  const checkpoint = s.connectors.calls[0];
  assert.equal(checkpoint.input.message_id, s.accepted.messageId);
  assert.equal(checkpoint.input.reply_in_thread, true);
  assert.equal(checkpoint.input.content.plain_text, true);
  assert.match(body(checkpoint), /本轮已运行 5 分钟.*Verified one stage completed in payment_api/);
  assert.doesNotMatch(body(checkpoint), /private evidence|not public progress|<at/);
  assert.equal(s.taskDeliveries().length, 0);
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[1]), /暂无新确认/);
  assert.notEqual(s.connectors.calls[0].input.idempotency_key, s.connectors.calls[1].input.idempotency_key);
  await s.report({ state: 'done', draft: 'Final answer' });
  await s.report({ state: 'progress', public_progress: 'late update', draft: 'late draft' });
  assert.equal(s.tasks.get(id).draft, 'late draft');
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 2);
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.tasks.get(id).status, 'done');
  assert.equal(s.taskDeliveries().length, 1);
  assert.equal(s.store.db.prepare('SELECT draft FROM task_reports WHERE id = ?').get(s.taskDeliveries()[0].report_id).draft, 'Final answer');
  const detail = await s.call('task_list', { task_id: id });
  assert.match(detail.text, /draft never sent:\n\| Final answer/);
  assert.doesNotMatch(detail.text, /late draft/);
  await s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, markdown: 'Final answer', task_ids: [id] });
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
  assert.match(body(s.connectors.calls[2]), /Final answer/);
});

test('a direct chat gets a five-minute update on its original route even in separate-thread mode', async (t) => {
  const s = setup(t, { separateThread: true, eventFields: { chatType: 'p2p', chatId: 'oc_private', threadId: null } });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'One verified step', summary: 'Private working notes' });
  await s.time.advance(299_999);
  assert.equal(s.connectors.calls.length, 0);
  await s.time.advance(1);
  const [update] = s.connectors.calls;
  assert.equal(update.action, 'message.reply');
  assert.equal(update.input.message_id, s.accepted.messageId);
  assert.equal(update.input.reply_in_thread, false);
  assert.match(body(update), /本轮已运行 5 分钟.*One verified step/);
  assert.doesNotMatch(body(update), /Private working notes/);
});

test('separate-thread mode keeps group progress together and the final answer on the original thread', async (t) => {
  let messages = 0;
  const s = setup(t, { separateThread: true, connectorSend: () => {
    messages++;
    return { message_id: `om_sent_${messages}`, chat_id: GROUP, ...(messages === 2 ? { thread_id: 'omt_progress' } : {}) };
  } });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'Public checkpoint' });
  await s.time.advance(300_000);
  await s.time.advance(300_000);
  await s.report({ state: 'progress', public_progress: 'Next checkpoint' });
  await s.time.advance(300_000);
  const [root, follow, next] = s.connectors.calls;
  assert.deepEqual(s.connectors.calls.map(({ action }) => action), ['message.send', 'message.reply', 'message.reply']);
  assert.equal(root.input.chat_id, GROUP);
  assert.equal(root.input.message_id, undefined);
  assert.match(body(root), new RegExp(`任务 ${id} 进展：.*Public checkpoint`));
  for (const reply of [follow, next]) {
    assert.equal(reply.input.message_id, 'om_sent_1');
    assert.equal(reply.input.reply_in_thread, true);
    assert.equal(reply.input.content.plain_text, true);
  }
  assert.match(body(follow), /暂无新确认/);
  assert.match(body(next), /Next checkpoint/);
  const rows = s.store.db.prepare('SELECT conv_key FROM outbox ORDER BY id').all();
  assert.deepEqual(rows.map(({ conv_key }) => JSON.parse(conv_key).at(-1)), [null, null, 'omt_progress']);
  assert.ok(s.store.cognitionJournal().filter(({ kind }) => kind === 'outbound').every(({ metadata }) => metadata.interim));

  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 3);
  await s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, markdown: 'Final answer', task_ids: [id] });
  assert.equal(s.connectors.calls[3].input.message_id, s.accepted.messageId);
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
});

for (const [label, connectorSend, status] of [
  ['the send outcome is uncertain', () => { throw new Error('response lost'); }, 'UNCERTAIN'],
  ['the receipt lacks a root ID', () => ({ chat_id: GROUP }), 'SENT'],
  ['the receipt names a different chat', () => ({ message_id: 'om_wrong', chat_id: 'oc_unrelated' }), 'SENT'],
]) {
  test(`does not open another group topic when ${label}`, async (t) => {
    const s = setup(t, { separateThread: true, connectorSend });
    await s.start();
    await s.time.advance(300_000);
    await s.time.advance(600_000);
    assert.deepEqual(s.connectors.calls.map(({ action }) => action), ['message.send']);
    assert.equal(s.store.db.prepare('SELECT status FROM outbox').get().status, status);
  });
}

for (const [label, options] of [
  ['default off', { enabled: false, eventFields: { chatType: 'p2p' } }],
  ['no reply route', { separateThread: true, eventFields: { replyRoute: null } }],
  ['bot input', { separateThread: true, eventFields: { senderType: 'bot' } }],
  ['dry run', { separateThread: true, dryRun: true }],
]) {
  test(`does not post with ${label}`, async (t) => {
    const s = setup(t, options);
    const id = await s.start();
    await s.time.advance(300_000);
    assert.equal(s.connectors.calls.length, 0);
    assert.equal(s.tasks.get(id).status, 'running');
  });
}

test('posts public checkpoints to any original Lark group, including external groups', async (t) => {
  const s = setup(t, { eventFields: { chatId: 'oc_other', external: true } });
  assert.equal(s.accepted.external, true);
  await s.start();
  assert.match(s.turns[0].prompt, /safe to share publicly, even outside the organization/);
  await s.report({ state: 'progress', public_progress: 'The public reproduction is ready' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
  assert.match(body(s.connectors.calls[0]), /The public reproduction is ready/);
  assert.equal(s.connectors.calls[0].input.message_id, s.accepted.messageId);
});

for (const [kind, fields] of [['routing notes', { note: 'Router-only context' }], ['memory leads', { leads: 'Private lead' }],
  ['a parent', { follows: 'parent' }], ['multiple threads', { trigger_ids: 'threads' }]]) {
  test(`does not ask for a public checkpoint with ${kind}`, async (t) => {
    const s = setup(t);
    let args = fields;
    if (fields.follows) {
      const event = s.store.ingest(chatEvent({ eventId: 'evt-parent', messageId: 'om-parent', createTimeMs: s.time.now() })).inbound;
      args = { follows: await s.start({ trigger_ids: [event.eventId] }) };
    } else if (fields.trigger_ids) {
      const event = s.store.ingest(chatEvent({ eventId: 'evt-other-thread', messageId: 'om-other-thread', chatId: GROUP,
        chatType: 'group', threadId: 'omt-other', createTimeMs: s.time.now() })).inbound;
      args = { trigger_ids: [s.accepted.eventId, event.eventId] };
    }
    await s.start(args);
    assert.doesNotMatch(s.turns.at(-1).prompt, /you may send task_report.*public_progress/);
    await s.report({ state: 'progress', public_progress: 'not permitted here' });
    await s.time.advance(300_000);
    const updates = s.connectors.calls.filter(({ input }) => input.message_id === s.accepted.messageId);
    assert.equal(updates.length, 1);
    assert.match(body(updates[0]), /暂无新确认/);
    assert.doesNotMatch(body(updates[0]), /not permitted here/);
  });
}

test('falls back to elapsed time if the composed update exceeds the reply limit', async (t) => {
  const s = setup(t, { maxReplyChars: 100 });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'a*'.repeat(45) });
  await s.time.advance(300_000);
  const text = body(s.connectors.calls[0]);
  assert.match(text, /本轮已运行 5 分钟/);
  assert.ok(text.length <= 100);
  assert.doesNotMatch(text, /a\*/);
});

test('an owner follow-up invalidates a pending checkpoint until the worker reads the new input', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'Finding from the old scope' });
  const followUp = chatEvent({ eventId: 'evt-test-oncall-refinement', chatId: GROUP, chatType: 'group',
    messageId: 'om_test_refinement', threadId: s.accepted.threadId, createTimeMs: s.time.now() + 1,
    content: 'Use the new scope instead' });
  s.store.ingest(followUp);
  await s.call('task_route', { task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[0]), /暂无新确认/);
  assert.doesNotMatch(body(s.connectors.calls[0]), /old scope/);
  await s.report({ state: 'progress', public_progress: 'Another finding from the old scope' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[1]), /暂无新确认/);
  assert.doesNotMatch(body(s.connectors.calls[1]), /old scope/);
  await s.call('task_check', {}, s.turns[0].authority);
  await s.report({ state: 'progress', public_progress: 'Verified under the new scope' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[2]), /Verified under the new scope/);
});

test('a private follow-up keeps the separate group topic status-only', async (t) => {
  const s = setup(t, { separateThread: true });
  const id = await s.start();
  const privateNote = chatEvent({ eventId: 'evt-progress-private', senderId: 'ou_owner',
    chatId: 'oc_private', messageId: 'om_progress_private', createTimeMs: s.time.now(), content: 'Private context marker' });
  s.store.ingest(privateNote);
  await s.call('task_route', { task_id: id, trigger_ids: [privateNote.eventId], role: 'context' });
  const newInput = await s.call('task_check', {}, s.turns[0].authority);
  assert.match(newInput.text, /Private context marker/);
  await s.report({ state: 'progress', public_progress: 'Private context marker' });
  await s.time.advance(300_000);
  assert.doesNotMatch(body(s.connectors.calls[0]), /Private context marker/);
  assert.match(body(s.connectors.calls[0]), /暂无新确认/);
});

test('a public-only checkpoint keeps the old empty progress record and task updates', async (t) => {
  const s = setup(t);
  const id = await s.start();
  s.store.db.prepare('UPDATE tasks SET question = ?, draft = ? WHERE id = ?').run('old question', 'old draft', id);
  const before = s.tasks.get(id).updated_at_ms;
  await s.time.advance(1_000);
  await s.report({ state: 'progress', public_progress: 'Same-thread checkpoint' });
  const row = s.store.db.prepare('SELECT summary, draft, question FROM task_reports WHERE task_id = ?').get(id);
  assert.deepEqual({ ...row }, { summary: '', draft: '', question: '' });
  assert.equal(s.tasks.get(id).updated_at_ms, before + 1_000);
  assert.equal(s.tasks.get(id).question, '');
  assert.equal(s.tasks.get(id).draft, 'old draft');
  await s.time.advance(299_000);
  assert.match(body(s.connectors.calls[0]), /Same-thread checkpoint/);
  await s.report({ state: 'progress', summary: 'Useful internal record', draft: 'new draft', artifacts: ['test.txt'] });
  assert.equal(s.tasks.get(id).summary, 'Useful internal record');
  assert.equal(s.tasks.get(id).draft, 'new draft');
  assert.deepEqual(JSON.parse(s.tasks.get(id).artifacts_json), ['test.txt']);
});

test('the progress clock does not re-read the original message body every tick', async (t) => {
  const s = setup(t);
  await s.start();
  const reads = t.mock.method(s.store, 'inboundBySeq');
  await s.time.advance(300_000);
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 2);
  assert.equal(reads.mock.callCount(), 0);
});

test('a delivery with an unknown outcome does not replay the same checkpoint under a new key', async (t) => {
  let attempts = 0;
  const s = setup(t, { connectorSend: () => {
    if (++attempts === 1) throw new Error('connector response lost after dispatch');
    return { message_id: 'om_test_confirmed' };
  } });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'Checkpoint already attempted' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[0]), /Checkpoint already attempted/);
  assert.equal(s.store.db.prepare('SELECT status FROM outbox ORDER BY id DESC LIMIT 1').get().status, 'UNCERTAIN');
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[1]), /暂无新确认/);
  assert.doesNotMatch(body(s.connectors.calls[1]), /Checkpoint already attempted/);
  await s.report({ state: 'progress', public_progress: 'A genuinely new checkpoint' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[2]), /A genuinely new checkpoint/);
});

test('uses the thread opened later on the original group message', async (t) => {
  const s = setup(t, { eventFields: { threadId: null } });
  const id = await s.start();
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls[0].input.reply_in_thread, false);
  assert.deepEqual(s.tasks.threadTasks(GROUP, 'omt_opened_later', s.accepted.messageId), [id]);
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls[1].input.message_id, s.accepted.messageId);
  assert.equal(s.connectors.calls[1].input.reply_in_thread, true);
  const { conv_key } = s.store.db.prepare('SELECT conv_key FROM outbox ORDER BY id DESC LIMIT 1').get();
  assert.equal(JSON.parse(conv_key).at(-1), 'omt_opened_later');

  const followUp = chatEvent({ eventId: 'evt-thread-follow-up', chatId: GROUP, chatType: 'group',
    messageId: 'om_thread_follow_up', threadId: 'omt_opened_later', createTimeMs: s.time.now(), content: 'Continue in this thread' });
  s.store.ingest(followUp);
  await s.call('task_route', { task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.turns.length, 2);
  await s.report({ state: 'progress', public_progress: 'Verified in the opened thread' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls[2].input.reply_in_thread, true);
  assert.match(body(s.connectors.calls[2]), /Verified in the opened thread/);
});

test('a completed worker is not restarted while its final report waits for progress delivery', async (t) => {
  let release;
  const s = setup(t, { connectorSend: () => new Promise((resolve) => { release = resolve; }) });
  const id = await s.start();
  await s.time.advance(300_000);
  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await settle();
  s.tasks.shutdown();
  release({ message_id: 'om_test_delayed' });
  await settle();
  let starts = 0;
  const next = new TaskManager({ db: s.store.db, config: s.tasks.config, inbox: s.inbox,
    executor: { start: () => { starts++; throw new Error('unexpected worker restart'); } } });
  t.after(() => next.shutdown());
  next.restore();
  assert.equal(starts, 0);
  assert.equal(next.get(id).status, 'done');
  assert.ok(s.taskDeliveries()[0].inbox_id, 'the restarted daemon offered the durable final report');
});

test('a catch-up turn resumes once the previous progress reply drains', async (t) => {
  let release;
  const s = setup(t, { connectorSend: () => new Promise((resolve) => { release = resolve; }) });
  const id = await s.start();
  await s.time.advance(300_000);
  const followUp = chatEvent({ eventId: 'evt-progress-catch-up', chatId: GROUP, chatType: 'group',
    messageId: 'om_progress_catch_up', threadId: s.accepted.threadId, createTimeMs: s.time.now(), content: 'Use the new scope' });
  s.store.ingest(followUp);
  await s.call('task_route', { task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  await s.report({ state: 'done', draft: 'Old result' });
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.tasks.get(id).status, 'queued');
  assert.equal(s.turns.length, 1);
  release({ message_id: 'om_test_progress_drained' });
  await settle();
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /Use the new scope/);
  assert.equal(s.taskDeliveries().length, 0);
});

test('a worker waiting for a person stops emitting progress', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'needs_user', question: 'Which environment?' });
  await s.report({ state: 'progress', public_progress: 'Late checkpoint' });
  assert.equal(s.tasks.get(id).question, '');
  s.turns[0].finish({ text: '' });
  await s.time.advance(300_000);
  assert.equal(s.tasks.get(id).status, 'waiting');
  assert.equal(s.connectors.calls.length, 0);
  const detail = await s.call('task_list', { task_id: id });
  assert.match(detail.text, /question waiting: Which environment\?/);
});

test('a slow progress send delays only its own final report and does not occupy a worker slot', async (t) => {
  let release;
  const s = setup(t, { slots: 1, connectorSend: () => new Promise((resolve) => { release = resolve; }) });
  const id = await s.start();
  const nextEvent = s.store.ingest(chatEvent({ eventId: 'evt-next', messageId: 'om-next', createTimeMs: s.time.now() })).inbound;
  const nextId = await s.start({ trigger_ids: [nextEvent.eventId] });
  assert.equal(s.tasks.get(nextId).status, 'queued');
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await s.time.advance(900_000);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.tasks.get(id).status, 'done');
  assert.equal(s.taskDeliveries()[0].inbox_id, null);
  assert.equal(s.tasks.get(nextId).status, 'running');
  await s.report({ state: 'done', draft: 'Unrelated result' });
  s.turns[1].finish({ text: '' });
  await settle();
  const [final, other] = s.taskDeliveries();
  assert.equal(final.inbox_id, null);
  assert.ok(other.inbox_id);
  release({ message_id: 'om_test_delayed' });
  await settle();
  assert.ok(s.taskDeliveries()[0].inbox_id);
});

test('an uncertain progress send unblocks the final report without a retry', async (t) => {
  let fail;
  const s = setup(t, { connectorSend: () => new Promise((_resolve, reject) => { fail = reject; }) });
  await s.start();
  await s.time.advance(300_000);
  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.taskDeliveries()[0].inbox_id, null);
  fail(new Error('timed out during progress delivery'));
  await settle();
  assert.ok(s.taskDeliveries()[0].inbox_id);
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.store.db.prepare('SELECT status FROM outbox').get().status, 'UNCERTAIN');
});
