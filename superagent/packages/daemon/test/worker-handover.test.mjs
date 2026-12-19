// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';
import { recentTranscript } from '../src/worker-transcript.mjs';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

// Sessions as each runtime writes them.
const CODEX_SESSION = [
  { type: 'session_meta', payload: { id: 'th-1' } },
  { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '## Worker policy' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/w</cwd>' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[task t1] slugify PR\nImplement slugify and open a PR' }] } },
  { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'opaque' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will clone the repo first.' }] } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git clone repo"}' } },
  { type: 'response_item', payload: { type: 'function_call_output', output: 'Cloning into repo... (long output)' } },
  { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/slugify.js' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Implemented slugify; tests pass. Pushing the branch next.' }] } },
];

function writeSession(dir, name, events) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, jsonl(events));
  return file;
}

describe('recentTranscript', () => {
  it('reads TraeX history appends in order and renders each item once across event representations', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traex-transcript-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const items = CODEX_SESSION.filter((event) => event.type === 'response_item').map((event) => event.payload);
    const expected = recentTranscript(writeSession(dir, 'codex.jsonl', CODEX_SESSION), 'codex');
    const legacy = writeSession(dir, 'legacy.jsonl', CODEX_SESSION);
    assert.deepEqual(recentTranscript(legacy, 'traex'), expected);
    const file = writeSession(dir, 'native.jsonl', [
      { type: 'history_mutation', payload: { operation: 'append', items: items.slice(0, 5) } },
      { type: 'event_msg', payload: { type: 'item_completed', item: items[4] } },
      { type: 'history_mutation', payload: { operation: 'replace', items } },
      { type: 'history_mutation', payload: { operation: 'append', items: items.slice(5) } },
    ]);
    assert.deepEqual(recentTranscript(file, 'traex'), expected);
  });

  it('reads the last messages of a Codex, Pi or Claude Code session: inputs, words and one line per tool call', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.deepEqual(recentTranscript(writeSession(dir, 'codex.jsonl', CODEX_SESSION), 'codex'), [
      { role: 'input', text: '[task t1] slugify PR (…)' },
      { role: 'worker', text: 'I will clone the repo first.' },
      { role: 'tool', text: 'exec_command {"cmd":"git clone repo"}\napply_patch *** Begin Patch *** Update File: src/slugify.js' },
      { role: 'worker', text: 'Implemented slugify; tests pass. Pushing the branch next.' },
    ]);
    const pi = writeSession(dir, 'pi.jsonl', [
      { type: 'session', id: 's1' },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '[task t2] check the docs' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Reading.' },
        { type: 'toolCall', name: 'bash', arguments: { command: 'ls docs' } }] } },
      { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'a.md b.md' }] } },
    ]);
    assert.deepEqual(recentTranscript(pi, 'pi'), [
      { role: 'input', text: '[task t2] check the docs' },
      { role: 'worker', text: 'Reading.' },
      { role: 'tool', text: 'bash {"command":"ls docs"}' },
    ]);
    const claude = writeSession(dir, 'claude.jsonl', [
      { type: 'user', message: { role: 'user', content: '[task t3] fix the bug' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '1 failing' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'One test fails; fixing it.' }] } },
    ]);
    assert.deepEqual(recentTranscript(claude, 'claude'), [
      { role: 'input', text: '[task t3] fix the bug' },
      { role: 'tool', text: 'Bash {"command":"npm test"}' },
      { role: 'worker', text: 'One test fails; fixing it.' },
    ]);
    assert.deepEqual(recentTranscript(claude, 'qoder'), recentTranscript(claude, 'claude'));
    // Bounded: the last entries, each clipped, runs of calls cut to their last four.
    const long = writeSession(dir, 'long.jsonl', [
      ...Array.from({ length: 12 }, (_, index) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: `step ${index} ${'x'.repeat(2_000)}` }] } })),
      { type: 'message', message: { role: 'assistant', content: Array.from({ length: 7 }, (_, index) => ({ type: 'toolCall', name: 'read', arguments: { path: `f${index}` } })) } },
    ]);
    const entries = recentTranscript(long, 'pi');
    assert.ok(entries.length <= 8);
    assert.ok(entries.reduce((n, entry) => n + entry.text.length, 0) <= 6_000 + 1_300);
    assert.match(entries.at(-1).text, /^\(3 earlier calls\)\nread \{"path":"f3"\}/);
    assert.ok(entries.every((entry) => entry.role !== 'worker' || entry.text.length <= 1_201));
    assert.deepEqual(recentTranscript(path.join(dir, 'missing.jsonl'), 'pi'), []);
    assert.deepEqual(recentTranscript(pi, 'dsh'), []);
    const agy = writeSession(dir, 'transcript_full.jsonl', [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '[task t244] export frontend\nmore details' },
      { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', thinking: 'internal', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }] },
      { step_index: 3, type: 'GENERIC', source: 'MODEL', content: 'tool result ignored' },
      { step_index: 4, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'system notice ignored' },
      { step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Checked git status; creating the PR now.' },
    ]);
    assert.deepEqual(recentTranscript(agy, 'agy'), [
      { role: 'input', text: '[task t244] export frontend (…)' },
      { role: 'tool', text: 'run_command {"CommandLine":"git status"}' },
      { role: 'worker', text: 'Checked git status; creating the PR now.' },
    ]);
  });
});

// A worker that finishes when the test says so; the session it "ran" in is a
// file the test wrote, found the way the real executor finds it.
function fakeExecutor(sessions) {
  const turns = [];
  return {
    turns,
    supports: (runtime) => ['pi', 'codex', 'traex', 'claude'].includes(runtime),
    transcriptFile: (runtime, taskId, sessionId) => sessions.get(`${runtime}:${sessionId}`) ?? null,
    start({ task, prompt, onSession }) {
      let finish;
      const turn = { task, prompt, onSession };
      turn.done = new Promise((resolve) => { finish = resolve; });
      turn.finish = (result = { text: '' }) => finish(result);
      turns.push(turn);
      return { done: turn.done, stop: () => finish({ text: '', error: 'stopped' }) };
    },
  };
}

let seq = 0;
function row(fields = {}) {
  seq += 1;
  return { seq, event_id: `e${seq}`, connector_instance: 'lark', source: 'lark', scope_key: 'lark:oc_a:', chat_id: 'oc_a',
    thread_id: null, message_id: `om_${seq}`, chat_type: 'p2p', sender_id: 'ou_owner', content: `line ${seq}`, ...fields };
}

function setup(t, { router = { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium' }, config = { fallbackRuntime: 'pi' }, available = () => true } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, message_id TEXT);
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, inbound_seq INTEGER, remote_message_id TEXT);`);
  const sessions = new Map();
  const executor = fakeExecutor(sessions);
  const relayed = [];
  const activities = [];
  const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const publish = inbox.publish.bind(inbox);
  inbox.publish = (entry) => { relayed.push(entry.item); publish(entry); };
  const map = new Map();
  const store = { getSetting: (key) => map.get(key) ?? null, setSetting: (key, value) => map.set(key, String(value)) };
  const clock = { now: 1_000_000 };
  const settings = new WorkerSettings({ store, config, router: () => router, now: () => clock.now, available });
  const tasks = new TaskManager({
    db, config: { workspace }, executor, inbox, runtimes: settings, now: () => clock.now,
    lineFor: (input) => `[chat=${input.chat_id} message_id=${input.message_id} event=${input.event_id}] ${input.content}`,
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
  });
  t.after(() => { tasks.shutdown(); inbox.stop(); });
  const create = (content, title = 'slugify PR') => tasks.create({ rows: [row({ content })], title, requester: 'weihan', runtime: settings.forNewWork() });
  return { db, tasks, executor, settings, sessions, relayed, activities, workspace, clock, create };
}

describe('worker runtime handover', () => {
  it('starts a task on the workers\' runtime, model and effort, and keeps them while it works', async (t) => {
    const { tasks, executor, settings, create } = setup(t);
    settings.setRuntime('pi');
    settings.setModel('pi', 'volcengine-ark/ep-1');
    create('实现 slugify 并开个 PR');
    assert.deepEqual(['runtime', 'model', 'effort'].map((key) => tasks.get('t1')[key]), ['pi', 'volcengine-ark/ep-1', '']);
    // Workers move to codex while t1 works: its next turn stays on pi.
    settings.setRuntime('codex');
    tasks.route('t1', [row({ content: '函数名叫 toSlug' })], 'owner');
    executor.turns[0].finish({ text: '' });
    await settle();
    assert.equal(executor.turns.length, 2);
    assert.equal(executor.turns[1].task.runtime, 'pi');
    assert.equal(executor.turns[1].task.model, 'volcengine-ark/ep-1');
    assert.doesNotMatch(executor.turns[1].prompt, /\[handover\]/);
    assert.equal(tasks.handovers('t1').length, 0);
  });

  it('keeps what task_create asked for a task through its moves: the asked runtime, its model, and an effort where the runtime has it', async (t) => {
    const { tasks, executor, settings, activities, relayed } = setup(t);
    // Workers run on codex (the router's, gpt-5.6-sol), with pi as their fallback.
    const picked = () => ['runtime', 'model', 'effort', 'asked_runtime', 'asked_model'].map((key) => tasks.get('t1')[key]);
    const finish = async (session) => {
      tasks.report('t1', { state: 'done', draft: 'done' });
      executor.turns.at(-1).finish({ text: '', nativeSession: session });
      await settle();
    };
    tasks.create({ rows: [row({ content: '用 claude 的 opus 重构' })], title: '重构', requester: 'weihan', askedRuntime: 'claude', model: 'opus', effort: 'max' });
    assert.deepEqual(picked(), ['claude', 'opus', 'max', 'claude', 'opus']);
    assert.equal(tasks.get('t1').asked_model_runtime, 'claude');
    assert.equal(tasks.movedFrom(tasks.get('t1')), null);
    await finish('s-1');
    assert.doesNotMatch(relayed.at(-1).text, /^worker:/m, 'a worker that runs as asked says nothing of it');

    // A round that starts a fresh session stays on the asked runtime, not the workers' codex.
    executor.sessionState = () => 'large';
    tasks.route('t1', [row({ content: '再加个测试' })], 'owner', { requester: 'weihan' });
    assert.deepEqual([tasks.get('t1').native_session, ...picked()], [null, 'claude', 'opus', 'max', 'claude', 'opus']);
    assert.equal(tasks.handovers('t1').length, 0);
    await finish('s-2');

    // claude is out of quota: the next fresh session goes where a task leaving
    // it goes (the workers' codex), on codex's model with the asked effort,
    // and keeps the asked model for claude. The report tells the router.
    settings.markUnavailable('claude', 'usage limit');
    tasks.route('t1', [row({ content: '再改个名' })], 'owner', { requester: 'weihan' });
    assert.deepEqual(picked(), ['codex', 'gpt-5.6-sol', 'max', 'claude', 'opus']);
    assert.equal(tasks.movedFrom(tasks.get('t1')), 'claude');
    await finish('s-3');
    assert.match(relayed.at(-1).text, /^worker: ran on codex \(model gpt-5\.6-sol, effort max\), not as asked: claude cannot serve now \(its quota or usage limit is used up\); model opus is one of claude\. Say so when you relay this\.$/m);

    // claude serves again: the next fresh session is back on it, on the asked model.
    settings.clearUnavailable('claude');
    tasks.route('t1', [row({ content: '最后一处' })], 'owner', { requester: 'weihan' });
    assert.deepEqual(picked(), ['claude', 'opus', 'max', 'claude', 'opus']);
    assert.equal(tasks.movedFrom(tasks.get('t1')), null);

    // Asked onto a runtime that is out when the task is created: it lands where
    // a task leaving that runtime would (the workers' own first, then the
    // fallback), at once and recorded as a switch, whether or not a slot is free.
    settings.markUnavailable('claude', 'usage limit');
    const t2 = tasks.create({ rows: [row({ content: '用 claude 查一下' })], title: '查一下', requester: 'weihan', askedRuntime: 'claude', model: 'opus' });
    assert.deepEqual(['runtime', 'model', 'asked_runtime', 'asked_model'].map((key) => t2[key]), ['codex', 'gpt-5.6-sol', 'claude', 'opus']);
    assert.equal(tasks.movedFrom(t2), 'claude');
    assert.ok(activities.some((activity) => activity.kind === 'task.runtime_switched' && /^t2 claude → codex \(exhausted\): usage limit/.test(activity.summary)));
    assert.equal(tasks.workerLine(t2), 'on codex (model gpt-5.6-sol, effort medium), not as asked: claude cannot serve now (its quota or usage limit is used up); model opus is one of claude');
    settings.markUnavailable('codex', 'quota');
    const t3 = tasks.create({ rows: [row({ content: '用 claude 再查' })], title: '再查', requester: 'weihan', askedRuntime: 'claude' });
    assert.deepEqual([t3.runtime, t3.asked_runtime, tasks.movedFrom(t3)], ['pi', 'claude', 'claude']);
  });

  it('runs a turn again on the workers\' setting when the CLI refuses an asked model or effort, and tells the router', async (t) => {
    const { tasks, executor, settings, activities, relayed } = setup(t);
    // Claude Code does not know the asked model: the turn runs again at once
    // on claude's own model, keeping the asked effort.
    tasks.create({ rows: [row({ content: '用 claude-opus-9 跑' })], title: '跑一下', requester: 'weihan', askedRuntime: 'claude', model: 'claude-opus-9', effort: 'max' });
    assert.deepEqual([executor.turns[0].task.model, executor.turns[0].task.effort], ['claude-opus-9', 'max']);
    executor.turns[0].finish({ text: '', error: 'There\'s an issue with the selected model (claude-opus-9). It may not exist or you may not have access to it. Run --model to pick a different model.' });
    await settle();
    assert.equal(executor.turns.length, 2);
    assert.deepEqual(['runtime', 'model', 'effort'].map((key) => executor.turns[1].task[key]), ['claude', '', 'max']);
    assert.deepEqual(['asked_model', 'asked_effort'].map((key) => tasks.get('t1')[key]), [null, 'max']);
    assert.deepEqual(tasks.facts(tasks.get('t1')).refused.map(({ what, value, runtime, round }) => [what, value, runtime, round]), [['model', 'claude-opus-9', 'claude', 1]]);
    assert.ok(activities.some((activity) => activity.kind === 'task.asked_refused' && /^t1 claude refused model claude-opus-9: There's an issue/.test(activity.summary)));
    const failed = activities.find(activity => activity.kind === 'task.turn_completed' && activity.status === 'failed');
    assert.deepEqual([failed.metadata.task, failed.metadata.round, failed.metadata.runtime], ['t1', 1, 'claude']);
    tasks.report('t1', { state: 'done', draft: 'done' });
    executor.turns[1].finish({ text: '' });
    await settle();
    assert.match(relayed.at(-1).text, /^worker: ran on claude \(its default model, effort max\), not as asked: claude refused model claude-opus-9 \("There's an issue with the selected model \(claude-opus-9\)\./m);

    // The model has no such effort (Codex relays the API's refusal): again on
    // the workers' effort for codex, keeping the asked model.
    tasks.create({ rows: [row({ content: '用 gpt-6-astra minimal' })], title: '再跑', requester: 'weihan', askedRuntime: 'codex', model: 'gpt-6-astra', effort: 'minimal' });
    executor.turns[2].finish({ text: '', error: '{"type":"error","error":{"message":"Unsupported value: \'minimal\' is not supported with the \'gpt-6-astra\' model. Supported values are: \'low\', \'medium\', \'high\', \'xhigh\', and \'max\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}' });
    await settle();
    assert.deepEqual(['model', 'effort'].map((key) => executor.turns[3].task[key]), ['gpt-6-astra', 'medium']);
    assert.deepEqual(['asked_model', 'asked_effort'].map((key) => tasks.get('t2')[key]), ['gpt-6-astra', null]);

    // A model the workers' own settings name is not task_create's to drop:
    // the failure is reported as before, with no second turn.
    settings.setModel('pi', 'bad-model');
    settings.setRuntime('pi');
    tasks.create({ rows: [row({ content: '普通任务' })], title: '普通', requester: 'weihan', runtime: settings.forNewWork() });
    executor.turns[4].finish({ text: '', error: 'There\'s an issue with the selected model (bad-model). It may not exist or you may not have access to it.' });
    await settle();
    assert.equal(executor.turns.length, 5);
    assert.equal(tasks.get('t3').status, 'failed');
  });

  it('goes on in a reopened task\'s session where it is, and moves only a round whose session cannot go on', async (t) => {
    const router = { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium' };
    const { tasks, executor, settings, sessions, workspace, create, activities } = setup(t, { router });
    create('实现 slugify 并开个 PR');
    const file = writeSession(workspace, 'rollout-th-1.jsonl', CODEX_SESSION);
    sessions.set('codex:th-1', file);
    tasks.report('t1', { state: 'done', draft: 'PR https://github.com/x/pull/1' });
    executor.turns[0].finish({ text: '', nativeSession: 'th-1' });
    await settle();

    // Workers are set to pi and the router moves to claude: round 2 still goes
    // on in its codex session, on its model.
    settings.setRuntime('pi');
    Object.assign(router, { runtime: 'claude', model: 'sonnet' });
    tasks.route('t1', [row({ content: '把函数改名叫 toSlug' })], 'owner', { requester: 'weihan' });
    assert.deepEqual(['runtime', 'native_session', 'model'].map((key) => tasks.get('t1')[key]), ['codex', 'th-1', 'gpt-5.6-sol']);
    assert.doesNotMatch(executor.turns[1].prompt, /\[handover\]/);
    executor.turns[1].finish({ text: 'renamed', nativeSession: 'th-1' });
    await settle();

    // Its session grew too large to go on: round 3 starts afresh on pi, from a handover.
    executor.sessionState = () => 'large';
    tasks.route('t1', [row({ content: '再加个测试' })], 'owner', { requester: 'weihan' });
    const task = tasks.get('t1');
    assert.deepEqual([task.round, task.runtime, task.native_session, task.model], [3, 'pi', null, '']);
    assert.equal(tasks.roundOf(task).session_state, 'switched');
    assert.deepEqual(tasks.handovers('t1').map((row) => [row.reason, row.from_runtime, row.from_model, row.from_session, row.transcript, row.to_runtime]),
      [['round', 'codex', 'gpt-5.6-sol', 'th-1', file, 'pi']]);
    const { prompt } = executor.turns[2];
    assert.match(prompt, /^\[handover\] You take this task over from a worker that ran on codex \(gpt-5\.6-sol\)\. This round runs on pi/);
    assert.match(prompt, /\n\| \[worker\] Implemented slugify; tests pass\. Pushing the branch next\.\n/);
    assert.ok(prompt.includes(`Its whole session, if you need more of it: ${file} (Codex rollout JSONL`));
    assert.match(prompt, /The task record follows\.\n\[task t1\] slugify PR\n/);
    assert.ok(activities.some((entry) => entry.kind === 'task.runtime_switched' && /t1 codex → pi \(round\)/.test(entry.summary)));

    // Once a turn on pi completes, the session carries on and later briefs no longer carry the handover.
    executor.sessionState = undefined;
    executor.turns[2].finish({ text: '' });
    await settle();
    assert.ok(tasks.handovers('t1')[0].taken_at_ms);
    tasks.route('t1', [row({ content: '再改个名' })], 'owner');
    assert.doesNotMatch(executor.turns[3].prompt, /\[handover\]/);
    assert.equal(executor.turns[3].task.runtime, 'pi');
  });

  it('moves a working task off a runtime whose quota ran out, at once, and sends new work past it', async (t) => {
    const { tasks, executor, settings, sessions, workspace, create, relayed } = setup(t);
    create('实现 slugify 并开个 PR');
    sessions.set('codex:th-1', writeSession(workspace, 'rollout-th-1.jsonl', CODEX_SESSION));
    executor.turns[0].finish({ text: '', nativeSession: 'th-1', error: "You've hit your usage limit. Try again at 3:05 PM.", transient: true });
    await settle();
    // No retry on codex: the next turn runs on pi, from the handover.
    assert.equal(executor.turns.length, 2);
    assert.equal(executor.turns[1].task.runtime, 'pi');
    assert.equal(relayed.length, 0, 'nothing reported: the task goes on');
    assert.match(executor.turns[1].prompt, /^\[handover\] You take this task over from a worker that ran on codex \(gpt-5\.6-sol\)\. codex cannot serve any more for now: its quota or usage limit is used up/);
    assert.deepEqual(tasks.handovers('t1').map((row) => [row.reason, row.from_session]), [['exhausted', 'th-1']]);
    assert.ok(settings.unavailable('codex'));
    // New work starts on pi while codex is out.
    create('另一个任务', 'other');
    assert.equal(tasks.get('t2').runtime, 'pi');
    // The task finishes on pi.
    tasks.report('t1', { state: 'done', draft: 'PR opened' });
    executor.turns[1].finish({ text: '' });
    await settle();
    assert.equal(tasks.get('t1').status, 'done');
    assert.match(relayed[0].text, /state=done/);
  });

  it('moves a task queued on a runtime that ran out before its turn, with a handover only when it has worked', async (t) => {
    const { tasks, executor, settings, create } = setup(t);
    // Three slots busy, so t4 waits in the queue on codex.
    for (const name of ['a', 'b', 'c', 'd']) create(name, name);
    assert.equal(tasks.get('t4').status, 'queued');
    settings.markUnavailable('codex', 'usage limit');
    executor.turns[0].finish({ text: '' });
    await settle();
    assert.equal(executor.turns[3].task.id, 't4');
    assert.equal(executor.turns[3].task.runtime, 'pi');
    assert.equal(tasks.handovers('t4').length, 0, 'it had not worked: nothing to hand over');
    assert.doesNotMatch(executor.turns[3].prompt, /\[handover\]/);
  });

  it('retries a passing failure on its runtime first, then moves the task', async (t) => {
    const { tasks, executor, create } = setup(t);
    create('A');
    // Not one the CLI calls transient, but recoverable all the same.
    const error = 'stream disconnected before completion: network error';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      executor.turns.at(-1).finish({ text: '', error, transient: false, nativeSession: 'th-1' });
      await settle();
    }
    assert.deepEqual(executor.turns.map((turn) => turn.task.runtime), ['codex', 'codex', 'codex', 'pi']);
    assert.deepEqual(tasks.handovers('t1').map((row) => row.reason), ['failing']);
    assert.match(executor.turns[3].prompt, /Its turns kept failing on codex/);
  });

  it('keeps the original failure when the configured backup is missing here', async (t) => {
    const { tasks, executor, settings, create, relayed } = setup(t, { available: (id) => id !== 'pi' });
    create('A');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      executor.turns.at(-1).finish({ error: 'ECONNRESET' });
      await settle();
    }
    assert.equal(tasks.get('t1').runtime, 'codex');
    assert.equal(tasks.get('t1').status, 'failed');
    assert.deepEqual(tasks.handovers('t1'), []);
    assert.match(relayed[0].text, /ECONNRESET/);
    settings.markUnavailable('codex', 'quota');
    assert.equal(settings.forNewWork(), 'codex');
  });

  it('returns a failed handover to its source when the backup disappears after selection', async (t) => {
    const { tasks, executor, settings, create, relayed } = setup(t);
    create('A');
    executor.turns[0].finish({ error: 'usage limit reached', nativeSession: 'th-1' });
    await settle();
    assert.equal(executor.turns[1].task.runtime, 'pi');
    executor.turns[1].finish({ error: 'spawn pi ENOENT', runtimeUnavailable: true });
    await settle();
    const task = tasks.get('t1');
    assert.equal(task.status, 'failed');
    assert.equal(task.runtime, 'codex');
    assert.equal(task.model, 'gpt-5.6-sol');
    assert.equal(task.effort, 'medium');
    assert.equal(task.last_session, 'th-1');
    assert.equal(task.native_session, null);
    assert.equal(tasks.handovers('t1')[0].taken_at_ms, null);
    assert.match(relayed[0].text, /usage limit reached/);
    assert.match(relayed[0].text, /spawn pi ENOENT/);
    assert.ok(settings.unavailable('pi'));
  });

  it('reports the failure as before when there is nowhere to go', async (t) => {
    const { tasks, executor, settings, create, relayed } = setup(t);
    create('A');
    // pi is out too: nowhere to go.
    settings.markUnavailable('pi', 'quota');
    executor.turns[0].finish({ text: '', error: 'Claude AI usage limit reached|1763600400' });
    await settle();
    assert.equal(executor.turns.length, 1);
    assert.equal(tasks.get('t1').status, 'failed');
    assert.match(relayed[0].text, /state=failed/);
    assert.ok(settings.unavailable('codex'));
  });

  it('lets a report filed before the quota ran out stand, and only marks the runtime out', async (t) => {
    const { tasks, executor, settings, create, relayed } = setup(t);
    create('A');
    tasks.report('t1', { state: 'done', draft: 'answer' });
    executor.turns[0].finish({ text: '', error: 'usage limit reached' });
    await settle();
    assert.equal(tasks.get('t1').status, 'done');
    assert.equal(tasks.handovers('t1').length, 0);
    assert.match(relayed[0].text, /state=done/);
    assert.ok(settings.unavailable('codex'));
  });

  it('does not move one round back and forth between failing runtimes', async (t) => {
    const { tasks, executor, create } = setup(t);
    create('A');
    const fail = () => ({ text: '', error: 'upstream overloaded', transient: true });
    // codex: three attempts, then pi; pi: three, then codex; codex: three, then it fails.
    for (let attempt = 0; attempt < 9; attempt += 1) {
      executor.turns.at(-1).finish(fail());
      await settle();
    }
    assert.deepEqual(tasks.handovers('t1').map((row) => `${row.from_runtime}→${row.to_runtime}`), ['codex→pi', 'pi→codex']);
    assert.equal(tasks.get('t1').status, 'failed');
    assert.equal(executor.turns.length, 9);
  });

  it('persists last_session mid-turn via onSession without prematurely setting native_session', async (t) => {
    const { tasks, executor, create } = setup(t);
    create('live session visibility');
    const turn = executor.turns[0];
    assert.equal(tasks.get('t1').native_session, null);
    assert.equal(tasks.get('t1').last_session, null);
    turn.onSession('conv-live-123');
    assert.equal(tasks.get('t1').last_session, 'conv-live-123');
    assert.equal(tasks.get('t1').native_session, null);
    turn.finish({ text: 'done', nativeSession: 'conv-live-123' });
    await settle();
    assert.equal(tasks.get('t1').native_session, 'conv-live-123');
    assert.equal(tasks.get('t1').last_session, 'conv-live-123');
  });
});
