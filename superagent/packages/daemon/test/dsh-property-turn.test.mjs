// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the truncation signal across the runtime and the task
// layer (SPEC §5.5): a cut-short answer is a *successful* turn that says it was
// truncated; a failed or cancelled turn is never marked truncated; and a final
// report filed before the cut stands complete. No CLI process runs: the engine
// drives a scripted driver, and the task layer uses an in-memory database.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeProcessTransport, SessionRuntime } from '../src/runtime/engine.mjs';
import { Telemetry } from '../src/runtime/telemetry.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { FakeChild, scriptDriver } from './helpers/scripted-driver.mjs';
import { checkProperty, dropOne } from './fixtures/dsh-property-gen.mjs';

const config = {
  workspace: '/tmp/dsh-property-engine-workspace',
  dataDir: '/tmp/dsh-property-engine-data',
  profile: 'test-profile',
  connectors: ['lark'],
  actionSocketPath: '/tmp/dsh-property-engine-data/actions.sock',
  sendTimeoutMs: 5_000,
  maxReplyChars: 1_000,
};

function makeStore() {
  const owns = (owner) => owner.runtime === store.cognition.runtime
    && owner.authorityToken === store.cognition.authorityToken
    && owner.epoch === store.cognition.epoch;
  const store = {
    cognition: { runtime: 'agy', epoch: 1, authorityToken: 'token-1' },
    published: { sessionId: null, policyHash: null, runtime: null, epoch: 0, syncedThroughSeq: 0, sessionReady: false },
    activities: [],
    getGlobalSession: () => store.published,
    publishOwnedSession({ sessionId, policyHash, acceptedThroughSeq, sessionReady, ...owner }) {
      if (!owns(owner)) return false;
      store.published = {
        sessionId, policyHash, runtime: owner.runtime, epoch: owner.epoch,
        syncedThroughSeq: acceptedThroughSeq, sessionReady,
      };
      return true;
    },
    advanceOwnedSessionAcceptance({ sessionId, acceptedThroughSeq, ...owner }) {
      if (!owns(owner) || sessionId !== store.published.sessionId) return false;
      store.published.syncedThroughSeq = Math.max(store.published.syncedThroughSeq, acceptedThroughSeq);
      return true;
    },
    markOwnedSessionUnresumable({ sessionId, ...owner }) {
      if (!owns(owner) || sessionId !== store.published.sessionId) return false;
      store.published.sessionReady = false;
      return true;
    },
    getSetting: () => null,
    recordActivity: (activity) => store.activities.push(activity),
    cognitionJournalBeforeInbound: (seq) => (seq === null ? 0 : seq - 1),
    cognitionJournalSeqForInbound: (seq) => seq,
    recentCognitionJournal: (epoch) => [{ seq: 0, epoch, kind: 'outbound', status: 'COMMITTED', atMs: 0, chatId: 'oc-old', actor: 'me', text: 'earlier line' }],
  };
  return store;
}

function newRuntime() {
  const env = { store: makeStore(), script: scriptDriver({ id: 'agy' }), children: [], succeeded: [], failed: [] };
  env.runtime = new SessionRuntime({ ...config }, env.store, { debug() {}, info() {}, warn() {}, error() {} }, {
    authorityToken: env.store.cognition.authorityToken,
    cognitionEpoch: env.store.cognition.epoch,
    onTurnSucceeded: (info) => env.succeeded.push(info),
    onTurnFailed: (info) => env.failed.push(info),
    spawn: () => {
      const child = new FakeChild();
      env.children.push(child);
      return child;
    },
    terminateProcessTree: (child, signal) => child.exit(signal === 'SIGKILL' ? 137 : 0, signal),
    startStabilityMs: 1,
    reconnectBaseMs: 1,
    reconnectCapMs: 4,
  }, env.script.createDriver);
  return env;
}

const VERDICTS = ['plain', 'truncated', 'failed', 'failedTruncated', 'cancelled', 'cancelledTruncated'];

test('property: a cut-short turn succeeds marked truncated, and no failure or cancel is', async () => {
  await checkProperty({
    name: 'engine truncation propagation',
    seed: 0x7e000000,
    runs: 24,
    gen: (rng) => {
      const turns = [];
      const length = rng.int(1, 4);
      for (let i = 0; i < length; i += 1) turns.push(rng.pick(VERDICTS));
      return { turns };
    },
    shrink: (input) => dropOne(input.turns).map((turns) => ({ turns })),
    async check({ turns }) {
      const env = newRuntime();
      try {
        const started = env.runtime.start();
        await (await env.script.next('connect')).resolve({ version: '1.2.3', steer: true });
        await (await env.script.next('open')).resolve({ sessionId: 'ses-1', model: '', effort: '', models: [] });
        await started;

        for (let index = 0; index < turns.length; index += 1) {
          const verdict = turns[index];
          const seq = index + 1;
          env.runtime.submit([{ text: `line ${seq}`, seq }]);
          const turn = await env.script.next('prompt');
          turn.turn.acknowledged();
          if (verdict === 'cancelled' || verdict === 'cancelledTruncated') {
            assert.equal(env.runtime.cancelTurn(), true);
            turn.turn.ended({ truncated: verdict === 'cancelledTruncated' });
          } else if (verdict === 'failed') {
            turn.turn.ended({ error: new Error('provider died') });
          } else if (verdict === 'failedTruncated') {
            turn.turn.ended({ error: new Error('provider died'), truncated: true });
          } else {
            turn.turn.ended({ truncated: verdict === 'truncated' });
          }
          const succeeded = env.succeeded.at(-1);
          const failed = env.failed.at(-1);
          const completed = env.store.activities.filter((activity) => activity.kind === 'agent.turn_completed').at(-1);
          const isSuccess = verdict === 'plain' || verdict === 'truncated';
          // Each turn reports exactly one of the two callbacks, naming its seq.
          const lastSucceeded = succeeded?.inboundSeqs?.at(-1) === seq ? succeeded : null;
          const lastFailed = failed?.inboundSeqs?.at(-1) === seq ? failed : null;
          if (isSuccess) {
            assert.equal(lastFailed, null, `turn ${index} succeeded`);
            assert.ok(lastSucceeded, `turn ${index} reported success`);
            assert.equal(Boolean(lastSucceeded.truncated), verdict === 'truncated',
              'a successful turn is marked truncated iff its verdict said so');
            assert.equal(completed.status, 'completed');
            assert.equal(completed.metadata.truncated, verdict === 'truncated' ? true : undefined,
              'the activity row carries the cut-short answer only for a real cut');
          } else {
            assert.equal(lastSucceeded, null, `turn ${index} did not succeed`);
            assert.ok(lastFailed, `turn ${index} reported failure`);
            assert.equal(completed.status, 'failed');
            assert.equal(completed.metadata.truncated, undefined,
              'a failed or cancelled turn is never marked truncated');
          }
        }
      } finally {
        await env.runtime.stop();
      }
    },
  });
});

// ---- task layer --------------------------------------------------------------

let rowSeq = 0;
function row(fields = {}) {
  rowSeq += 1;
  return {
    seq: rowSeq, event_id: `e${rowSeq}`, connector_instance: 'lark', source: 'lark',
    scope_key: `lark:${fields.chat_id ?? 'oc_a'}:${fields.thread_id ?? ''}`,
    chat_id: 'oc_a', thread_id: null, message_id: `om_${rowSeq}`, chat_type: 'group',
    sender_id: 'ou_alice', content: `line ${rowSeq}`, ...fields,
  };
}

function taskHarness(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-tasks-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, message_id TEXT);
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, inbound_seq INTEGER, remote_message_id TEXT);`);
  const turns = [];
  const executor = {
    start({ task, prompt, authority }) {
      let finish;
      const turn = { task, prompt, authority, done: new Promise((resolve) => { finish = resolve; }), finish };
      turns.push(turn);
      return { done: turn.done, stop: () => finish({ text: '', error: 'stopped' }) };
    },
  };
  const relayed = [];
  const activities = [];
  const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const publish = inbox.publish.bind(inbox);
  inbox.publish = (entry) => { relayed.push({ item: entry.item, meta: entry.meta }); publish(entry); };
  const tasks = new TaskManager({
    db, config: { workspace }, executor, inbox,
    lineFor: (input) => `[chat=${input.chat_id} message_id=${input.message_id} event=${input.event_id}] ${input.content}`,
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
  });
  t.after(() => { tasks.shutdown(); inbox.stop(); });
  return { db, tasks, executor, inbox, relayed, activities, turns, workspace };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// The report the worker filed mid-turn (or null), and the turn's outcome.
const TASK_CASES = ['done', 'truncated', 'failed', 'failedTruncated', 'reportedThenTruncated', 'reportedThenFailed', 'empty'];

test('property: the truncation mark reaches the task report and relay exactly once', async (t) => {
  await checkProperty({
    name: 'task truncation propagation',
    seed: 0x7a5c0000,
    runs: 24,
    gen: (rng) => ({ cases: Array.from({ length: rng.int(1, 4) }, () => rng.pick(TASK_CASES)) }),
    shrink: (input) => dropOne(input.cases).map((cases) => ({ cases })),
    async check({ cases }) {
      const h = taskHarness(t);
      try {
        for (const kind of cases) {
          const index = h.tasks.list().length + 1;
          const task = h.tasks.create({ rows: [row({ content: `task ${index}` })], title: `T${index}`, runtime: 'dsh' });
          const turn = h.turns.at(-1);
          const before = h.relayed.length;
          const reported = kind === 'reportedThenTruncated' || kind === 'reportedThenFailed';
          if (reported) h.tasks.report(task.id, { state: 'done', summary: 'complete', draft: 'the whole answer' });
          if (kind === 'done') turn.finish({ text: 'answer' });
          else if (kind === 'truncated') turn.finish({ text: 'partial answer', truncated: true });
          else if (kind === 'failed') turn.finish({ text: '', error: 'exit 1: boom' });
          else if (kind === 'failedTruncated') turn.finish({ text: '', error: 'exit 1: boom', truncated: true });
          else if (kind === 'reportedThenTruncated') turn.finish({ text: 'closing words cut', truncated: true });
          else if (kind === 'reportedThenFailed') turn.finish({ text: '', error: 'rate limit on closing words' });
          else turn.finish({ text: '' });
          await settle();

          const reports = h.db.prepare('SELECT * FROM task_reports WHERE task_id = ? ORDER BY id').all(task.id);
          const report = reports.at(-1);
          const turnActivity = h.activities.filter((entry) => entry.kind === 'task.turn_completed' && entry.metadata?.task === task.id).at(-1);
          const isTruncatedTurn = kind === 'truncated' || kind === 'failedTruncated' || kind === 'reportedThenTruncated';
          const turnFailed = kind === 'failed' || kind === 'failedTruncated' || kind === 'reportedThenFailed';
          const finalReported = reported;

          // A cut-short turn's activity carries the mark; a failed or cancelled
          // turn never does, even when the runtime claimed truncation.
          assert.equal(turnActivity.metadata.truncated, isTruncatedTurn && !turnFailed ? true : undefined,
            `${kind}: activity truncation mark`);
          assert.equal(turnActivity.status, turnFailed ? 'failed' : 'completed',
            `${kind}: activity status`);

          // The report row: only an unstructured report of a truncated success
          // is marked; a report filed before the cut stands complete.
          if (finalReported) {
            assert.equal(report.structured, 1);
            assert.equal(report.truncated, 0, `${kind}: a final report filed before the cut stands complete`);
            assert.equal(report.state, 'done');
            assert.equal(report.draft, 'the whole answer');
          } else if (turnFailed) {
            assert.equal(report.state, 'failed');
            assert.equal(report.truncated, 0, `${kind}: a failed turn never marks its report truncated`);
            assert.match(report.summary, /boom|rate limit/);
          } else if (isTruncatedTurn) {
            assert.equal(report.state, 'done');
            assert.equal(report.truncated, 1, `${kind}: a cut-short answer is marked`);
            assert.equal(report.draft, kind === 'truncated' ? 'partial answer' : 'closing words cut');
          } else {
            assert.equal(report.truncated, 0);
          }

          // The relayed card says the answer is cut only for a stored cut.
          const relayed = h.relayed.slice(before);
          const text = relayed.map((entry) => entry.item.text).join('\n');
          const saysTruncated = /truncated: the worker's last turn hit the model output limit/.test(text);
          const expectedSays = !finalReported && isTruncatedTurn && !turnFailed;
          if (expectedSays) {
            assert.equal(saysTruncated, true, `${kind}: the router is told the answer is cut short`);
            assert.equal(report.truncated, 1);
          } else {
            assert.equal(saysTruncated, false, `${kind}: the router is not told a complete answer was cut`);
          }
        }
      } finally {
        h.tasks.shutdown();
        h.inbox.stop();
      }
    },
  });
});

test('property: telemetry marks only a successful truncated turn', async () => {
  await checkProperty({
    name: 'telemetry truncation',
    seed: 0x7e1e0000,
    runs: 40,
    gen: (rng) => ({
      error: rng.pick([null, null, 'provider died', '']),
      truncated: rng.bool(0.6),
      seqs: rng.bool(0.5) ? [1] : [1, 2],
    }),
    shrink: (input) => [
      { ...input, error: null, truncated: true },
      { ...input, error: 'provider died', truncated: true },
    ],
    async check({ error, truncated, seqs }) {
      const rows = [];
      const store = { recordActivity: (activity) => rows.push(activity) };
      const telemetry = new Telemetry({ runtime: 'dsh', store, logger: { debug() {}, info() {}, warn() {}, error() {} }, sessionId: () => 's1' });
      telemetry.turnStarted({ body: 'prompt body', input: 'prompt body', seqs });
      telemetry.turnCompleted(seqs, error || null, { truncated });
      const row = rows.at(-1);
      const failure = Boolean(error);
      assert.equal(row.kind, 'agent.turn_completed');
      assert.equal(row.status, failure ? 'failed' : 'completed');
      assert.equal(row.metadata.truncated, truncated && !failure ? true : undefined,
        'a truncated mark only survives on a successful turn');
      assert.deepEqual(row.metadata.inboundSeqs, seqs);
    },
  });
});
