// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ActionService } from '../src/actions/service.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';
import { parseCommand } from '../src/commands.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { GoalBoard } from '../src/goals.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { TimerRepository } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const error = (httpStatus, extra = {}) => Object.assign(new Error('OV request failed'), { httpStatus, ...extra });
const SPLIT_LINES = /[^\r\n\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]|$)/g;
const splitLines = (text) => (String(text ?? '').match(SPLIT_LINES) ?? []).filter((line) => line.length > 0);
const step = (next = 'check the release', evidence = '12 passing tests') => ({
  state: 'done', summary: 'fixed the parser', goal: { complete: false, next, evidence },
});
const done = { state: 'done', summary: 'delivered', goal: { complete: true, evidence: 'all tests pass' }, draft: 'Ready for review' };

function storage() {
  return {
    namespace: 'private-a', files: new Map(), writes: [], reads: [], archiveReadBytes: 0,
    async json(route, body) {
      if (this.offline) throw error(503);
      const parsed = new URL(route, 'http://ov');
      const uri = body?.uri ?? parsed.searchParams.get('uri');
      assert.match(uri, /^viking:\/\/~\/resources\/kanban\/ovsa-primary\//);
      const previous = this.files.get(uri);
      if (!body) {
        assert.match(route, /\/content\/read\?.*raw=true&with_meta=true/);
        if (!previous) throw error(404);
        const offset = Number(parsed.searchParams.get('offset') ?? 0);
        const limit = Number(parsed.searchParams.get('limit') ?? -1);
        const lines = splitLines(previous.content);
        const sliced = limit === -1 ? lines.slice(offset) : lines.slice(offset, offset + limit);
        const result = sliced.join('');
        this.reads.push({ uri, offset, limit, bytes: Buffer.byteLength(result, 'utf8') });
        if (uri.includes('/archive/')) this.archiveReadBytes += Buffer.byteLength(result, 'utf8');
        return { result, meta: { timestamp_version: previous.version } };
      }
      assert.equal(route, '/api/v1/content/write');
      if (!previous) {
        assert.equal(body.mode, 'create');
      } else {
        if (body.mode === 'create') throw error(409, { ovCode: 'ALREADY_EXISTS' });
        assert.equal(body.expected_timestamp_version, previous.version);
      }
      const content = (body.mode === 'append' ? previous.content : '') + body.content;
      this.writes.push(body);
      this.files.set(uri, { content, version: (previous?.version ?? 0) + 1 });
      if (this.loseReply === body.mode) {
        this.loseReply = null;
        throw error(503);
      }
      return { status: 'ok' };
    },
  };
}

function setup(t, { slots = 1 } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-goals-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'router');
  const db = store.db;
  const config = { workspace, scheduler: 'workers', channel: 'lark', sendTimeoutMs: 3000 };
  const client = storage();
  const turns = [], notices = [];
  const executor = {
    start({ task, authority, prompt }) {
      const { promise, resolve } = Promise.withResolvers();
      const turn = { task, authority, prompt, finish: resolve, stopped: false };
      turns.push(turn);
      return { done: promise, stop: () => { turn.stopped = true; } };
    },
  };
  let currentInput = null;
  let activeReceipts = new Set();
  const owner = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
  const service = new ActionService({
    config, store, connectors: fakeConnectors({ owners: { lark: owner } }), logger, ovClient: client,
    hasTurnInput: (seq) => seq === currentInput,
    hasTurnReceipt: (receiptId) => activeReceipts.has(receiptId),
  });
  let tasks, board, inbox;
  const boot = ({ stopPrevious = true, consumeInboxBeforeRestore = false } = {}) => {
    if (stopPrevious) {
      board?.stop();
      tasks?.shutdown();
    } else {
      board?.lifecycle.abort();
      for (const id of board?.noticeRetries.keys() ?? []) board.clearNoticeRetry(id);
      tasks?.shutdown();
    }
    inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
    tasks = new TaskManager({ config, db, executor, inbox, slots, lineFor: (row) => row.content, logger });
    service.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
    board = new GoalBoard({ tasks, client, instanceId: 'primary', resolveWorker: () => service.resolveWorker(),
      notify: (ref, text) => {
        notices.push({ ref, text });
        return service.notifyOwnerOf(ref, text, 'ov-kanban');
      }, logger });
    service.attachGoals(board);
    tasks.restore();
    if (consumeInboxBeforeRestore) {
      board.restore({ wake: false });
      inbox.restore();
      db.prepare('DELETE FROM inbox_pending').run();
      board.restore();
      return;
    }
    board.restore();
  };
  boot();
  t.after(() => {
    board.stop();
    tasks.shutdown();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const report = async (input, turn = turns.at(-1)) => service.call('task_report', input, { authority: turn.authority });
  const finish = async (input, result = {}, turn = turns.at(-1)) => {
    if (input) await report(input, turn);
    turn.finish(result);
    await settle();
  };
  const add = async (limit = 5) => {
    const goal = await board.apply({ action: 'create', text: '发布并验证 "A": 版本\n检查文档', limit });
    await settle();
    return goal;
  };
  const inbound = (fields = {}) => {
    const ev = chatEvent({ chatType: 'p2p', chatId: 'oc_owner_p2p', senderId: owner.id, ...fields });
    const row = store.ingest(ev).inbound;
    currentInput = row.seq;
    return { ...row, event_id: ev.eventId };
  };
  const routerGoal = (input) => service.call('goal', input, { authority: 'router' });
  const setCurrentInput = (seq) => { currentInput = seq; };
  const setActiveReceipts = (...ids) => { activeReceipts = new Set(ids); };
  return { get board() { return board; }, get tasks() { return tasks; }, get inbox() { return inbox; }, store, service, client, db, turns, notices, report, finish, boot, add, inbound, routerGoal, setCurrentInput, setActiveReceipts, workspace };
}

test('core loop advances in fresh sessions, gates closure on evidence, and emits standalone notices', async (t) => {
  const s = setup(t);
  assert.equal(parseCommand('/goal').name, null);
  const goal = await s.add(3);
  // First write uses mode=create directly without a pre-read; only canStart() reads main once.
  assert.equal(s.client.writes[0].mode, 'create');
  assert.equal(s.client.reads.length, 1);
  assert.equal(s.turns.length, 1);

  await assert.rejects(() => s.report({ state: 'done', summary: 'looks done', draft: 'done' }), /goal\.evidence/);
  await s.finish(step('verify docs'));
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[1].task.native_session, null);
  assert.equal(s.notices.length, 0);

  await s.finish({ state: 'needs_user', question: '允许发布 1.0 吗？' });
  assert.equal(s.board.current(goal.id).status, 'needs_user');
  assert.equal(s.notices.at(-1).text, '允许发布 1.0 吗？');
  assert.doesNotMatch(s.notices.at(-1).text, /\bt1\b|\/goal|\/tasks|轮/);

  await s.board.apply({ action: 'answer', id: goal.id, text: '可以发布' });
  await settle();
  await s.finish(done);
  assert.equal(s.board.current(goal.id).status, 'done');
  assert.equal(s.notices.at(-1).text, 'Ready for review');

  const main = [...s.client.files].find(([key]) => !key.includes('/archive/'))[1].content;
  const frontmatter = parse(main.split('---\n')[1]);
  assert.equal(frontmatter.status, 'done');
  assert.equal(frontmatter.ovsa_state, 'done');
});

test('turn limit, repeated output, pause and cancel stop progression', async (t) => {
  const s = setup(t);
  const g1 = await s.add(1);
  await s.finish(step('next'));
  assert.equal(s.board.current(g1.id).status, 'paused');
  assert.equal(s.turns.length, 1);

  const g2 = await s.add(5);
  await s.finish(step('same step'));
  await s.finish(step('same step'));
  assert.equal(s.board.current(g2.id).status, 'paused');
  assert.equal(s.turns.length, 3);

  await s.board.apply({ action: 'resume', id: g2.id, text: '换个思路' });
  await settle();
  await s.board.apply({ action: 'pause', id: g2.id });
  assert.equal(s.turns.at(-1).stopped, true);
  assert.equal(s.board.current(g2.id).status, 'paused');

  await s.board.apply({ action: 'cancel', id: g2.id });
  assert.equal(s.board.current(g2.id).status, 'cancelled');
  await assert.rejects(() => s.board.apply({ action: 'resume', id: g2.id }), { code: 'goal_state' });
});

test('10-step goal reads only bounded archive tails (no O(N²) rereads) and skips redundant notify verification', async (t) => {
  const s = setup(t);
  await s.add(12);
  for (let i = 1; i <= 10; i++) {
    await s.finish(step(`step-${i + 1}`, `verified check ${i} ${'x'.repeat(80)}`));
  }
  const readsBeforeFinish = s.client.reads.length;
  await s.finish(done);
  // Same drive() cycle just published the final revision, so notify skips verifyKanban.
  const archive = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  const archiveBytes = Buffer.byteLength(archive, 'utf8');
  assert.ok(archiveBytes > 800, 'archive should grow substantially over 10 steps');
  assert.ok(s.client.archiveReadBytes < archiveBytes,
    `expected incremental tail reads (${s.client.archiveReadBytes}) < final archive (${archiveBytes})`);
  const archiveReads = s.client.reads.filter((r) => r.uri.includes('/archive/'));
  assert.ok(archiveReads.every((r) => r.offset > 0), 'every archive read after create should use a non-zero offset');
  // Finishing turn performed at most 1 main read in canStart + 1 main read + 1 tail read in publishKanban (no extra notify read).
  assert.ok(s.client.reads.length - readsBeforeFinish <= 3);
});

test('lost ack on create and incremental archive append replays idempotently without duplicating lines', async (t) => {
  const s = setup(t);
  // Lost ack on initial main file create.
  s.client.loseReply = 'create';
  const goal = await s.add(5);
  assert.equal(s.board.view(s.board.row(goal.id)).syncError, 'goal_storage');
  await s.board.apply({ action: 'retry', id: goal.id });
  await settle();
  assert.equal(s.board.view(s.board.row(goal.id)).syncError, null);
  assert.equal(s.turns.length, 1);

  // step('second') records next without folding; step('third') creates the archive;
  // step('fourth') triggers an incremental append whose reply is lost.
  await s.finish(step('second'));
  await s.finish(step('third'));
  s.client.loseReply = 'append';
  await s.finish(step('fourth'));
  assert.equal(s.board.view(s.board.row(goal.id)).syncError, 'goal_storage');
  await s.board.apply({ action: 'retry', id: goal.id });
  await settle();
  assert.equal(s.board.view(s.board.row(goal.id)).syncError, null);

  const archived = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.equal(archived.match(/- \[ \] second/g).length, 1);
  assert.equal(archived.match(/- \[ \] third/g).length, 1);
  assert.equal((archived.match(/- \[ \] fourth/g) ?? []).length, 0);
  await s.finish(step('fifth'));
  const after = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.equal(after.match(/- \[ \] fourth/g).length, 1);
});

test('external modification, version conflict, deletion, and identity change stop further writes', async (t) => {
  const s = setup(t, { slots: 2 });
  const r1 = s.inbound({ messageId: 'om_hold1', content: 'hold' });
  const r2 = s.inbound({ messageId: 'om_hold2', content: 'hold2' });
  const raw = (r, content) => ({ source: 'lark', connector_instance: 'lark', scope_key: 'oc_owner_p2p', event_id: r.event_id, seq: r.seq, content });
  const blocker = s.tasks.create({ rows: [raw(r1, 'hold')], title: 'hold', runtime: 'codex' });
  const blocker2 = s.tasks.create({ rows: [raw(r2, 'hold2')], title: 'hold2', runtime: 'codex' });
  const goal = await s.add(3);
  const [mainUri] = [...s.client.files.keys()].filter((k) => !k.includes('/archive/'));
  s.client.files.set(mainUri, { content: 'tampered externally', version: 99 });
  s.turns[0].finish({});
  s.turns[1].finish({});
  await settle();
  assert.equal(s.board.view(s.board.row(goal.id)).syncError, 'goal_conflict');
  assert.equal(s.turns.length, 2, 'tampered board must not spend a worker turn');
  assert.ok(blocker && blocker2);

  // Deleting archive stops append without recreating it.
  const s2 = setup(t);
  const g2 = await s2.add(5);
  await s2.finish(step('two'));
  await s2.finish(step('three'));
  const archiveUri = [...s2.client.files.keys()].find((k) => k.includes('/archive/'));
  assert.ok(archiveUri, 'archive should exist after step three folds step two');
  s2.client.files.delete(archiveUri);
  await s2.finish(step('four'));
  assert.equal(s2.board.view(s2.board.row(g2.id)).syncError, 'goal_conflict');
  assert.equal(s2.client.files.has(archiveUri), false);

  // Different namespace cannot take over an existing goal.
  const s3 = setup(t);
  const g3 = await s3.add(3);
  s3.client.namespace = 'private-other';
  await s3.finish(step('two'));
  assert.equal(s3.board.view(s3.board.row(g3.id)).syncError, 'goal_identity');
});

test('failed final publish withholds completion across restart and consumes filed checkpoint once', async (t) => {
  const s = setup(t);
  const goal = await s.add(3);
  s.client.offline = true;
  await s.finish(done);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0].text, /同步受阻/);

  s.boot();
  await settle();
  assert.equal(s.turns.length, 1);
  s.client.offline = false;
  await s.board.apply({ action: 'retry', id: goal.id });
  await settle();
  assert.equal(s.notices.at(-1).text, 'Ready for review');

  // Crash right after filing a report consumes it once without repeating the turn.
  const s2 = setup(t);
  const g2 = await s2.add(3);
  await s2.report(step('after-crash'));
  s2.boot();
  await settle();
  assert.equal(s2.board.current(g2.id).turns, 1);
  assert.equal(s2.turns.length, 2);
});

test('live objective edit invalidates in-flight report while rounds-only edit still completes', async (t) => {
  const s = setup(t);
  const goal = await s.add(3);
  await s.board.apply({ action: 'edit', id: goal.id, text: '全新验收标准' });
  await s.finish(done);
  assert.equal(s.board.current(goal.id).status, 'active');
  assert.match(s.board.current(goal.id).progress.at(-1), /旧验收条件 v1/);

  const s2 = setup(t);
  const g2 = await s2.add(2);
  await s2.board.apply({ action: 'edit', id: g2.id, limit: 4 });
  await s2.finish(done);
  assert.equal(s2.board.current(g2.id).status, 'done');
});

test('goal-only 30s exit grace stops overdue goal CLI and settles its question once', async (t) => {
  const s = setup(t);
  const goal = await s.add(3);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = s.turns[0];
  await s.report({ state: 'needs_user', question: '继续吗？' }, turn);
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(turn.stopped, true);
  turn.finish({ text: '', error: 'stopped' });
  await settle();
  assert.equal(s.board.current(goal.id).status, 'needs_user');
  assert.equal(s.notices.at(-1).text, '继续吗？');
});

test('first offline notice retries with backoff and retires when answered', async (t) => {
  const s = setup(t);
  const goal = await s.add(3);
  const orig = s.service.notifyOwnerOf.bind(s.service);
  let offline = true;
  s.service.notifyOwnerOf = async (ref, text, source) => (
    offline ? { ok: false, stage: 'no-target', error: { code: 'connector_unavailable' } } : orig(ref, text, source)
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await s.finish({ state: 'needs_user', question: '是否合并？' });
  assert.equal(s.db.prepare('SELECT notify_pending FROM ov_goals WHERE task_id = ?').get(goal.id).notify_pending, 1);
  offline = false;
  t.mock.timers.tick(5_000);
  await settle();
  await settle();
  assert.equal(s.db.prepare('SELECT notify_pending FROM ov_goals WHERE task_id = ?').get(goal.id).notify_pending, 0);
  assert.equal(s.notices.at(-1).text, '是否合并？');

  // Uncertain send is left to the outbox (no local retry timer).
  await s.board.apply({ action: 'answer', id: goal.id, text: '合并' });
  await settle();
  s.service.notifyOwnerOf = async () => ({ ok: false, stage: 'unknown' });
  await s.finish({ state: 'needs_user', question: '确认发布？' });
  assert.equal(s.board.noticeRetries.has(goal.id), false);
});

test('Router goal tool enforces owner p2p authority, deduplicates create, and binds handoff_result to active turn inbox_id', async (t) => {
  const s = setup(t);
  const ownerRow = s.inbound({ content: '做一个多轮验证目标' });
  const created = await s.routerGoal({ action: 'create', objective: '修好导出并跑完回归', rounds: 3, decision_id: ownerRow.event_id });
  const dup = await s.routerGoal({ action: 'create', objective: '修好导出并跑完回归', rounds: 3, decision_id: ownerRow.event_id });
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.goal.id, created.data.goal.id);

  // Group chat and unbound handoff_result calls are refused without leaking private summary.
  const groupRow = s.inbound({ messageId: 'om_grp_1', chatType: 'group', chatId: 'oc_grp', content: '查目标' });
  await assert.rejects(() => s.routerGoal({ action: 'list', decision_id: groupRow.event_id }), { code: 'owner_required' });
  await assert.rejects(
    () => s.routerGoal({ action: 'handoff_result', goal_id: created.data.goal.id, handoff_id: 'h_000000000000', inbox_id: 1, revision: 1, outcome: 'claimed' }),
    { code: 'owner_required' },
  );

  const policy = assembleConversationPolicy({ agentName: 'Pizza', scheduler: 'workers', tools: { openviking: true } });
  assert.match(policy, /### Goals \(`goal`\)/);
  assert.match(policy, /goal_review/);
  assert.match(policy, /handoff_result/);
  assert.doesNotMatch(policy, /\/goal\b/);
});

test('external handoff enforces active-turn inbox_id binding, omits private summary, and survives startup order', async (t) => {
  const s = setup(t);
  const goal = await s.add(4);
  await s.finish({
    state: 'done', summary: 'prepared PR',
    goal: { complete: false, evidence: 'tests green', next: 'verify published PR' },
    handoff: { kind: 'external_action', target: 'https://github.com/org/repo/pull/1', action: 'publish draft PR', needs_approval: false },
  });
  const h = s.board.openHandoff(goal.id);
  assert.equal(s.board.current(goal.id).status, 'handing_off');
  assert.equal(h.status, 'dispatched');
  assert.ok(Number.isSafeInteger(h.inbox_id) && h.inbox_id >= 1);
  const receiptId = `goal-handoff:${h.id}:${h.inbox_id}`;
  const inboxRow = JSON.parse(s.db.prepare('SELECT item_json FROM inbox_pending WHERE id = ?').get(h.inbox_id).item_json);
  assert.equal(inboxRow.receiptId, receiptId);
  assert.match(inboxRow.text, new RegExp(`inbox_id=${h.inbox_id}`));

  // Fix #1: early restore({ wake: false }) reconciles before inbox consumption deletes the row.
  s.boot({ consumeInboxBeforeRestore: true });
  assert.equal(s.board.current(goal.id).status, 'handing_off');
  assert.equal(s.board.openHandoff(goal.id).status, 'dispatched');

  // Fix #2: wrong turn (no receipt) or wrong inbox_id is refused; valid turn returns minimal non-leaky metadata.
  await assert.rejects(
    () => s.routerGoal({ action: 'handoff_result', goal_id: goal.id, handoff_id: h.id, inbox_id: h.inbox_id, revision: s.board.current(goal.id).revision, outcome: 'claimed' }),
    { code: 'owner_required' },
  );
  s.setActiveReceipts(receiptId);
  await assert.rejects(
    () => s.routerGoal({ action: 'handoff_result', goal_id: goal.id, handoff_id: h.id, inbox_id: h.inbox_id + 99, revision: s.board.current(goal.id).revision, outcome: 'claimed' }),
    { code: 'owner_required' },
  );
  assert.throws(
    () => s.board.settleHandoff({ id: goal.id, handoffId: h.id, inboxId: h.inbox_id + 99, revision: s.board.current(goal.id).revision, outcome: 'claimed' }),
    { code: 'goal_stale' },
  );
  const claimed = await s.routerGoal({ action: 'handoff_result', goal_id: goal.id, handoff_id: h.id, inbox_id: h.inbox_id, revision: s.board.current(goal.id).revision, outcome: 'claimed' });
  assert.equal(claimed.data.handoff_status, 'executing');
  assert.equal(claimed.data.title, undefined);
  assert.equal(claimed.data.objective, undefined);
  assert.equal(claimed.data.next, undefined);
  assert.equal(claimed.data.progress, undefined);
  assert.doesNotMatch(claimed.text, /发布并验证|verify published PR/);

  const doneRes = await s.routerGoal({ action: 'handoff_result', goal_id: goal.id, handoff_id: h.id, inbox_id: h.inbox_id, revision: s.board.current(goal.id).revision, outcome: 'succeeded', detail: 'published' });
  assert.equal(doneRes.data.status, 'active');
  await settle();
  assert.equal(s.turns.length, 2);
});

test('restart handoff notifies owner via Core outbox and only auto-succeeds for clean self restart', async (t) => {
  const s = setup(t);
  const gSelf = await s.add(4);
  await s.finish({
    state: 'done', summary: 'ready to restart',
    goal: { complete: false, evidence: 'config valid', next: 'verify after reboot' },
    handoff: { kind: 'restart', target: 'primary', action: 'restart instance', needs_approval: false },
  });
  const hSelf = s.board.openHandoff(gSelf.id);
  const noticesBefore = s.notices.length;
  s.setActiveReceipts(`goal-handoff:${hSelf.id}:${hSelf.inbox_id}`);
  const r1 = await s.routerGoal({ action: 'handoff_result', goal_id: gSelf.id, handoff_id: hSelf.id, inbox_id: hSelf.inbox_id, revision: s.board.current(gSelf.id).revision, outcome: 'restarting' });
  assert.equal(r1.data.notified, true);
  assert.equal(s.notices.length, noticesBefore + 1);
  // Clean shutdown + same instance -> auto-succeeded for verification.
  s.boot({ stopPrevious: true });
  await settle();
  assert.equal(s.board.current(gSelf.id).status, 'active');
  assert.equal(s.turns.length, 2);

  // Unexpected crash (stop() never ran) on self restart -> blocked, never falsely succeeded.
  const sCrash = setup(t);
  const gCrash = await sCrash.add(4);
  await sCrash.finish({
    state: 'done', summary: 'ready',
    goal: { complete: false, evidence: 'ok', next: 'verify' },
    handoff: { kind: 'restart', target: 'ovsa-primary', action: 'restart instance', needs_approval: false },
  });
  const hCrash = sCrash.board.openHandoff(gCrash.id);
  sCrash.setActiveReceipts(`goal-handoff:${hCrash.id}:${hCrash.inbox_id}`);
  await sCrash.routerGoal({ action: 'handoff_result', goal_id: gCrash.id, handoff_id: hCrash.id, inbox_id: hCrash.inbox_id, revision: sCrash.board.current(gCrash.id).revision, outcome: 'restarting' });
  sCrash.boot({ stopPrevious: false });
  assert.equal(sCrash.board.current(gCrash.id).status, 'blocked');

  // External target restart across clean reboot -> blocked, never falsely succeeded.
  const sExt = setup(t);
  const gExt = await sExt.add(4);
  await sExt.finish({
    state: 'done', summary: 'ready',
    goal: { complete: false, evidence: 'ok', next: 'verify' },
    handoff: { kind: 'restart', target: 'primary-staging', action: 'restart external service', needs_approval: false },
  });
  const hExt = sExt.board.openHandoff(gExt.id);
  sExt.setActiveReceipts(`goal-handoff:${hExt.id}:${hExt.inbox_id}`);
  await sExt.routerGoal({ action: 'handoff_result', goal_id: gExt.id, handoff_id: hExt.id, inbox_id: hExt.inbox_id, revision: sExt.board.current(gExt.id).revision, outcome: 'restarting' });
  sExt.boot({ stopPrevious: true });
  assert.equal(sExt.board.current(gExt.id).status, 'blocked');
});

test('backlog states (open/proposed), approve, start, and dismissal work without starting early', async (t) => {
  const s = setup(t);
  const r1 = s.inbound({ content: '先记进待办' });
  const open = await s.routerGoal({ action: 'create', status: 'open', objective: '梳理文档链接', rounds: 2, decision_id: r1.event_id });
  await settle();
  assert.equal(open.data.goal.status, 'open');
  assert.equal(s.turns.length, 0);

  const r2 = s.inbound({ messageId: 'om_prop_1', content: '提议一个目标' });
  const proposed = await s.routerGoal({ action: 'propose', objective: '补全回归用例', rationale: '对齐稳定交付愿景', rounds: 3, decision_id: r2.event_id });
  await settle();
  assert.equal(proposed.data.goal.status, 'proposed');
  assert.equal(proposed.data.goal.rationale, '对齐稳定交付愿景');
  assert.equal(s.turns.length, 0);

  const r3 = s.inbound({ messageId: 'om_app_1', content: '收入待办' });
  const approved = await s.routerGoal({ action: 'approve', goal_id: proposed.data.goal.id, revision: proposed.data.goal.revision, decision_id: r3.event_id });
  assert.equal(approved.data.goal.status, 'open');
  assert.equal(s.turns.length, 0);

  const r4 = s.inbound({ messageId: 'om_start_1', content: '开跑' });
  const started = await s.routerGoal({ action: 'start', goal_id: approved.data.goal.id, revision: approved.data.goal.revision, decision_id: r4.event_id });
  await settle();
  assert.equal(started.data.goal.status, 'active');
  assert.equal(s.turns.length, 1);
  assert.match(s.board.hintFor({ chatType: 'p2p' }, { owner: true }), /\[open rev=/);
});

test('goal_review timer may only list/get/propose up to 5 candidates while ordinary timers are denied', async (t) => {
  const s = setup(t);
  const timers = new TimerRepository(s.db);
  const attachTimer = (id, { purpose = null, mode = 'owner' } = {}) => {
    const occurrenceId = `${id}:1`;
    const envelope = {
      protocol_version: '0.2', type: 'EVENT', connector: 'timer', instance: 'timer',
      id: `timer:${occurrenceId}`, kind: 'reminder.due', occurred_at: Date.now(),
      subject: { type: 'timer', id }, actor: null,
      content: { title: 'review', text: 'review goals', attachments: [] },
      conversation: null, message: null, reply_route: null,
      data: { timer: { id, occurrence_id: occurrenceId, delivery: { mode }, ...(purpose ? { purpose } : {}) } },
    };
    const event = normalizeEvent(envelope);
    s.db.prepare(`INSERT INTO timer_occurrence_checks(occurrence_id, event_id, status, attempt, next_check_at_ms, event_json)
      VALUES (?, ?, 'pending', 1, ?, ?)`).run(occurrenceId, event.eventId, Date.now() + 60_000, JSON.stringify(envelope));
    const row = s.store.ingest(event).inbound;
    s.setCurrentInput(row.seq);
    return { ...row, event_id: event.eventId };
  };
  s.service.timers = timers;
  const ordinary = attachTimer('tm_ord', { purpose: null, mode: 'owner' });
  await assert.rejects(() => s.routerGoal({ action: 'list', decision_id: ordinary.event_id }), { code: 'owner_required' });
  const chatReview = attachTimer('tm_chat', { purpose: 'goal_review', mode: 'chat' });
  await assert.rejects(() => s.routerGoal({ action: 'propose', objective: 'bad', decision_id: chatReview.event_id }), { code: 'owner_required' });

  const review = attachTimer('tm_rev', { purpose: 'goal_review', mode: 'owner' });
  assert.equal((await s.routerGoal({ action: 'list', decision_id: review.event_id })).data.goals.length, 0);
  let last;
  for (let i = 1; i <= 5; i++) {
    last = await s.routerGoal({ action: 'propose', objective: `候选目标 ${i}`, rationale: 'vision', decision_id: review.event_id });
  }
  await assert.rejects(() => s.routerGoal({ action: 'propose', objective: '候选目标 6', decision_id: review.event_id }), { code: 'goal_proposal_limit' });
  await assert.rejects(() => s.routerGoal({ action: 'start', goal_id: last.data.goal.id, revision: last.data.goal.revision, decision_id: review.event_id }), { code: 'owner_required' });
});

test('workdir creation failure blocks only the affected goal', async (t) => {
  const s = setup(t);
  const collides = path.join(s.workspace, 'tasks', 't1');
  fs.mkdirSync(path.dirname(collides), { recursive: true });
  fs.writeFileSync(collides, 'blocking file');
  const g1 = await s.add(3);
  await settle();
  assert.equal(s.board.current(g1.id).status, 'blocked');
  const g2 = await s.add(3);
  await settle();
  assert.equal(s.board.current(g2.id).status, 'active');
  assert.equal(s.turns.length, 1);
});
