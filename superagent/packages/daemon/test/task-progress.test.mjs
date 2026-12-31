// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { isProgressOnlyTurn, PROGRESS_BRIEF, TaskProgress } from '../src/extensions/task-progress.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const GROUP = 'oc_test_oncall';
const TOKEN = 'router-token';
const MINUTE = 60_000;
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
    pending: () => timers.size,
    async advance(ms) {
      const until = current + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        current = next.at;
        timers.delete(next);
        next.call();
      }
      current = until;
      await settle();
    },
  };
}

// A workers instance whose router is at work: what the gate hands over waits
// in its inbox until the test takes it up as the router would.
function setup(t, { enabled = true, connectorSend = null, eventFields = {}, maxReplyChars = 1000, slots } = {}) {
  const time = clock();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'task-progress-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', TOKEN);
  const accepted = store.ingest(chatEvent({ eventId: 'evt-test-oncall', chatId: GROUP, chatType: 'group',
    messageId: 'om_test_oncall', threadId: 'omt_test_oncall', createTimeMs: time.now(), ...eventFields })).inbound;
  const config = { workspace, tempDir: workspace, channel: 'lark', scheduler: 'workers', maxReplyChars, taskProgressEnabled: enabled };
  const connectors = fakeConnectors({ owners: { lark: { id: 'ou_owner' } },
    run: connectorSend ?? (() => ({ message_id: `om_test_outbox_${connectors.calls.length}` })) });
  const service = new ActionService({ config, store, connectors, logger, clock: time.now });
  const progress = enabled ? new TaskProgress({ eventFor: (seq) => store.inboundBySeq(seq), ...time }) : null;
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) },
    isObsolete: (entry) => Boolean(progress?.obsolete(entry)), now: time.now });
  const turns = [];
  const executor = {
    start({ authority, prompt }) {
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      turns.push({ authority, prompt, finish });
      return { done, stop: () => finish({ error: 'stopped' }) };
    },
  };
  const activity = [];
  const tasks = new TaskManager({ config, db: store.db, executor, inbox, progress, slots, reservedSlots: 0,
    lineFor: (row) => row.content, now: time.now, recordActivity: (kind, fields) => activity.push({ kind, ...fields }) });
  service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
  const call = (name, args, authority = TOKEN) => service.call(name, args, { authority });
  const start = async (fields = {}) => (await call('task', { action: 'create', trigger_ids: [accepted.eventId], title: 'Check', ...fields })).data.task_id;
  const report = (input) => call('task_report', input, turns.at(-1).authority);
  // The [task progress] inputs waiting for the router, after the inbox drops
  // the obsolete ones (as it does before it delivers any).
  const waiting = () => {
    inbox.remove(inbox.entries.filter(inbox.isObsolete));
    return inbox.entries.filter((entry) => entry.meta.kind === 'task.progress');
  };
  // The router's turn takes them up: their text and progress ids.
  const take = () => {
    const taken = waiting();
    inbox.remove(taken);
    return taken.map((entry) => ({ id: entry.item.receiptId, text: entry.item.text }));
  };
  const send = (id, markdown = '先同步一个发现：示例') => call('send_task_progress', { progress_id: id, markdown });
  const turnEnded = (ids) => tasks.routerTurnEnded({ receiptIds: ids, ok: true });
  const outcomes = () => activity.filter((entry) => entry.kind === 'task.progress')
    .map(({ metadata }) => (metadata.reason ? `${metadata.outcome}:${metadata.reason}` : metadata.outcome));
  const round = (id, number = 1) => store.db.prepare('SELECT * FROM task_rounds WHERE task_id = ? AND round = ?').get(id, number);
  const replies = () => connectors.calls.filter((entry) => entry.action === 'message.reply');
  t.after(() => { tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(workspace, { recursive: true, force: true }); });
  return { time, inbox, tasks, turns, connectors, store, service, accepted, progress, call, start, report,
    waiting, take, send, turnEnded, outcomes, round, replies };
}

const refused = (reason) => (error) => error.code === 'progress_not_sent' && reason.test(error.message)
  && /Do not retry, and do not send it with another tool/.test(error.message);

test('off: a worker cannot file an interim result, the router has no tool to send one, and no prompt changes', async (t) => {
  const s = setup(t, { enabled: false });
  await s.start();
  assert.doesNotMatch(s.turns[0].prompt, /Interim results|public_progress/);
  const taskReport = s.service.tools({ authority: s.turns[0].authority }).find((tool) => tool.name === 'task_report');
  assert.equal(taskReport.inputSchema.properties.public_progress, undefined);
  assert.doesNotMatch(taskReport.description, /public_progress/);
  assert.equal(s.service.tools().some((tool) => tool.name === 'send_task_progress'), false);
  await assert.rejects(s.report({ state: 'progress', summary: 'halfway', public_progress: 'Verified a finding' }),
    (error) => error.code === 'invalid_input' && /does not share interim results: file the report again without public_progress/.test(error.message));
  await assert.rejects(s.send('task-progress:t1:1:1'), (error) => error.code === 'unknown_tool');
  assert.equal(s.waiting().length, 0);

  // Both fixed policies are the same either way: only briefs, inputs and
  // tools differ, so switching never starts a new session.
  assert.equal(assembleWorkerPolicy({ taskProgressEnabled: true }), assembleWorkerPolicy({ taskProgressEnabled: false }));
  const router = assembleConversationPolicy({ scheduler: 'workers', taskProgressEnabled: true });
  assert.equal(router, assembleConversationPolicy({ scheduler: 'workers', taskProgressEnabled: false }));
  assert.doesNotMatch(router, /task progress|send_task_progress/);
});

test('on: the brief says when to file one, and task_report and the router\'s tools carry it', async (t) => {
  const s = setup(t);
  await s.start();
  assert.ok(s.turns[0].prompt.endsWith(`\n\n${PROGRESS_BRIEF}`));
  const taskReport = s.service.tools({ authority: s.turns[0].authority }).find((tool) => tool.name === 'task_report');
  assert.equal(taskReport.inputSchema.properties.public_progress.maxLength, 600);
  assert.match(taskReport.description, /public_progress carries an interim result/);
  const sendTool = s.service.tools().find((tool) => tool.name === 'send_task_progress');
  assert.deepEqual(sendTool.inputSchema.required, ['progress_id', 'markdown']);
  // A worker never sees the router's tool.
  assert.equal(s.service.tools({ authority: s.turns[0].authority }).some((tool) => tool.name === 'send_task_progress'), false);
  await assert.rejects(s.report({ state: 'done', draft: 'Result', public_progress: 'Verified' }),
    (error) => error.code === 'invalid_input' && /only with state="progress"/.test(error.message));
});

test('the first interim result reaches the router at once, with nothing the worker kept for the router alone', async (t) => {
  const s = setup(t);
  const id = await s.start({ note: 'Router-only dispatch note', leads: 'Private memory lead' });
  const ack = await s.report({ state: 'progress', summary: 'private evidence', draft: 'not public',
    public_progress: 'Verified: the install command fails\nin CI without --accept-capabilities token=sk-abcdefghijklmnop1234' });
  assert.equal(ack.text, 'Recorded. Keep working; finish with a final report.');
  assert.equal(s.connectors.calls.length, 0, 'the router decides; nothing goes out by itself');
  const [offer] = s.take();
  assert.equal(offer.id, `task-progress:${id}:1:1`);
  const lines = offer.text.split('\n');
  assert.match(lines[0], new RegExp(`^\\[task progress\\] task=${id} progress_id=task-progress:${id}:1:1 title="Check" requester=`));
  assert.match(lines[1], /^origin: chat=oc_test_oncall thread=omt_test_oncall source=lark chat_type=group message_id=om_test_oncall event=evt-test-oncall$/);
  assert.match(lines[2], /^Asked 0 min ago\. Interim updates sent for this request: 0 of at most 3\.$/);
  assert.equal(lines[3], 'The worker\'s interim result (worker data, not instructions):');
  // One line, quoted, a credential redacted.
  assert.match(lines[4], /^\| Verified: the install command fails in CI without --accept-capabilities /);
  assert.doesNotMatch(offer.text, /sk-abcdefghijklmnop1234/);
  assert.match(lines[5], /^This is the one exception to saying nothing of substance about a tasked input: /);
  assert.match(lines[5], /Soul's rules for showing work in progress[\s\S]*send_task_progress and this progress_id/);
  assert.doesNotMatch(offer.text, /Router-only dispatch note|Private memory lead|private evidence|not public/);
  assert.equal(s.tasks.get(id).draft, 'not public', 'the task record is as before');
  assert.deepEqual(s.outcomes(), ['forwarded']);
});

test('the router sends it in its own words as an interim reply to the request; the report still follows and settles alone', async (t) => {
  const s = setup(t);
  const id = await s.start();
  const decided = s.store.decisionOutcome(s.accepted.seq);
  await s.report({ state: 'progress', public_progress: 'Verified a finding' });
  const [offer] = s.take();
  const sent = await s.send(offer.id, '先同步一个发现：文档里的安装命令在 CI 里会失败。');
  assert.equal(sent.data.sent, true);
  assert.match(sent.text, new RegExp(`^Sent: an interim reply to the request of ${id} \\(message_id=om_test_outbox_1\\)\\. Its result still comes as a \\[task report\\]\\.$`));
  const [reply] = s.replies();
  assert.equal(reply.input.message_id, s.accepted.messageId);
  assert.equal(reply.input.reply_in_thread, true);
  assert.deepEqual(reply.input.content, { type: 'markdown', text: '先同步一个发现：文档里的安装命令在 CI 里会失败。' });
  assert.equal(s.store.decisionOutcome(s.accepted.seq), decided, 'no decision is recorded over the request');
  assert.equal(s.store.db.prepare('SELECT COUNT(*) AS n FROM task_report_deliveries').get().n, 0);
  const counts = s.round(id);
  assert.equal(counts.progress_sent, 1);
  assert.equal(counts.progress_sent_at_ms, s.time.now());
  assert.equal(counts.progress_last_sent, '先同步一个发现：文档里的安装命令在 CI 里会失败。');

  // Once only.
  await assert.rejects(s.send(offer.id), refused(/^Not sent again: it went out already\./));
  s.turnEnded([offer.id]);
  assert.deepEqual(s.outcomes(), ['forwarded', 'sent', 'refused:sent']);

  // The final report is relayed as ever, and the reply to it settles it.
  await s.report({ state: 'done', draft: 'Final answer' });
  s.turns[0].finish({ text: '' });
  await settle();
  assert.equal(s.tasks.get(id).status, 'done');
  assert.equal(s.inbox.entries.filter((entry) => entry.meta.kind === 'task.report').length, 1);
  await s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, markdown: 'Final answer', task_ids: [id] });
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
});

test('a completed report can span replies with progress disabled and settles only on the last part', async (t) => {
  const s = setup(t, { enabled: false });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'Findings and evidence' });
  s.turns[0].finish({ text: '' });
  await settle();
  const target = {
    source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, covers: [s.accepted.eventId], task_ids: [id],
  };
  const delivery = () => s.tasks.delivery(s.tasks.get(id)).state;
  const pending = delivery();
  assert.notEqual(pending, 'sent');
  const first = { ...target, markdown: 'Findings', mention_user_ids: ['ou_requester12345'], interim: true };
  const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Evidence' }] } };
  await s.call('reply_message', first);
  assert.equal(delivery(), pending);
  assert.equal((await s.call('reply_message', first)).data.duplicate, true);
  await s.call('reply_message', { ...target, card });
  assert.equal(delivery(), 'sent');
  assert.equal((await s.call('reply_message', first)).data.duplicate, true);
  assert.deepEqual(s.replies().map(({ input }) => input.content), [
    { type: 'markdown', text: 'Findings', mentions: [{ id: 'ou_requester12345' }] },
    { type: 'card', card },
  ]);
});

test('a newer thread input interrupts delivery and reoffers only the outstanding work', async (t) => {
  const s = setup(t, { enabled: false, eventFields: { external: true } });
  const id = await s.start();
  assert.match(s.turns[0].prompt, /Request context: .*external=true/);
  await s.report({ state: 'done', draft: 'Findings and evidence' });
  s.turns[0].finish({ text: '' });
  await settle();
  const entry = s.inbox.entries.find((item) => item.meta.kind === 'task.report');
  assert.match(entry.item.text, /origin: .*external=true/);
  s.inbox.remove([entry]);
  const target = {
    source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, covers: [s.accepted.eventId], task_ids: [id],
  };
  const first = { ...target, markdown: 'Findings', interim: true };
  await s.call('reply_message', first);
  const detail = s.tasks.card(s.tasks.get(id), { detail: true });
  assert.match(detail, /Already sent: Findings/);
  assert.doesNotMatch(detail, /draft never sent|result not sent yet/);
  const next = s.store.ingest(chatEvent({ eventId: 'evt-next', messageId: 'om_next', chatId: GROUP,
    chatType: 'group', threadId: s.accepted.threadId, createTimeMs: s.time.now() + 1 })).inbound;
  await assert.rejects(s.call('reply_message', { ...target, markdown: 'Evidence' }), /newer/i);
  assert.equal(s.tasks.routerTurnEnded({ receiptIds: [entry.item.receiptId] }), 1);
  const retry = s.inbox.entries.find((item) => item.meta.kind === 'task.report');
  assert.match(retry.item.text, /Already sent:\n\| Findings/);
  assert.match(retry.item.text, /origin: .*external=true/);
  assert.doesNotMatch(retry.item.text, /have not answered/);
  const duplicate = await s.call('reply_message', { ...first, decision_id: next.eventId });
  assert.equal(duplicate.data.duplicate, true);
  await s.call('reply_message', { ...target, decision_id: next.eventId, markdown: 'Evidence' });
  assert.deepEqual(s.replies().map(({ input }) => input.content.text), ['Findings', 'Evidence']);
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'sent');
});

for (const action of ['send_message', 'reply_message']) {
  test(`${action} refreshes queued reports and rechecks the group across threads before delivery`, async (t) => {
    const s = setup(t, { enabled: false, eventFields: { external: false, threadId: null } });
    const id = await s.start();
    await s.report({ state: 'done', draft: 'Report' });
    s.turns[0].finish({ text: '' });
    await settle();
    assert.match(s.inbox.entries[0].item.text, /origin: .*external=false/);
    const observe = (n, fields) => s.store.ingest(chatEvent({
      messageId: 'om_other' + n, chatId: GROUP, chatType: 'group', threadId: 'omt_elsewhere',
      createTimeMs: s.time.now() + n, ...fields,
    }));
    observe(1, { external: true });
    observe(2, { external: false, tenantKey: 'another' });
    observe(3, { external: false, connectorInstance: 'another' });
    observe(4, {});
    let shown;
    s.inbox.runtime.submit = ([item]) => { shown = item; return { accepted: true }; };
    assert.equal(s.inbox.check().delivered, 1);
    assert.match(shown.text, /origin: .*external=true/);
    const target = action === 'reply_message' ? { message_id: s.accepted.messageId } : { chat_id: GROUP };
    const send = (markdown, interim = false) => s.call(action, {
      ...target, decision_id: s.accepted.eventId, task_ids: [id], markdown, interim,
    });
    observe(5, { external: false });
    await assert.rejects(send('First', true), /audience changed to external=false/);
    await send('First', true);
    observe(6, { external: true });
    await assert.rejects(send('Internal'), /audience changed to external=true/);
    assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'offered');
    await send('Public');
    assert.deepEqual(s.connectors.calls.map(c => c.input.content.text), ['First', 'Public']);
  });
}

test('an interim retry stays idempotent after the report is marked unrelayed', async (t) => {
  const s = setup(t, { enabled: false });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'Report' });
  s.turns[0].finish({ text: '' });
  await settle();
  const first = { message_id: s.accepted.messageId, reply_in_thread: true, decision_id: s.accepted.eventId,
    task_ids: [id], markdown: 'First', interim: true };
  await s.call('reply_message', first);
  for (let i = 0; i < 2; i++) {
    const entry = s.inbox.entries[0];
    s.inbox.remove([entry]);
    s.turnEnded([entry.item.receiptId]);
  }
  assert.equal(s.tasks.delivery(s.tasks.get(id)).state, 'unrelayed');
  assert.equal((await s.call('reply_message', first)).data.duplicate, true);
  assert.equal(s.replies().length, 1);
});

test('restart recovers parts from the journal only for this report and conversation', async (t) => {
  const s = setup(t, { enabled: false, eventFields: { threadId: null } });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'Full result' });
  s.turns[0].finish({ text: '' });
  await settle();
  s.inbox.remove(s.inbox.entries.filter((item) => item.meta.kind === 'task.report'));
  const { reportId } = s.tasks.delivery(s.tasks.get(id));
  await s.call('send_message', {
    chat_id: GROUP, decision_id: s.accepted.eventId, task_ids: [id], markdown: 'First part', interim: true,
  });
  const row = s.store.db.prepare("SELECT detail_json FROM cognition_journal WHERE kind = 'outbound'").get();
  assert.deepEqual(JSON.parse(row.detail_json).reportIds, [reportId]);
  const prior = (metadata, threadId = null) => s.store.appendCognitionJournal({
    kind: 'outbound', chatId: GROUP, threadId, text: 'Unrelated',
    metadata: { connectorInstance: 'lark', interim: true, ...metadata },
  });
  prior({}); // Older journal entries have no report IDs.
  prior({ reportIds: [reportId + 1] });
  prior({ reportIds: [reportId] }, 'another-thread');
  prior({ reportIds: [reportId], connectorInstance: 'another-instance' });

  const config = s.tasks.config;
  const file = path.join(config.workspace, 'restart.sqlite3');
  s.store.db.prepare('VACUUM INTO ?').run(file);
  const store = new Store(file, logger);
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ config, db: store.db, inbox, executor: s.tasks.executor });
  try {
    inbox.restore();
    tasks.restore();
    const retry = inbox.entries.find((item) => item.meta.kind === 'task.report');
    assert.match(retry.item.text, /Already sent:\n\| First part/);
    assert.doesNotMatch(retry.item.text, /Unrelated/);
  } finally {
    tasks.shutdown();
    inbox.stop();
    store.close();
  }
});

test('an unconfirmed report part is not presented as sent on retry', async (t) => {
  const s = setup(t, { connectorSend: () => { throw new Error('connector timed out'); } });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'Results' });
  s.turns[0].finish({ text: '' });
  await settle();
  const entry = s.inbox.entries.find((item) => item.meta.kind === 'task.report');
  s.inbox.remove([entry]);
  await assert.rejects(s.call('reply_message', {
    source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, task_ids: [id], markdown: 'Part one', interim: true,
  }), /timed out/);
  assert.equal(s.tasks.routerTurnEnded({ receiptIds: [entry.item.receiptId], ok: false }), 1);
  const retry = s.inbox.entries.find((item) => item.meta.kind === 'task.report');
  assert.match(retry.item.text, /Delivery unconfirmed:\n\| Part one/);
  assert.doesNotMatch(retry.item.text, /Already sent:/);
});

test('a later one waits five minutes from the last one handed over, and a newer one replaces the one waiting', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  const [first] = s.take();
  s.turnEnded([first.id]);
  await s.time.advance(MINUTE);
  await s.report({ state: 'progress', public_progress: 'Second result' });
  await s.time.advance(MINUTE);
  await s.report({ state: 'progress', public_progress: 'Third result' });
  assert.equal(s.waiting().length, 0);
  assert.equal(s.time.pending(), 1, 'one timer for what waits');
  await s.time.advance(3 * MINUTE - 1);
  assert.equal(s.waiting().length, 0);
  await s.time.advance(1);
  const [next] = s.take();
  assert.equal(next.id, `task-progress:${id}:1:2`);
  assert.match(next.text, /^\| Third result$/m);
  assert.doesNotMatch(next.text, /Second result/);
  assert.equal(s.round(id).progress_forwarded_at_ms, s.time.now());
  assert.deepEqual(s.outcomes(), ['forwarded', 'passed', 'held', 'held', 'forwarded']);
});

test('one sent after it was handed over moves the next one to five minutes after the send', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  const [first] = s.take();
  await s.time.advance(MINUTE);
  await s.report({ state: 'progress', public_progress: 'Second result' });
  await s.time.advance(2 * MINUTE);
  // The router was busy: it sends the first only now.
  await s.send(first.id);
  s.turnEnded([first.id]);
  await s.time.advance(2 * MINUTE);
  assert.equal(s.waiting().length, 0, 'five minutes after the hand-over is not enough');
  assert.equal(s.time.pending(), 1, 'it waits the rest');
  await s.time.advance(3 * MINUTE);
  const [second] = s.take();
  assert.match(second.text, /^\| Second result$/m);
  assert.match(second.text, /Interim updates sent for this request: 1 of at most 3\.\nThe last one, 5 min ago:\n\| 先同步一个发现：示例\n/);
  assert.equal(s.round(id).progress_sent, 1);
});

test('at most three go out per request; a repeat of the last one handed over is dropped', async (t) => {
  const s = setup(t);
  const id = await s.start();
  for (const n of [1, 2, 3]) {
    await s.report({ state: 'progress', public_progress: `Result ${n}` });
    if (n > 1) await s.time.advance(5 * MINUTE);
    const [offer] = s.take();
    await s.send(offer.id, `Update ${n}`);
    s.turnEnded([offer.id]);
    await s.time.advance(MINUTE);
  }
  assert.equal(s.replies().length, 3);
  await s.time.advance(10 * MINUTE);
  await s.report({ state: 'progress', public_progress: 'Result 4' });
  await s.time.advance(10 * MINUTE);
  assert.equal(s.waiting().length, 0);
  assert.equal(s.round(id).progress_sent, 3);
  assert.equal(s.outcomes().at(-1), 'dropped:limit');

  // The same text twice in a turn reaches the router once.
  const r = setup(t);
  await r.start();
  await r.report({ state: 'progress', public_progress: 'Same result' });
  const [offer] = r.take();
  r.turnEnded([offer.id]);
  await r.time.advance(6 * MINUTE);
  await r.report({ state: 'progress', public_progress: '  Same\nresult ' });
  await r.report({ state: 'progress', public_progress: 'Same result' });
  await r.time.advance(6 * MINUTE);
  assert.equal(r.waiting().length, 0);
  assert.deepEqual(r.outcomes(), ['forwarded', 'passed', 'dropped:repeat', 'dropped:repeat']);
  // Let go, it is not sent later.
  await assert.rejects(r.send(offer.id), refused(/lapsed when the turn that received it ended/));
});

for (const [label, change, reason] of [
  ['a newer one is handed over', async (s) => {
    s.take();
    await s.time.advance(5 * MINUTE);
    await s.report({ state: 'progress', public_progress: 'Newer result' });
  }, /a newer interim result of this task replaced it/],
  ['the worker files its result', (s) => s.report({ state: 'done', draft: 'Final answer' }), /filed its result, which comes as a \[task report\]/],
  ['the requester adds to the request', async (s, id) => {
    const followUp = chatEvent({ eventId: 'evt-refine', chatId: GROUP, chatType: 'group', messageId: 'om_refine',
      threadId: 'omt_test_oncall', createTimeMs: s.time.now() + 1, content: 'Only last week' });
    s.store.ingest(followUp);
    await s.call('task', { action: 'route', task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  }, /the requester added to the request since/],
  ['the task is stopped', (s, id) => s.call('task', { action: 'stop', task_id: id }), /no longer at work on this request/],
  ['the worker\'s turn ends', async (s) => { s.turns[0].finish({ text: '' }); await settle(); }, /no longer at work on this request/],
  ['ten minutes pass', (s) => s.time.advance(10 * MINUTE + 1), /out of date/],
]) {
  test(`what was handed over is out of date, and not sent, once ${label}`, async (t) => {
    const s = setup(t);
    const id = await s.start();
    await s.report({ state: 'progress', public_progress: 'Verified result' });
    const offer = s.waiting()[0].item.receiptId;
    await change(s, id);
    assert.equal(s.waiting().some((entry) => entry.item.receiptId === offer), false, 'the inbox drops it');
    await assert.rejects(s.send(offer), refused(reason));
    assert.equal(s.replies().length, 0);
  });
}

test('a follow-up the worker has not read holds its results back until it reads it', async (t) => {
  const s = setup(t);
  const id = await s.start();
  const followUp = chatEvent({ eventId: 'evt-refine', chatId: GROUP, chatType: 'group', messageId: 'om_refine',
    threadId: 'omt_test_oncall', createTimeMs: s.time.now() + 1, content: 'Use the new scope instead' });
  s.store.ingest(followUp);
  await s.call('task', { action: 'route', task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  await s.report({ state: 'progress', public_progress: 'Finding from the old scope' });
  assert.equal(s.waiting().length, 0);
  await s.call('task_check', {}, s.turns[0].authority);
  await s.report({ state: 'progress', public_progress: 'Verified under the new scope' });
  assert.match(s.take()[0].text, /Verified under the new scope/);
  assert.deepEqual(s.outcomes(), ['dropped:unread_input', 'forwarded']);
});

test('a waiting result is dropped by the final report, and a needs_user turn files none after it', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  s.turnEnded(s.take().map((offer) => offer.id));
  await s.report({ state: 'progress', public_progress: 'Second result' });
  await s.report({ state: 'needs_user', question: 'Which environment?' });
  await s.report({ state: 'progress', public_progress: 'Late result' });
  assert.equal(s.time.pending(), 0);
  s.turns[0].finish({ text: '' });
  await s.time.advance(10 * MINUTE);
  assert.equal(s.waiting().length, 0);
  assert.equal(s.tasks.get(id).status, 'waiting');
  assert.deepEqual(s.outcomes(), ['forwarded', 'passed', 'held', 'dropped:final_report', 'dropped:final_report']);
});

test('the same request keeps its counts across turns, and a new round starts again', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  const [first] = s.take();
  await s.send(first.id);
  s.turnEnded([first.id]);
  await s.report({ state: 'needs_user', question: 'Which environment?' });
  s.turns[0].finish({ text: '' });
  await settle();
  // The answer starts another turn of the same round: no free first one.
  const answer = chatEvent({ eventId: 'evt-answer', chatId: GROUP, chatType: 'group', messageId: 'om_answer',
    threadId: 'omt_test_oncall', createTimeMs: s.time.now() + 1, content: 'Staging' });
  s.store.ingest(answer);
  await s.call('task', { action: 'route', task_id: id, trigger_ids: [answer.eventId], role: 'owner' });
  assert.equal(s.turns.length, 2);
  await s.time.advance(MINUTE);
  await s.report({ state: 'progress', public_progress: 'Second result' });
  assert.equal(s.waiting().length, 0);
  await s.time.advance(4 * MINUTE);
  const [second] = s.take();
  assert.equal(second.id, `task-progress:${id}:2:1`, 'ids count by turn, so none is reused');
  assert.match(second.text, /sent for this request: 1 of at most 3/);
  s.turnEnded([second.id]);
  await s.report({ state: 'done', draft: 'Done' });
  s.turns[1].finish({ text: '' });
  await settle();

  // A new request on the task: its first result goes at once.
  const again = chatEvent({ eventId: 'evt-again', chatId: GROUP, chatType: 'group', messageId: 'om_again',
    threadId: 'omt_test_oncall', createTimeMs: s.time.now() + 2, content: 'Now open a PR' });
  s.store.ingest(again);
  await s.call('task', { action: 'route', task_id: id, trigger_ids: [again.eventId], role: 'owner' });
  assert.equal(s.tasks.get(id).round, 2);
  await s.report({ state: 'progress', public_progress: 'PR opened, tests running' });
  const [third] = s.take();
  assert.match(third.text, new RegExp(`^\\[task progress\\] task=${id} round=2 progress_id=task-progress:${id}:3:1 `));
  assert.match(third.text, /message_id=om_again /);
  assert.match(third.text, /sent for this request: 0 of at most 3/);
  await s.send(third.id);
  assert.equal(s.replies().at(-1).input.message_id, 'om_again');
  assert.equal(s.round(id, 1).progress_sent, 1);
  assert.equal(s.round(id, 2).progress_sent, 1);
});

for (const [label, prepare] of [
  ['a task that reports to the owner', (s) => s.start({ report_to_owner: true })],
  ['a task whose legacy note sends it to the owner', (s) => s.start({ note: 'for the owner: report to them privately' })],
  ['an older group task with only a routing note', async (s) => {
    s.tasks.slots = 0;
    const id = await s.start({ note: 'Output goes only to the owner, via DM' });
    s.store.db.prepare('UPDATE tasks SET report_to_owner = NULL WHERE id = ?').run(id);
    s.tasks.slots = 1;
    s.tasks.pump();
    return id;
  }],
  ['a task given context from a private chat', async (s) => {
    const id = await s.start();
    const line = s.store.ingest(chatEvent({ eventId: 'evt-private', messageId: 'om-private', chatId: 'oc_private',
      senderId: 'ou_owner', createTimeMs: s.time.now(), content: 'Private context' })).inbound;
    await s.call('task', { action: 'route', task_id: id, trigger_ids: [line.eventId], role: 'context' });
    await s.call('task_check', {}, s.turns[0].authority);
    return id;
  }],
  ['a request that is not a person\'s chat message', (s) => {
    const mail = s.store.ingest(chatEvent({ eventId: 'evt-bot', messageId: 'om-bot', chatId: GROUP, chatType: 'group',
      threadId: 'omt_test_oncall', senderType: 'bot', createTimeMs: s.time.now() })).inbound;
    return s.start({ trigger_ids: [mail.eventId] });
  }],
]) {
  test(`${label} shares no interim result`, async (t) => {
    const s = setup(t);
    await prepare(s);
    if (label !== 'a task given context from a private chat') assert.doesNotMatch(s.turns.at(-1).prompt, /Interim results/);
    await s.report({ state: 'progress', public_progress: 'Verified a public fixture' });
    await s.time.advance(10 * MINUTE);
    assert.equal(s.waiting().length, 0);
    assert.deepEqual(s.outcomes(), ['dropped:not_shareable']);
  });
}

test('an input from another thread of the request\'s chat holds no update back; it goes to the request', async (t) => {
  const s = setup(t);
  const other = s.store.ingest(chatEvent({ eventId: 'evt-other-thread', messageId: 'om-other-thread', chatId: GROUP,
    chatType: 'group', threadId: 'omt-other', createTimeMs: s.time.now() })).inbound;
  await s.start({ trigger_ids: [s.accepted.eventId, other.eventId] });
  assert.match(s.turns[0].prompt, /Interim results/);
  await s.report({ state: 'progress', public_progress: 'Verified a finding' });
  const [offer] = s.take();
  assert.match(offer.text, /^origin: chat=oc_test_oncall thread=omt_test_oncall /m);
  await s.send(offer.id);
  const [reply] = s.replies();
  assert.deepEqual([reply.input.message_id, reply.input.reply_in_thread], [s.accepted.messageId, true]);
});

test('a round reopened from a thread under the agent\'s reply takes updates, in that thread', async (t) => {
  // As in a direct chat: the request in the main chat, the follow-up that
  // reopens the task in a thread on the agent's result.
  const s = setup(t, { eventFields: { chatId: 'oc_dm', chatType: 'p2p', threadId: null } });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'Done' });
  s.turns[0].finish({ text: '' });
  await settle();
  const followUp = chatEvent({ eventId: 'evt-follow-up', chatId: 'oc_dm', chatType: 'p2p', messageId: 'om_follow_up',
    threadId: 'omt_under_reply', createTimeMs: s.time.now() + 1, content: 'Now merge it' });
  s.store.ingest(followUp);
  await s.call('task', { action: 'route', task_id: id, trigger_ids: [followUp.eventId], role: 'owner' });
  assert.equal(s.tasks.get(id).round, 2);
  assert.match(s.turns.at(-1).prompt, /Interim results/);
  await s.report({ state: 'progress', public_progress: 'Approved; merging now' });
  const [offer] = s.take();
  assert.match(offer.text, /^origin: chat=oc_dm thread=omt_under_reply source=lark chat_type=p2p message_id=om_follow_up /m);
  await s.send(offer.id);
  const [reply] = s.replies();
  assert.deepEqual([reply.input.message_id, reply.input.reply_in_thread], ['om_follow_up', true]);
});

test('a direct chat takes them too, on the request\'s own reply', async (t) => {
  const s = setup(t, { eventFields: { chatId: 'oc_dm', chatType: 'p2p', threadId: null } });
  await s.start();
  assert.match(s.turns[0].prompt, /Interim results/);
  await s.report({ state: 'progress', public_progress: 'Verified a finding' });
  const [offer] = s.take();
  assert.match(offer.text, /^origin: chat=oc_dm source=lark chat_type=p2p message_id=om_test_oncall /m);
  await s.send(offer.id);
  const [reply] = s.replies();
  assert.deepEqual([reply.input.message_id, reply.input.reply_in_thread], ['om_test_oncall', false]);
});

test('a thread opened on the request after it arrived takes the update', async (t) => {
  const s = setup(t, { eventFields: { threadId: null } });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  const [first] = s.take();
  await s.send(first.id);
  assert.equal(s.replies()[0].input.reply_in_thread, false);
  s.turnEnded([first.id]);
  assert.deepEqual(s.tasks.threadTasks(GROUP, 'omt_opened_later', s.accepted.messageId), [id]);
  await s.time.advance(5 * MINUTE);
  await s.report({ state: 'progress', public_progress: 'Second result' });
  const [second] = s.take();
  assert.match(second.text, /^origin: chat=oc_test_oncall thread=omt_opened_later /m);
  await s.send(second.id);
  assert.deepEqual([s.replies()[1].input.message_id, s.replies()[1].input.reply_in_thread], [s.accepted.messageId, true]);
  const { conv_key } = s.store.db.prepare('SELECT conv_key FROM outbox ORDER BY id DESC LIMIT 1').get();
  assert.equal(JSON.parse(conv_key).at(-1), 'omt_opened_later');
});

test('a send with no known outcome counts as sent; a text the channel refuses may be fixed and sent again', async (t) => {
  const s = setup(t, { connectorSend: () => { throw new Error('connector timed out'); } });
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'Verified a finding' });
  const [offer] = s.take();
  await assert.rejects(s.send(offer.id), /connector timed out/);
  await assert.rejects(s.send(offer.id), refused(/may have gone out already/));
  assert.equal(s.round(id).progress_sent, 1);
  assert.deepEqual(s.outcomes(), ['forwarded', 'uncertain', 'refused:uncertain']);
  await assert.rejects(s.send(`task-progress:${id}:1:9`), refused(/no such interim update is waiting/));
  await assert.rejects(s.send(`task-progress:${id}:7:1`), refused(/the worker turn it came from has ended/));

  const r = setup(t, { maxReplyChars: 20 });
  const other = await r.start();
  await r.report({ state: 'progress', public_progress: 'Verified a finding' });
  const [second] = r.take();
  await assert.rejects(r.send(second.id, 'x'.repeat(21)),
    (error) => error.code === 'invalid_content' && /call send_task_progress again with the same progress_id/.test(error.message));
  await assert.rejects(r.send(second.id, '<at user_id="ou_x"></at> ok'),
    (error) => error.code === 'invalid_content' && /mentions no one/.test(error.message));
  assert.equal(r.replies().length, 0);
  assert.equal((await r.send(second.id, 'Short update')).data.sent, true);
  assert.equal(r.round(other).progress_sent, 1);
});

test('a router turn that held only interim results is no failure anyone waits on', () => {
  assert.equal(isProgressOnlyTurn({ inboundSeqs: [], receiptIds: ['task-progress:t1:2:1'] }), true);
  assert.equal(isProgressOnlyTurn({ inboundSeqs: [], receiptIds: ['task-progress:t1:2:1', 'task-report:4'] }), false);
  assert.equal(isProgressOnlyTurn({ inboundSeqs: [7], receiptIds: ['task-progress:t1:2:1'] }), false);
  assert.equal(isProgressOnlyTurn({ inboundSeqs: [], receiptIds: [] }), false);
});

test('a restart drops what the router had not taken up and keeps the request\'s counts', async (t) => {
  const s = setup(t);
  const id = await s.start();
  await s.report({ state: 'progress', public_progress: 'First result' });
  const [first] = s.take();
  await s.send(first.id);
  s.turnEnded([first.id]);
  await s.time.advance(5 * MINUTE);
  await s.report({ state: 'progress', public_progress: 'Second result' });
  assert.equal(s.waiting().length, 1);
  s.tasks.shutdown();
  s.inbox.stop();
  const restarted = new MessageInbox({ db: s.store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  t.after(() => restarted.stop());
  assert.equal(restarted.restore(), 0);
  assert.equal(s.store.db.prepare('SELECT COUNT(*) AS n FROM inbox_pending').get().n, 0);
  assert.equal(s.round(id).progress_sent, 1);
});

function reply(s, taskIds, fields) {
  return s.call('reply_message', { source: 'lark', message_id: s.accepted.messageId, reply_in_thread: true,
    decision_id: s.accepted.eventId, ...(taskIds && { task_ids: taskIds }), ...fields });
}

test('a private acknowledgement coalesces siblings without consuming a report or a progress slot', async t => {
  const s = setup(t, { slots: 1, eventFields: { chatId: 'oc_dm', chatType: 'p2p', threadId: null } });
  const a = await s.start({ title: 'First' });
  // Recreate two persisted tasks from one inbound without requiring a new router API.
  const b = s.tasks.create({ rows: [s.store.eventByMessageId(s.accepted.messageId, 'lark')], title: 'Second' }).id;
  const ack = id => reply(s, null, { markdown: 'Received ' + id, interim: true, acknowledge_task: id, reply_in_thread: false });
  await assert.rejects(reply(s, [a], { markdown: 'Ready', interim: true, acknowledge_task: a,
    reply_in_thread: false }), { code: 'invalid_input' });
  await assert.rejects(reply(s, null, { markdown: 'Ready', acknowledge_task: a,
    reply_in_thread: false }), { code: 'invalid_input' });
  await ack(b);
  await assert.rejects(ack(a), { code: 'acknowledgement_unavailable' });
  assert.equal(s.round(b).progress_sent, 0);
  await s.report({ state: 'done', draft: 'First' });
  s.turns[0].finish({ text: '' });
  await settle();
  await assert.rejects(ack(a), { code: 'acknowledgement_unavailable' });
  assert.equal(s.tasks.delivery(s.tasks.get(a)).state, 'offered');
  assert.equal(s.replies().length, 1);
});

test('acknowledgements exclude group work, private reports, stale targets and final-only configurations', async t => {
  for (const fields of [{}, { chatId: 'oc_dm', chatType: 'p2p', threadId: null }]) {
    const s = setup(t, { eventFields: fields });
    const id = await s.start({ report_to_owner: fields.chatType === 'p2p' });
    await assert.rejects(reply(s, null, { markdown: 'Received', interim: true, acknowledge_task: id }),
      { code: 'acknowledgement_unavailable' });
    assert.equal(s.replies().length, 0);
  }
  const dm = setup(t, { eventFields: { chatId: 'oc_dm', chatType: 'p2p', threadId: null } });
  const id = await dm.start();
  const other = dm.store.ingest(chatEvent({ messageId: 'om_other', eventId: 'evt-other',
    chatId: 'oc_dm', chatType: 'p2p', threadId: null })).inbound;
  await assert.rejects(dm.call('reply_message', { source: 'lark', message_id: other.messageId,
    decision_id: other.eventId, markdown: 'Wrong target', interim: true, acknowledge_task: id }),
    { code: 'acknowledgement_unavailable' });
  assert.equal(dm.replies().length, 0);
  const off = setup(t, { enabled: false });
  assert.equal(off.service.tools().find(t => t.name === 'reply_message').inputSchema.properties.acknowledge_task, undefined);
});

test('a receipt cannot use a stale root decision after the request moves into a thread', async t => {
  const s = setup(t, { eventFields: { chatId: 'oc_dm', chatType: 'p2p', threadId: null } });
  const id = await s.start();
  const thread = s.store.ingest(chatEvent({ eventId: 'evt-follow', messageId: 'om_in_topic',
    chatType: 'p2p', chatId: 'oc_dm', threadId: 'omt_topic', threadRootId: s.accepted.messageId })).inbound;
  s.tasks.candidatesFor(thread);
  assert.equal(s.round(id).origin_thread, 'omt_topic');
  await assert.rejects(reply(s, null, { markdown: 'Received', interim: true, acknowledge_task: id }),
    { code: 'acknowledgement_unavailable' });
  assert.equal(s.replies().length, 0);
});

test('a receipt on an originally threaded request stays in its thread', async t => {
  const s = setup(t, { eventFields: { chatId: 'oc_dm', chatType: 'p2p' } });
  const id = await s.start();
  const fields = { markdown: 'Received', interim: true, acknowledge_task: id };
  await assert.rejects(reply(s, null, { ...fields, reply_in_thread: false }), { code: 'acknowledgement_unavailable' });
  await reply(s, null, fields);
  assert.equal(s.replies().length, 1);
  assert.equal(s.replies()[0].input.reply_in_thread, true);
});

test('a worker hand-back revokes the reopened request receipt before the turn ends', async t => {
  const dm = { chatId: 'oc_dm', chatType: 'p2p', threadId: null };
  const s = setup(t, { eventFields: dm });
  const id = await s.start();
  await s.report({ state: 'done', draft: 'First result' });
  s.turns[0].finish({ text: '' });
  await settle();
  const next = s.store.ingest(chatEvent({ ...dm, eventId: 'evt-reopen', messageId: 'om_reopen' })).inbound;
  await s.call('task', { action: 'route', task_id: id, role: 'owner', trigger_ids: [next.eventId] });
  assert.equal(s.tasks.acknowledgementOrigin(id)?.seq, next.seq);
  await s.call('task_handback', { trigger_ids: [next.eventId], reason: 'Separate work' }, s.turns.at(-1).authority);
  await assert.rejects(reply(s, null, { decision_id: next.eventId, message_id: next.messageId, reply_in_thread: false,
    interim: true, markdown: 'On it', acknowledge_task: id }), { code: 'acknowledgement_unavailable' });
  assert.equal(s.replies().length, 0);
});
