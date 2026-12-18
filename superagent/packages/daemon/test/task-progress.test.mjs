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
import { taskInputHookOutput } from '../src/task-input-hook.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const GROUP = 'oc_test_oncall';
const TOKEN = 'router-token';
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function clock() {
  let current = 1_790_000_000_000;
  let wallOffset = 0;
  const timers = new Set();
  return {
    now: () => current + wallOffset,
    setWallOffset: (offset) => { wallOffset = offset; },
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
  maxReplyChars = 1000, slots, autoApprove = true, admit = () => true } = {}) {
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
  const reviews = [];
  const progress = enabled && !dryRun ? new TaskProgress({ eventFor: (seq) => store.inboundBySeq(seq), separateThread,
    offerReview: (item) => {
      if (!admit()) return false;
      reviews.push(item);
      if (autoApprove) queueMicrotask(() => void approve(item.receiptId));
      return true;
    },
    deliver: (...args) => service.replyTaskProgress(...args), ...time }) : null;
  const tasks = new TaskManager({ config, db: store.db, executor, inbox, progress, slots, reservedSlots: 0,
    lineFor: (row) => row.content, now: time.now });
  service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
  const call = (name, args, authority = TOKEN) => service.call(name, args, { authority });
  const start = async (fields = {}) => (await call('task_create', { trigger_ids: [accepted.eventId], title: 'Check', ...fields })).data.task_id;
  const report = (input) => call('task_report', input, turns.at(-1).authority);
  const approve = (review_id = reviews.at(-1)?.receiptId) => call('publish_task_progress', { review_id });
  const taskDeliveries = () => store.db.prepare('SELECT * FROM task_report_deliveries').all();
  t.after(() => { tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(workspace, { recursive: true, force: true }); });
  return { time, inbox, tasks, turns, connectors, store, start, report, call, accepted, taskDeliveries, service, reviews, approve };
}

function body(connectorCall) { return connectorCall.input.content.text; }

test('dispatch context permits approved progress in the original thread and preserves the final result', async (t) => {
  const s = setup(t);
  const id = await s.start({ note: 'Router-only dispatch note', leads: 'Private memory lead' });
  assert.match(s.turns[0].prompt, /public_progress/);
  assert.match(s.turns[0].prompt, /Router-only dispatch note/);
  assert.match(s.turns[0].prompt, /Private memory lead/);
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
  assert.match(body(checkpoint), /^【任务中途进展】\nVerified one stage completed in payment_api/);
  assert.match(s.reviews[0].text, /Verified one stage/);
  assert.doesNotMatch(s.reviews[0].text, /Router-only dispatch note|Private memory lead|private evidence|not public progress/);
  assert.doesNotMatch(body(checkpoint), /Router-only dispatch note|Private memory lead|private evidence|not public progress|<at/);
  assert.equal(s.taskDeliveries().length, 0);
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.reviews.length, 1);
  await s.report({ state: 'done', draft: 'Final answer' });
  await s.report({ state: 'progress', public_progress: 'late update', draft: 'late draft' });
  assert.equal(s.tasks.get(id).draft, 'late draft');
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 1);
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
  assert.equal(body(s.connectors.calls[1]), 'Final answer');
});

for (const separateThread of [false, true]) {
  test(`owner-only group tasks do not get reminders or progress reviews (${separateThread ? 'separate thread' : 'origin'})`, async (t) => {
    const s = setup(t, { separateThread, eventFields: { external: true } });
    const created = await s.call('task_create', { trigger_ids: [s.accepted.eventId], title: 'Review privately',
      report_to_owner: true, note: 'Check only the public fixture' });
    const id = created.data.task_id;
    const task = s.tasks.get(id);
    assert.equal(task.report_to_owner, 1);
    assert.match(created.text, /Keep its origin chat silent/);
    assert.doesNotMatch(created.text, /Acknowledge/);
    assert.doesNotMatch(s.turns[0].prompt, /public_progress/);
    assert.equal(s.tasks.allowsPublicCheckpoint(task, s.accepted), false);

    await s.time.advance(300_000);
    assert.equal((await s.call('task_check', {}, s.turns[0].authority)).data.progress_check, undefined);
    await s.report({ state: 'progress', public_progress: 'Verified a public fixture' });
    await s.time.advance(300_000);
    assert.equal(s.reviews.length, 0);
    assert.equal(s.connectors.calls.length, 0);

    await s.report({ state: 'done', draft: 'Final answer' });
    s.turns[0].finish({ text: '' });
    await settle();
    const report = s.store.db.prepare(`SELECT p.item_json FROM task_report_deliveries d
      JOIN inbox_pending p ON p.id = d.inbox_id`).get();
    assert.match(JSON.parse(report.item_json).text, /^report_to: owner$/m);
    assert.match(JSON.parse(report.item_json).text, /Final answer/);
  });
}

test('a legacy owner-only note cannot be made public by the default route', async (t) => {
  const s = setup(t);
  const id = await s.start({ note: 'for the owner: report to them privately', report_to_owner: false });
  assert.equal(s.tasks.allowsPublicCheckpoint(s.tasks.get(id), s.accepted), false);
  await s.report({ state: 'progress', public_progress: 'Verified a public fixture' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
});

test('an older group task with an unclassified routing note stays silent', async (t) => {
  const s = setup(t, { slots: 0 });
  const id = await s.start({ note: 'Output goes only to the owner, via DM' });
  assert.equal(s.turns.length, 0);
  s.store.db.prepare('UPDATE tasks SET report_to_owner = NULL WHERE id = ?').run(id);
  s.tasks.slots = 1;
  s.tasks.pump();
  assert.doesNotMatch(s.turns[0].prompt, /public_progress/);
  await s.report({ state: 'progress', public_progress: 'Verified a public fixture' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
});

test('the router can skip minor progress and approve a newer checkpoint exactly once', async (t) => {
  const s = setup(t, { autoApprove: false, separateThread: true });
  await s.start({ leads: 'Private context for the investigation' });
  await s.report({ state: 'progress', public_progress: 'Checked another log; no result yet' });
  await s.time.advance(300_000);
  const minor = s.reviews[0];
  assert.match(minor.text, /Elapsed time, routine activity/);
  s.tasks.routerTurnEnded({ receiptIds: [minor.receiptId] }); // Router stayed silent.
  assert.equal((await s.approve(minor.receiptId)).data.sent, false);
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.connectors.calls.length, 0);

  await s.report({ state: 'progress', public_progress: 'Verified the missing index caused the regression' });
  assert.equal(s.reviews.length, 2, 'a new candidate fills the current tick instead of waiting for the next');
  const finding = s.reviews[1];
  assert.ok(s.service.tools({ authority: TOKEN }).some(({ name }) => name === 'publish_task_progress'));
  assert.ok(!s.service.tools({ authority: s.turns[0].authority }).some(({ name }) => name === 'publish_task_progress'));
  await assert.rejects(s.call('publish_task_progress', { review_id: finding.receiptId }, s.turns[0].authority), { code: 'unknown_tool' });
  await assert.rejects(s.call('publish_task_progress', { review_id: finding.receiptId, chat_id: 'oc_other' }), { code: 'invalid_input' });
  assert.equal((await s.approve()).data.sent, true);
  assert.equal((await s.approve()).data.sent, false);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.connectors.calls[0].action, 'message.send');
  assert.match(body(s.connectors.calls[0]), /Verified the missing index/);
  assert.equal(s.store.db.prepare('SELECT COUNT(*) AS n FROM inbox_pending').get().n, 0);
});

test('a five-minute check reaches the worker once per tick without becoming a user input or announcement', async (t) => {
  const s = setup(t);
  await s.start({ note: 'Private dispatch marker', leads: 'Private memory marker' });
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  assert.equal((await check()).data.progress_check, undefined);
  await s.time.advance(300_000);
  const reminder = await check();
  assert.deepEqual(reminder.data, { count: 0, progress_check: { tick: 1, elapsed_ms: 300_000, interval_ms: 300_000 } });
  assert.match(reminder.text, /^\[task progress check\]/);
  assert.match(reminder.text, /promptly call task_report\(state="progress", public_progress=/);
  assert.match(reminder.text, /not a new user request/);
  assert.match(reminder.text, /no materially new checkpoint/);
  assert.doesNotMatch(reminder.text, /Private dispatch marker|Private memory marker/);
  assert.equal((await check()).data.progress_check, undefined);
  await s.time.advance(300_000);
  assert.equal((await check()).data.progress_check.tick, 2);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
  assert.equal(s.taskDeliveries().length, 0);
});

for (const chatType of ['group', 'p2p']) {
  test(`a ${chatType} worker's hook reminder can produce a reviewed checkpoint in the same tick`, async (t) => {
    const s = setup(t, { autoApprove: false, eventFields: { chatType, ...(chatType === 'p2p' ? { threadId: null } : {}) } });
    const id = await s.start();
    await s.time.advance(300_000);
    const check = () => s.call('task_check', {}, s.turns[0].authority);
    const hook = await taskInputHookOutput({ hook_event_name: 'PostToolUse' }, check);
    assert.match(hook.hookSpecificOutput.additionalContext, /^\[task progress check\]/);
    assert.equal(await taskInputHookOutput({ hook_event_name: 'PostToolUse' }, check), null);
    await s.time.advance(5_000);
    await s.report({ state: 'progress', public_progress: 'Verified the failing step; retrying it is now safe' });
    assert.equal(s.tasks.get(id).status, 'running');
    assert.equal(s.reviews.length, 1, 'no second five-minute wait');
    assert.equal(s.connectors.calls.length, 0, 'a candidate is not a delivery');
    assert.equal((await s.approve()).data.sent, true);
    assert.equal((await s.approve()).data.sent, false);
    assert.equal(s.connectors.calls.length, 1);
    assert.equal(s.connectors.calls[0].input.message_id, s.accepted.messageId);
    assert.equal(s.connectors.calls[0].input.reply_in_thread, chatType === 'group');
    assert.equal(body(s.connectors.calls[0]), '【任务中途进展】\nVerified the failing step; retrying it is now safe');
    await s.report({ state: 'progress', public_progress: 'A second verified result from the same tick' });
    assert.equal(s.reviews.length, 1, 'at most one admitted review per tick');
    await s.time.advance(295_000);
    assert.equal(s.reviews.length, 2);
    assert.equal((await s.approve()).data.sent, true);
    assert.equal(s.connectors.calls.length, 2);
  });
}

test('a checked tick stays silent without a new checkpoint and offers a later candidate once', async (t) => {
  const s = setup(t, { autoApprove: false });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'The first verified result' });
  await s.time.advance(300_000);
  s.tasks.routerTurnEnded({ receiptIds: [s.reviews[0].receiptId] });
  await s.time.advance(300_000);
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  assert.equal((await check()).data.progress_check.tick, 2);
  await s.report({ state: 'progress', summary: 'Internal work continues' });
  await s.report({ state: 'progress', public_progress: 'The first verified result' });
  assert.equal(s.reviews.length, 1, 'neither internal progress nor a repeated candidate is offered');
  await s.report({ state: 'progress', public_progress: 'The second verified result' });
  assert.equal(s.reviews.length, 2);
  s.tasks.routerTurnEnded({ receiptIds: [s.reviews[1].receiptId] });
  await s.report({ state: 'progress', public_progress: 'The third verified result' });
  assert.equal(s.reviews.length, 2, 'router silence does not reopen the tick');
  assert.equal((await check()).data.progress_check, undefined);
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 3);
  assert.equal(s.connectors.calls.length, 0);
});

test('a candidate after a reminder waits for the next tick if the router is busy', async (t) => {
  let busy = true;
  const s = setup(t, { admit: () => !busy });
  await s.start();
  await s.time.advance(300_000);
  await s.call('task_check', {}, s.turns[0].authority);
  await s.report({ state: 'progress', public_progress: 'Verified a useful result' });
  assert.equal(s.reviews.length, 0);
  busy = false;
  await s.report({ state: 'progress', public_progress: 'Verified a newer useful result' });
  assert.equal(s.reviews.length, 0, 'busy refusal does not steer or queue the router');
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(body(s.connectors.calls[0]), '【任务中途进展】\nVerified a newer useful result');
});

test('new user inputs take priority over the check, and only those inputs can block Stop', async (t) => {
  const s = setup(t);
  const id = await s.start();
  const followUp = s.store.ingest(chatEvent({ eventId: 'evt-check-followup', messageId: 'om-check-followup', chatId: GROUP,
    chatType: 'group', threadId: s.accepted.threadId, createTimeMs: s.time.now(), content: 'Use the new scope' })).inbound;
  await s.call('task_route', { task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  await s.time.advance(300_000);
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  const stop = await taskInputHookOutput({ hook_event_name: 'Stop' }, check);
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /Use the new scope/);
  assert.doesNotMatch(stop.reason, /\[task progress check\]/);
  const reminder = await taskInputHookOutput({ hook_event_name: 'PostToolUse' }, check);
  assert.match(reminder.hookSpecificOutput.additionalContext, /^\[task progress check\]/);
  await s.time.advance(300_000);
  assert.equal(await taskInputHookOutput({ hook_event_name: 'Stop' }, check), null);
  assert.equal(s.connectors.calls.length, 0);
});

test('a pending check is discarded when a private context line changes the scope', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.time.advance(300_000);
  const privateInput = s.store.ingest(chatEvent({ eventId: 'evt-check-private', messageId: 'om-check-private', chatId: 'oc_private', senderId: 'ou_owner',
    createTimeMs: s.time.now(), content: 'Private context marker' })).inbound;
  await s.call('task_route', { task_id: id, trigger_ids: [privateInput.eventId], role: 'context' });
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  const input = await check();
  assert.equal(input.data.count, 1);
  assert.equal(input.data.progress_check, undefined);
  assert.match(input.text, /Private context marker/);
  assert.equal((await check()).data.progress_check, undefined);
  await s.time.advance(300_000);
  assert.equal((await check()).data.progress_check, undefined);
  await s.report({ state: 'progress', public_progress: 'Unsafe in this scope' });
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
});

test('a newer owner input invalidates a queued check until the next tick', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.time.advance(300_000);
  const followUp = s.store.ingest(chatEvent({ eventId: 'evt-new-check-scope', messageId: 'om-new-check-scope', chatId: GROUP,
    chatType: 'group', threadId: s.accepted.threadId, createTimeMs: s.time.now(), content: 'Check only the revised case' })).inbound;
  await s.call('task_route', { task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  assert.match((await check()).text, /Check only the revised case/);
  assert.equal((await check()).data.progress_check, undefined);
  await s.report({ state: 'progress', public_progress: 'Verified the revised case' });
  assert.equal(s.reviews.length, 0, 'the old check cannot publish a result for the revised request');
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  assert.equal(body(s.connectors.calls[0]), '【任务中途进展】\nVerified the revised case');
});

test('an expired missed tick is not replayed as a reminder or immediately reviewed candidate', async (t) => {
  const s = setup(t);
  await s.start();
  await s.time.advance(900_000); // The callback from the first tick runs too late.
  const check = () => s.call('task_check', {}, s.turns[0].authority);
  assert.equal((await check()).data.progress_check, undefined);
  await s.report({ state: 'progress', public_progress: 'Verified after the suspended clock resumed' });
  assert.equal(s.reviews.length, 0);
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.connectors.calls.length, 1);
});

for (const ending of ['done', 'needs_user', 'stopped', 'shutdown']) {
  test(`a pending check is cleared on ${ending} without delaying the final result`, async (t) => {
    const s = setup(t);
    const id = await s.start();
    await s.time.advance(300_000);
    if (ending === 'stopped') await s.call('task_stop', { task_id: id });
    else if (ending === 'shutdown') s.tasks.shutdown();
    else await s.report({ state: ending, draft: 'Ready final result', question: 'Which environment?' });
    assert.equal(s.tasks.progress.claimReminder(id), null);
    s.turns[0].finish({ text: '' });
    await settle();
    if (ending === 'done' || ending === 'needs_user') assert.ok(s.taskDeliveries()[0].inbox_id);
    await s.time.advance(300_000);
    assert.equal(s.tasks.progress.claimReminder(id), null);
    assert.equal(s.connectors.calls.length, 0);
  });
}

test('an early progress timer waits until the scheduled tick before offering a review', async (t) => {
  const s = setup(t, { autoApprove: false });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'A verified checkpoint' });
  s.time.setWallOffset(-1);
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  await s.time.advance(1);
  assert.equal(s.reviews.length, 1);
  await s.time.advance(2_000);
  assert.equal((await s.approve()).data.sent, true);
  assert.equal(s.connectors.calls.length, 1);
});

test('a wall clock rollback during a review offer does not schedule the same tick again', async (t) => {
  const s = setup(t, { autoApprove: false, admit: () => { s.time.setWallOffset(-1); return true; } });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'A verified checkpoint' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  await s.time.advance(1);
  await s.time.advance(2_000);
  assert.equal((await s.approve()).data.sent, true);
  assert.equal(s.connectors.calls.length, 1);
});

test('an early next tick does not revoke an unexpired review', async (t) => {
  const s = setup(t, { autoApprove: false });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'A verified checkpoint' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  s.time.setWallOffset(-1);
  await s.time.advance(300_000);
  assert.equal((await s.approve()).data.sent, true);
  assert.equal(s.connectors.calls.length, 1);
});

test('a duplicate admitted tick cannot revoke its own unexpired review', async (t) => {
  const s = setup(t, { autoApprove: false });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'A verified checkpoint' });
  await s.time.advance(300_000);
  const progress = s.tasks.progress;
  progress.offer(progress.turns.get(id), 1);
  assert.equal(s.reviews.length, 1);
  assert.equal((await s.approve()).data.sent, true);
});

test('a busy router can consider the latest checkpoint at the next tick', async (t) => {
  let busy = true;
  const s = setup(t, { admit: () => !busy });
  await s.start();
  await s.report({ state: 'progress', public_progress: 'Verified a checkpoint' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
  busy = false;
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.connectors.calls.length, 1);
});

for (const invalidation of ['cross-scope input', 'a newer checkpoint', 'expiry', 'turn failure', 'a final report', 'task stop']) {
  test(`cannot approve an outstanding review after ${invalidation}`, async (t) => {
    const s = setup(t, { autoApprove: false });
    const id = await s.start();
    await s.report({ state: 'progress', public_progress: 'An otherwise eligible checkpoint' });
    await s.time.advance(300_000);
    assert.equal(s.reviews.length, 1);
    if (invalidation === 'cross-scope input') {
      const other = s.store.ingest(chatEvent({ eventId: 'evt-private-context', senderId: 'ou_owner', chatId: 'oc_private',
        messageId: 'om_private_context', createTimeMs: s.time.now() })).inbound;
      await s.call('task_route', { task_id: id, trigger_ids: [other.eventId], role: 'context' });
    } else if (invalidation === 'a newer checkpoint') {
      await s.report({ state: 'progress', public_progress: 'A newer eligible checkpoint' });
    } else if (invalidation === 'expiry') {
      await s.time.advance(300_000);
    } else if (invalidation === 'turn failure') {
      s.tasks.routerTurnEnded({ receiptIds: [s.reviews[0].receiptId], ok: false });
    } else if (invalidation === 'a final report') {
      await s.report({ state: 'done', draft: 'Final answer' });
      s.turns[0].finish({ text: '' });
      await settle();
      assert.ok(s.taskDeliveries()[0].inbox_id, 'a pending review does not delay the final report');
    } else {
      await s.call('task_stop', { task_id: id });
    }
    assert.equal((await s.approve(s.reviews[0].receiptId)).data.sent, false);
    assert.equal(s.connectors.calls.length, 0);
  });
}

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
  assert.equal(body(update), '【任务中途进展】\nOne verified step');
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
  const [root, next] = s.connectors.calls;
  assert.deepEqual(s.connectors.calls.map(({ action }) => action), ['message.send', 'message.reply']);
  assert.equal(root.input.chat_id, GROUP);
  assert.equal(root.input.message_id, undefined);
  assert.equal(body(root), `【任务中途进展】\n任务 ${id} 进展：Public checkpoint`);
  assert.equal(next.input.message_id, 'om_sent_1');
  assert.equal(next.input.reply_in_thread, true);
  assert.equal(next.input.content.plain_text, true);
  assert.equal(body(next), '【任务中途进展】\nNext checkpoint');
  const rows = s.store.db.prepare('SELECT conv_key FROM outbox ORDER BY id').all();
  assert.deepEqual(rows.map(({ conv_key }) => JSON.parse(conv_key).at(-1)), [null, null]);
  assert.ok(s.store.cognitionJournal().filter(({ kind }) => kind === 'outbound').every(({ metadata }) => metadata.interim));

  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 2);
  await s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, markdown: 'Final answer', task_ids: [id] });
  assert.equal(s.connectors.calls[2].input.message_id, s.accepted.messageId);
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
  assert.equal(body(s.connectors.calls[2]), 'Final answer');
});

for (const [label, connectorSend, status] of [
  ['the send outcome is uncertain', () => { throw new Error('response lost'); }, 'UNCERTAIN'],
  ['the receipt lacks a root ID', () => ({ chat_id: GROUP }), 'SENT'],
  ['the receipt names a different chat', () => ({ message_id: 'om_wrong', chat_id: 'oc_unrelated' }), 'SENT'],
]) {
  test(`does not open another group topic when ${label}`, async (t) => {
    const s = setup(t, { separateThread: true, connectorSend });
    await s.start();
    await s.report({ state: 'progress', public_progress: 'A checkpoint to open the topic' });
    await s.time.advance(300_000);
    await s.report({ state: 'progress', public_progress: 'Another checkpoint after an uncertain root' });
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
    await s.report({ state: 'progress', public_progress: 'A verified checkpoint' });
    await s.time.advance(300_000);
    assert.equal((await s.call('task_check', {}, s.turns[0].authority)).data.progress_check, undefined);
    assert.equal(s.reviews.length, 0);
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

for (const [scope, parentChat] of [
  ['the same thread', { chatId: GROUP, chatType: 'group', threadId: 'omt_test_oncall' }],
  ['a direct chat', { chatId: 'oc_parent_private', chatType: 'p2p' }],
]) {
  test(`a task that follows work from ${scope} can publish an approved checkpoint for its own request`, async (t) => {
    const s = setup(t, { autoApprove: false });
    const priorRequest = s.store.ingest(chatEvent({ eventId: 'evt-parent', messageId: 'om-parent',
      createTimeMs: s.time.now(), ...parentChat })).inbound;
    const parent = await s.start({ trigger_ids: [priorRequest.eventId] });
    await s.report({ state: 'progress', summary: 'Parent-only working notes' });
    const id = await s.start({ follows: parent });
    assert.equal(s.tasks.get(id).parent_id, parent);
    assert.match(s.turns.at(-1).prompt, /Parent-only working notes/);
    assert.match(s.turns.at(-1).prompt, /promptly call task_report.*public_progress/);
    await s.report({ state: 'progress', public_progress: 'Verified a new result about the current request' });
    await s.time.advance(300_000);
    assert.equal(s.reviews.length, 1);
    assert.doesNotMatch(s.reviews[0].text, /Parent-only working notes/);
    assert.equal(s.connectors.calls.length, 0);
    assert.equal((await s.approve()).data.sent, true);
    assert.equal(s.connectors.calls.length, 1);
    assert.equal(s.connectors.calls[0].input.message_id, s.accepted.messageId);
    assert.equal(body(s.connectors.calls[0]), '【任务中途进展】\nVerified a new result about the current request');
  });
}

test('does not ask for a public checkpoint with inputs from multiple threads', async (t) => {
  const s = setup(t);
  const event = s.store.ingest(chatEvent({ eventId: 'evt-other-thread', messageId: 'om-other-thread', chatId: GROUP,
    chatType: 'group', threadId: 'omt-other', createTimeMs: s.time.now() })).inbound;
  await s.start({ trigger_ids: [s.accepted.eventId, event.eventId] });
  assert.doesNotMatch(s.turns.at(-1).prompt, /promptly call task_report.*public_progress/);
  await s.report({ state: 'progress', public_progress: 'not permitted here' });
  await s.time.advance(300_000);
  assert.equal((await s.call('task_check', {}, s.turns[0].authority)).data.progress_check, undefined);
  assert.equal(s.connectors.calls.length, 0);
  assert.equal(s.reviews.length, 0);
});

test('includes the progress heading in size checks without losing the chance to open a topic later', async (t) => {
  const s = setup(t, { maxReplyChars: 100, separateThread: true });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'a'.repeat(100 - `任务 ${id} 进展：`.length) });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls.length, 0);
  await s.report({ state: 'progress', public_progress: 'A shorter verified checkpoint' });
  await s.time.advance(300_000);
  assert.match(s.reviews[1].text, /Recent announcements \(including uncertain deliveries\): \[\]/);
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.connectors.calls[0].action, 'message.send');
  assert.match(body(s.connectors.calls[0]), /A shorter verified checkpoint/);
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
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
  await s.report({ state: 'progress', public_progress: 'Another finding from the old scope' });
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
  await s.call('task_check', {}, s.turns[0].authority);
  await s.report({ state: 'progress', public_progress: 'Verified under the new scope' });
  await s.time.advance(300_000);
  assert.match(body(s.connectors.calls[0]), /Verified under the new scope/);
});

test('a private follow-up prevents the separate group topic from opening', async (t) => {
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
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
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
  await s.time.advance(300_000);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.connectors.calls.length, 0);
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
  assert.equal(s.connectors.calls.length, 1);
  assert.equal(s.reviews.length, 1);
  await s.report({ state: 'progress', public_progress: 'A genuinely new checkpoint' });
  await s.time.advance(300_000);
  assert.match(s.reviews[1].text, /Recent announcements \(including uncertain deliveries\): \["Checkpoint already attempted"\]/);
  assert.match(body(s.connectors.calls[1]), /A genuinely new checkpoint/);
});

test('uses the thread opened later on the original group message', async (t) => {
  const s = setup(t, { eventFields: { threadId: null } });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'Initial checkpoint' });
  await s.time.advance(300_000);
  assert.equal(s.connectors.calls[0].input.reply_in_thread, false);
  assert.deepEqual(s.tasks.threadTasks(GROUP, 'omt_opened_later', s.accepted.messageId), [id]);
  await s.report({ state: 'progress', public_progress: 'Second checkpoint' });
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
  await s.report({ state: 'progress', public_progress: 'Verified checkpoint' });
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
  await s.report({ state: 'progress', public_progress: 'Verified checkpoint' });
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
  await s.report({ state: 'progress', public_progress: 'Verified checkpoint' });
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
  await s.report({ state: 'progress', public_progress: 'Verified checkpoint' });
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
