// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createOpencodeDriver } from '../src/runtime/drivers/opencode.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';
import { supportsFileModes } from '../src/platform/index.mjs';
import { FakeChild, scriptDriver } from './helpers/scripted-driver.mjs';

// Each engine mechanism once, through the contract on one side and a scripted
// driver on the other. What a CLI's protocol does with these calls is the
// driver tests' business.

const config = {
  workspace: '/tmp/superagent-engine-workspace',
  dataDir: '/tmp/superagent-engine-data',
  profile: 'test-profile',
  connectors: ['lark'],
  actionSocketPath: '/tmp/superagent-engine-data/actions.sock',
  sendTimeoutMs: 5_000,
  maxReplyChars: 1_000,
};

const CATCH_UP = 'earlier line';

// The store as the engine uses it. An inbound seq is its own journal seq, and
// the session writes are compare-and-set on `cognition`, as in store.mjs.
function makeStore({ published = {}, runtime = 'agy' } = {}) {
  const owns = (owner) => owner.runtime === store.cognition.runtime
    && owner.authorityToken === store.cognition.authorityToken
    && owner.epoch === store.cognition.epoch;
  const store = {
    cognition: { runtime, epoch: 1, authorityToken: 'token-1' },
    published: {
      sessionId: null, policyHash: null, runtime: null, epoch: 0, syncedThroughSeq: 0, sessionReady: false, ...published,
    },
    activities: [],
    historyReads: 0,
    getGlobalSession: () => store.published,
    publishOwnedSession({ sessionId, policyHash, acceptedThroughSeq, sessionReady, ...owner }) {
      if (!owns(owner)) return false;
      store.published = {
        sessionId, policyHash, runtime: owner.runtime, epoch: owner.epoch, syncedThroughSeq: acceptedThroughSeq, sessionReady,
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
    // One line the journal held before any of a test's inputs.
    recentCognitionJournal(epoch) {
      store.historyReads += 1;
      return [{ seq: 0, epoch, kind: 'outbound', status: 'COMMITTED', atMs: 0, chatId: 'oc-old', actor: 'me', text: CATCH_UP }];
    },
  };
  return store;
}

function newRuntime({ store = makeStore(), id, preflight, startHint, runtimeTraceFile, ...options } = {}) {
  const env = {
    store,
    script: scriptDriver({ id, preflight, startHint }),
    spawns: [],
    children: [],
    succeeded: [],
    failed: [],
    abandoned: [],
    available: 0,
    log: [],
  };
  const record = (event, fields) => env.log.push({ event, ...fields });
  env.runtime = new SessionRuntime({ ...config, runtimeTraceFile }, store, { debug() {}, info: record, warn: record, error: record }, {
    authorityToken: store.cognition.authorityToken,
    cognitionEpoch: store.cognition.epoch,
    onTurnSucceeded: (info) => env.succeeded.push(info),
    onTurnFailed: (info) => env.failed.push(info),
    onTurnAbandoned: (info) => env.abandoned.push(info),
    onAvailable: () => { env.available += 1; },
    spawn: (command, args, spawnOptions) => {
      const child = new FakeChild();
      env.spawns.push({ command, args, options: spawnOptions });
      env.children.push(child);
      return child;
    },
    // A fake child must never reach process.kill with its made-up pid.
    terminateProcessTree: (child, signal) => child.exit(signal === 'SIGKILL' ? 137 : 0, signal),
    startStabilityMs: 1,
    reconnectBaseMs: 1,
    reconnectCapMs: 4,
    ...options,
  }, env.script.createDriver);
  return env;
}

const session = (sessionId, fields = {}) => ({ sessionId, model: '', effort: '', models: [], ...fields });
const answer = async (script, method, value) => (await script.next(method)).resolve(value);
const refuse = async (script, method, error) => (await script.next(method)).reject(error);
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition) {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
}
// The catalogue as listModels() gives it.
async function answerLater(env, models) {
  const listed = env.runtime.listModels();
  await answer(env.script, 'listModels', models);
  return listed;
}
const logged = (env, event) => env.log.filter((entry) => entry.event === event);
const rows = (env, kind) => env.store.activities.filter((activity) => activity.kind === kind);

// One handshake of a process that opens a fresh session.
async function open(env, sessionId = 'ses-1', { steer = true, ...fields } = {}) {
  await answer(env.script, 'connect', { version: '1.2.3', steer });
  await answer(env.script, 'open', session(sessionId, fields));
}

async function start(env, sessionId = 'ses-1', fields = {}) {
  const started = env.runtime.start();
  await open(env, sessionId, fields);
  await started;
}

// A published session this runtime may resume: same policy, runtime and epoch.
const POLICY_HASH = newRuntime().runtime.sessionDescriptor.policyHash;
const resumable = (fields = {}) => ({
  sessionId: 'ses-old', policyHash: POLICY_HASH, runtime: 'agy', epoch: 1, syncedThroughSeq: 7, sessionReady: true, ...fields,
});

describe('SessionRuntime: launch and start', () => {
  it('launches the CLI in a private directory of its own and fails a start the child does not survive', async () => {
    const env = newRuntime();
    await start(env);
    const [{ dir, authorityToken, systemPrompt }] = (await env.script.next('launch')).args;
    assert.equal(authorityToken, 'token-1');
    assert.match(systemPrompt, /# Facts/);
    // Windows has no POSIX mode bits (privacy there is the directory's ACL).
    if (supportsFileModes) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const [{ command, args, options }] = env.spawns;
    assert.deepEqual([command, args, options.cwd, options.env, options.shell], [
      'scripted-cli', ['serve'], config.workspace, { SCRIPTED: '1' }, false,
    ]);
    env.children[0].stdout.emit('data', 'a frame\n');
    assert.deepEqual((await env.script.next('receive')).args, ['a frame\n']);
    await env.runtime.stop();
    assert.equal(fs.existsSync(dir), false, 'the directory goes with the process');

    const dying = newRuntime();
    const started = dying.runtime.start();
    await dying.script.next('connect');
    dying.children[0].stderr.emit('data', 'unknown flag --serve\n');
    dying.children[0].exit(2, null);
    await assert.rejects(started, /agy exited during startup \(code 2, signal null\); stderr: unknown flag --serve/);
    assert.equal(dying.script.count('detach'), 1);
    assert.equal(dying.runtime.state.connected, false);

    // How the stderr began, with secrets redacted, and the driver's own hint.
    const hinted = newRuntime({ startHint: 'requires a scripted-cli with serve support' });
    const failing = hinted.runtime.start();
    await hinted.script.next('connect');
    hinted.children[0].stderr.emit('data', 'unknown subcommand serve; api_key=sup');
    hinted.children[0].stderr.emit('data', `er-secret\n${'x'.repeat(10_000)}`);
    hinted.children[0].exit(1, null);
    await assert.rejects(failing, (error) => {
      assert.match(error.message, /stderr: unknown subcommand serve; api_key=\[REDACTED\][^]*; requires a scripted-cli with serve support$/);
      assert.doesNotMatch(error.message, /super-secret/);
      assert.ok(error.message.length < 2_500);
      return true;
    });

    const silent = newRuntime({ startTimeoutMs: 5 });
    // The start timer is unref'd, as in the daemon; something else has to keep the loop alive.
    const keepAlive = setTimeout(() => {}, 1_000);
    await assert.rejects(silent.runtime.start(), /agy start timed out/);
    clearTimeout(keepAlive);
    assert.equal(silent.children[0].exitCode, 137);
  });

  it('gives the policy the runtime it is for', async () => {
    const env = newRuntime({ id: 'traex', store: makeStore({ runtime: 'traex' }) });
    await start(env);
    assert.match((await env.script.next('launch')).args[0].systemPrompt, /## Internal turn completion/);
    await env.runtime.stop();
    const other = newRuntime();
    await start(other);
    assert.doesNotMatch((await other.script.next('launch')).args[0].systemPrompt, /## Internal turn completion/);
    await other.runtime.stop();
  });

  it('resumes the published session, which owes no catch-up', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const resume = await env.script.next('resume');
    assert.equal(resume.args[0], 'ses-old');
    assert.deepEqual(Object.keys(resume.args[1]).sort(), ['authorityToken', 'effort', 'model', 'systemPrompt']);
    resume.resolve(session('ses-old'));
    await started;
    assert.equal(env.script.count('open'), 0);
    assert.deepEqual(env.runtime.state, { connected: true, activeTurn: 0, queued: 0 });
    assert.equal(env.runtime.threadId, 'ses-old');
    assert.equal(env.runtime.sessionDescriptor.syncedThroughSeq, 7);
    assert.equal(env.available, 1);
    env.runtime.submit([{ text: 'hello', seq: 8 }]);
    assert.equal((await env.script.next('prompt')).body, 'hello');
    await env.runtime.stop();
  });

  it('opens a fresh session behind the catch-up when the published one is not this runtime\'s to resume', async () => {
    const mismatches = [{ policyHash: 'another policy' }, { runtime: 'codex' }, { epoch: 2 }, { sessionReady: false }];
    for (const mismatch of mismatches) {
      const env = newRuntime({ store: makeStore({ published: resumable(mismatch) }) });
      await start(env, 'ses-new');
      assert.equal(env.script.count('resume'), 0, JSON.stringify(mismatch));
      assert.equal(env.store.published.sessionId, 'ses-new');
      env.runtime.submit([{ text: 'hello', seq: 8 }]);
      assert.ok((await env.script.next('prompt')).body.startsWith('--- daemon recent history'));
      await env.runtime.stop();
    }
  });

  it('replaces a session whose transcript is gone, or empty after acknowledged input, by a fresh one', async () => {
    const lost = [
      (resume) => resume.reject(new Error('session not found')),
      (resume) => resume.resolve(session('ses-old', { empty: true })),
    ];
    for (const lose of lost) {
      const env = newRuntime({ store: makeStore({ published: resumable() }) });
      const started = env.runtime.start();
      await answer(env.script, 'connect', { version: '1.2.3', steer: true });
      lose(await env.script.next('resume'));
      await answer(env.script, 'open', session('ses-new'));
      await started;
      assert.equal(logged(env, 'agy_session_load_failed_fresh_start').length, 1);
      assert.equal(env.store.published.sessionId, 'ses-new');
      env.runtime.submit([{ text: 'hello', seq: 8 }]);
      assert.match((await env.script.next('prompt')).body, new RegExp(`${CATCH_UP}[^]*\nhello$`));
      await env.runtime.stop();
    }
  });

  it('keeps an empty session that never acknowledged input, with the catch-up still owed', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable({ syncedThroughSeq: 0 }) }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old', { empty: true }));
    await started;
    assert.equal(env.script.count('open'), 0);
    assert.equal(env.runtime.threadId, 'ses-old');
    env.runtime.submit([{ text: 'hello', seq: 1 }]);
    assert.match((await env.script.next('prompt')).body, new RegExp(`${CATCH_UP}[^]*\nhello$`));
    await env.runtime.stop();
  });

  it('fails the start, instead of opening a fresh session, when the account is not signed in', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const notSignedIn = Object.assign(new Error('agy is not logged in'), { kind: 'auth' });
    await refuse(env.script, 'resume', notSignedIn);
    await assert.rejects(started, (error) => error === notSignedIn);
    assert.equal(env.script.count('open'), 0);
    assert.equal(env.store.published.sessionId, 'ses-old');
  });

  it('a staged runtime neither resumes, publishes nor reconnects until it is activated', async () => {
    const env = newRuntime({
      store: makeStore({ published: resumable() }), sessionPersistence: false, allowResume: false,
    });
    await start(env, 'ses-staged');
    assert.equal(env.script.count('resume'), 0);
    assert.equal(env.store.published.sessionId, 'ses-old');

    env.runtime.activate({ catchUp: false });
    env.runtime.submit([{ text: 'one', seq: 8 }]);
    const { body, turn } = await env.script.next('prompt');
    assert.equal(body, 'one', 'its first prompt carries no catch-up');
    turn.ended({});
    env.children[0].exit(1, null);
    await env.script.next('connect');
    await env.runtime.stop();

    const staged = newRuntime({ sessionPersistence: false, allowResume: false });
    await start(staged);
    staged.children[0].exit(1, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(staged.script.count('connect'), 1);
    assert.equal(staged.runtime.state.connected, false);
  });
});

describe('SessionRuntime: turns', () => {
  it('runs everything queued as one turn and reports its inputs when it ends', async () => {
    const env = newRuntime();
    // This version of the CLI cannot take input mid-turn: the declared capability is narrowed.
    await start(env, 'ses-1', { steer: false });
    assert.equal(env.runtime.capabilities.activeInput, 'queue-next-turn');
    const result = env.runtime.submit([{ text: 'one', seq: 1 }, { text: 'two', seq: 2, receiptId: 'r-2' }]);
    assert.deepEqual(result, { accepted: true, disposition: 'started' });
    const first = await env.script.next('prompt');
    assert.ok(first.body.endsWith('\none\ntwo'));
    assert.equal(env.runtime.turnInProgress, true);

    assert.deepEqual(env.runtime.submit([{ text: 'three', seq: 3 }]), { accepted: true, disposition: 'enqueued' });
    env.runtime.submit([{ text: 'four', seq: 4 }]);
    assert.deepEqual(env.runtime.state, { connected: true, activeTurn: 1, queued: 2 });

    first.turn.acknowledged();
    first.turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1, 2], receiptIds: ['r-2'] }]);
    assert.equal(env.store.published.syncedThroughSeq, 2);
    assert.equal((await env.script.next('prompt')).body, 'three\nfour');
    await env.runtime.stop();
  });

  it('fails a turn with the driver\'s error and still accepts its journal', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const first = await env.script.next('prompt');
    first.turn.acknowledged();
    first.turn.ended({ error: new Error('agy turn ended: max_tokens') });
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], error: 'agy turn ended: max_tokens' }]);
    assert.equal(env.store.published.syncedThroughSeq, 1);
    assert.equal(env.available, 2);

    // A refusal code after the CLI was seen working on the prompt: the input is in the transcript.
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    const second = await env.script.next('prompt');
    second.turn.acknowledged();
    second.turn.ended({ error: new Error('provider failed'), refused: true });
    assert.equal(env.runtime.sessionDescriptor.syncedThroughSeq, 2);
    await env.runtime.stop();
  });

  it('puts the catch-up and the watermark back when the opening prompt is refused', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const refused = await env.script.next('prompt');
    assert.match(refused.body, new RegExp(`${CATCH_UP}[^]*\none$`));
    refused.turn.ended({ error: new Error('authentication required'), refused: true });
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], error: 'authentication required' }]);
    assert.equal(env.runtime.sessionDescriptor.syncedThroughSeq, 0);

    env.runtime.submit([{ text: 'two', seq: 2 }]);
    const next = await env.script.next('prompt');
    assert.match(next.body, new RegExp(`${CATCH_UP}[^]*\ntwo$`));
    await env.runtime.stop();
  });

  it('drops the journal acknowledgement of a runtime that has lost authority', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.store.cognition = { ...env.store.cognition, authorityToken: 'token-of-the-next-runtime' };
    turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1] }]);
    assert.equal(env.runtime.sessionDescriptor.syncedThroughSeq, 0);
    assert.equal(env.store.published.syncedThroughSeq, 0);
    assert.deepEqual(logged(env, 'agy_session_acceptance_stale'), [
      { event: 'agy_session_acceptance_stale', acceptedThroughSeq: 1 },
    ]);
    await env.runtime.stop();
  });

  it('runs a turn-end callback before the queue drains, so an input submitted in it joins the next turn', async () => {
    const env = newRuntime({
      onTurnSucceeded: () => env.runtime.submit([{ text: '[daemon notice] from the callback', seq: null }]),
    });
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    turn.ended({});
    assert.equal((await env.script.next('prompt')).body, 'two\n[daemon notice] from the callback');
    assert.equal(env.script.count('prompt'), 2);
    await env.runtime.stop();
  });

  it('claim-if-idle is accepted only as a turn of its own, started now', async () => {
    const env = newRuntime();
    await start(env);
    const claim = { admission: 'claim-if-idle' };
    assert.deepEqual(env.runtime.submit([{ text: 'burst', seq: 1 }], claim), { accepted: true, disposition: 'started' });
    await env.script.next('prompt');
    assert.deepEqual(env.runtime.submit([{ text: 'later', seq: 2 }], claim), { accepted: false, reason: 'busy' });
    assert.equal(env.script.count('steer'), 0);
    assert.equal(env.runtime.state.queued, 0);
    await env.runtime.stop();
  });

  it('writes the activity rows of a turn with text, a tool and usage', async () => {
    const env = newRuntime();
    await start(env);
    const { host } = env.script;
    env.runtime.submit([{ text: 'run it', seq: 5 }]);
    const { body, turn } = await env.script.next('prompt');
    assert.equal(env.runtime.modelWorking, true);
    assert.equal(typeof env.runtime.turnStartedAtMs, 'number');
    host.text('Let me ');
    host.text('look.');
    host.modelWorking(false);
    host.toolCalled({ id: 'tool-1', name: 'bash', title: 'ls -la', input: { command: 'ls -la' } });
    assert.equal(env.runtime.modelWorking, false);
    host.toolEnded({ id: 'tool-1', failed: false, output: 'a.txt' });
    assert.equal(env.runtime.modelWorking, true);
    host.usage({ inputScope: 'lastCall', inputTokens: 1_000, cachedInputTokens: 800 });
    host.usage({ inputTokens: 1_200, contextWindow: 200_000 });
    host.usage({ outputTokens: 34, reasoningTokens: 5 });
    host.interactionDeclined('session/request_permission');
    host.text('Done.');
    turn.ended({});
    assert.equal(env.runtime.modelWorking, false);
    assert.equal(env.runtime.turnStartedAtMs, null);

    const written = env.store.activities.map(({ eventKey, metadata, ...row }) => {
      assert.match(eventKey, new RegExp(`^agy:ses-1:[0-9a-f-]{36}:${row.kind}:\\d+$`));
      const { durationMs, ...fields } = metadata;
      return { ...row, metadata: fields };
    });
    const runtime = 'agy';
    assert.deepEqual(written, [
      { kind: 'agent.turn_started', summary: undefined, status: undefined, inboundSeq: 5,
        metadata: { runtime, model: undefined, effort: undefined, input: 'run it', historyChars: body.length - 'run it'.length, inboundSeqs: [5] } },
      { kind: 'agent.note', summary: 'Let me look.', status: undefined, inboundSeq: 5,
        metadata: { runtime, delivery: 'telemetry_only' } },
      { kind: 'agent.tool_called', summary: 'ls -la', status: 'RUNNING', inboundSeq: 5,
        metadata: { runtime, toolId: 'tool-1', toolName: 'bash', input: '{"command":"ls -la"}' } },
      { kind: 'agent.tool_completed', summary: 'bash', status: 'COMPLETED', inboundSeq: 5,
        metadata: { runtime, toolId: 'tool-1', toolName: 'bash', output: 'a.txt' } },
      { kind: 'agent.interaction_declined', summary: 'session/request_permission', status: undefined, inboundSeq: undefined,
        metadata: { runtime, method: 'session/request_permission' } },
      { kind: 'agent.note', summary: 'Done.', status: undefined, inboundSeq: 5,
        metadata: { runtime, delivery: 'telemetry_only' } },
      { kind: 'agent.turn_completed', summary: undefined, status: 'completed', inboundSeq: 5,
        metadata: { runtime, inboundSeqs: [5], inputTokens: 1_200, contextWindow: 200_000, outputTokens: 34, reasoningTokens: 5 } },
    ]);
    assert.equal(typeof rows(env, 'agent.tool_completed')[0].metadata.durationMs, 'number');
    assert.equal(typeof rows(env, 'agent.turn_completed')[0].metadata.durationMs, 'number');

    // What arrives when no turn is live is no turn's, and a turn with no
    // output count reports no usage at all.
    host.text('stray');
    env.runtime.submit([{ text: 'again', seq: 6 }]);
    const second = await env.script.next('prompt');
    host.usage({ inputTokens: 1_300 });
    second.turn.ended({ error: new Error('agy turn ended: refusal') });
    assert.equal(rows(env, 'agent.note').length, 2);
    const { durationMs, ...failed } = rows(env, 'agent.turn_completed')[1].metadata;
    assert.deepEqual(failed, { runtime, inboundSeqs: [6] });
    assert.equal(rows(env, 'agent.turn_completed')[1].summary, 'agy turn ended: refusal');
    await env.runtime.stop();
  });

  it('writes what only some CLIs report: reasoning, a tool\'s label, server and exit code, cache reads and cost', async () => {
    const env = newRuntime();
    await start(env);
    const { host } = env.script;
    env.runtime.submit([{ text: 'run it', seq: 5 }]);
    const { turn } = await env.script.next('prompt');
    host.text('Fir');
    host.note('A whole message.');
    host.note('First.');
    host.thinking('weighing it');
    host.thinking('');
    host.toolCalled({ id: 'tool-1', name: 'rg', title: 'run · rg', label: 'run · rg', server: 'shell', input: 'rg x' });
    host.toolEnded({ id: 'tool-1', failed: true, output: 'no match', exitCode: 1 });
    host.usage({ inputTokens: 900, cachedInputTokens: 800, outputTokens: 12, costUsd: 0.0123 });
    host.openVikingLoaded(['openviking-memory']);
    turn.ended({});
    assert.deepEqual(env.store.activities.map((row) => row.kind), [
      'agent.turn_started', 'agent.note', 'agent.note', 'agent.note', 'agent.thinking', 'agent.thinking', 'agent.tool_called', 'agent.tool_completed',
      'agent.ov_plugin_loaded', 'agent.turn_completed',
    ]);
    assert.deepEqual(rows(env, 'agent.note').map((row) => row.summary), ['Fir', 'A whole message.', 'First.']);
    assert.deepEqual(rows(env, 'agent.thinking').map((row) => [row.inboundSeq, row.metadata]), [
      [5, { runtime: 'agy', thinking: 'weighing it' }], [5, { runtime: 'agy', thinking: undefined }],
    ]);
    const { input, ...called } = rows(env, 'agent.tool_called')[0].metadata;
    assert.deepEqual(called, { runtime: 'agy', toolId: 'tool-1', toolName: 'rg', toolLabel: 'run · rg', toolServer: 'shell' });
    const { durationMs, ...ended } = rows(env, 'agent.tool_completed')[0].metadata;
    assert.deepEqual(ended, {
      runtime: 'agy', toolId: 'tool-1', toolName: 'rg', toolLabel: 'run · rg', toolServer: 'shell', exitCode: 1, error: 'no match',
    });
    const { durationMs: turnMs, ...usage } = rows(env, 'agent.turn_completed')[0].metadata;
    assert.deepEqual(usage, {
      runtime: 'agy', inboundSeqs: [5], inputTokens: 900, cachedInputTokens: 800, outputTokens: 12, costUsd: 0.0123,
    });
    assert.equal(rows(env, 'agent.ov_plugin_loaded')[0].summary, 'openviking-memory');
    assert.deepEqual(logged(env, 'ov_plugin_loaded'), [{ event: 'ov_plugin_loaded', runtime: 'agy', names: ['openviking-memory'] }]);
    await env.runtime.stop();
  });
});

// A CLI whose session and settings are command-line arguments (Claude, Pi):
// the driver is told at launch what the process is for, and what the process
// cannot do afterwards is done by launching another.
describe('SessionRuntime: a session and settings given at launch', () => {
  it('checks the CLI before the first launch, with runs of its own, and fails the start with the driver\'s reason', async () => {
    const env = newRuntime({ preflight: true });
    const started = env.runtime.start();
    const preflight = await env.script.next('preflight');
    assert.equal(env.spawns.length, 0, 'nothing is launched before the check');

    const probed = env.script.probe('scripted-cli', ['--version'], { PROBE: '1' });
    const [{ command, args, options }] = env.spawns;
    assert.deepEqual([command, args, options.cwd, options.env, options.stdio[0]], [
      'scripted-cli', ['--version'], config.workspace, { PROBE: '1' }, 'ignore',
    ]);
    env.children[0].stdout.emit('data', '1.2.3\n');
    env.children[0].exit(0);
    assert.deepEqual(await probed, { stdout: '1.2.3\n', stderr: '' });

    const failing = env.script.probe('scripted-cli', ['auth'], {});
    env.children[1].stderr.emit('data', 'not signed in\n');
    env.children[1].exit(1);
    await assert.rejects(failing, /agy preflight failed: not signed in/);

    preflight.reject(new Error('scripted-cli is too old'));
    await assert.rejects(started, /scripted-cli is too old/);
    assert.equal(env.script.count('launch'), 0);
    assert.equal(env.runtime.state.connected, false);

    const slow = newRuntime({ preflight: true, startTimeoutMs: 5 });
    const keepAlive = setTimeout(() => {}, 1_000);
    await assert.rejects(slow.script.probe('scripted-cli', ['--help'], {}), /agy preflight timed out: --help/);
    clearTimeout(keepAlive);
    assert.equal(slow.children[0].exitCode, 137);
  });

  it('tells the launch which session the process is to resume and what it should run', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }), model: 'model-a' });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old', { model: 'model-a' }));
    await started;
    const [{ resume, model, effort }] = (await env.script.next('launch')).args;
    assert.deepEqual([resume, model, effort], ['ses-old', 'model-a', '']);
    await env.runtime.stop();

    const fresh = newRuntime();
    await start(fresh);
    assert.equal((await fresh.script.next('launch')).args[0].resume, null);
    await fresh.runtime.stop();
  });

  it('a session the CLI has no transcript for is published as not ready until a prompt is acknowledged, and is never resumed', async () => {
    const env = newRuntime();
    await start(env, 'ses-1', { ready: false });
    assert.deepEqual([env.store.published.sessionId, env.store.published.sessionReady], ['ses-1', false]);
    assert.equal(env.runtime.sessionDescriptor.sessionReady, false);

    // Its process is lost before any prompt: a fresh session takes its place.
    env.children[0].exit(1, null);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    assert.equal((await env.script.next('launch')).args[0].resume, null);
    assert.equal((await env.script.next('launch')).args[0].resume, null);
    await answer(env.script, 'open', session('ses-2', { ready: false }));
    await until(() => env.runtime.state.connected);
    assert.equal(env.script.count('resume'), 0);
    assert.equal(env.store.published.sessionId, 'ses-2');

    env.runtime.submit([{ text: 'hello', seq: 3 }]);
    const { body, turn } = await env.script.next('prompt');
    assert.match(body, new RegExp(`${CATCH_UP}[^]*\nhello$`));
    assert.equal(env.store.published.sessionReady, false);
    turn.acknowledged();
    assert.equal(env.store.published.sessionReady, true);
    assert.equal(env.runtime.sessionDescriptor.sessionReady, true);
    turn.ended({});

    // From then on it is resumed like any other.
    env.children[1].exit(1, null);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    assert.equal((await env.script.next('resume')).args[0], 'ses-2');
    await env.runtime.stop();
  });

  it('gives the session a new process when settings can only be given at launch, and the input waits for it', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }), model: 'model-a' });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old', { model: 'model-a' }));
    await started;
    await env.script.next('launch');

    env.runtime.applySettings({ model: 'model-b' });
    env.runtime.submit([{ text: 'one', seq: 8 }]);
    await answer(env.script, 'applySettings', null);
    assert.equal(env.runtime.turnInProgress, true);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const [{ resume, model }] = (await env.script.next('launch')).args;
    assert.deepEqual([resume, model], ['ses-old', 'model-b']);
    assert.notEqual(env.children[0].exitCode, null, 'the old process is gone');
    assert.equal(env.script.count('prompt'), 0);
    const resumed = await env.script.next('resume');
    assert.equal(resumed.args[1].model, 'model-b');
    resumed.resolve(session('ses-old', { model: 'model-b' }));
    assert.equal((await env.script.next('prompt')).body, 'one');
    assert.equal(env.script.count('applySettings'), 1);
    assert.equal(env.runtime.threadId, 'ses-old');
    assert.equal(env.children.length, 2);
    await env.runtime.stop();
  });

  it('fails the inputs waiting for a new process that does not start, and comes back as after any lost process', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old'));
    await started;

    env.runtime.applySettings({ model: 'model-b' });
    env.runtime.submit([{ text: 'one', seq: 8, receiptId: 'receipt-1' }]);
    await answer(env.script, 'applySettings', null);
    await refuse(env.script, 'connect', new Error('unknown option --model'));
    await flush();
    assert.deepEqual(env.failed, [{ inboundSeqs: [8], receiptIds: ['receipt-1'], error: 'unknown option --model' }]);
    assert.equal(env.runtime.threadId, 'ses-old');
    assert.equal(env.runtime.turnInProgress, false);

    // The reconnect resumes the session, under what is requested now.
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old', { model: 'model-b' }));
    await until(() => env.runtime.state.connected);
    await env.runtime.stop();

    // A stop while the new process starts ends it there.
    const stopped = newRuntime();
    await start(stopped);
    stopped.runtime.applySettings({ model: 'model-b' });
    stopped.runtime.submit([{ text: 'one', seq: 1, receiptId: 'receipt-2' }]);
    await answer(stopped.script, 'applySettings', null);
    await stopped.script.next('connect');
    await stopped.runtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(stopped.script.count('prompt'), 0);
    assert.equal(stopped.script.count('connect'), 2, 'no reconnect follows');
    assert.ok(stopped.children.every((child) => child.exitCode !== null));
    assert.deepEqual(stopped.failed.map((info) => info.receiptIds), [['receipt-2']]);
  });

  it('launches again without the session when the process launched to resume it cannot load it', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await refuse(env.script, 'resume', Object.assign(new Error('no conversation found'), { relaunch: true }));
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'open', session('ses-new'));
    await started;
    const launches = [await env.script.next('launch'), await env.script.next('launch')].map((call) => call.args[0].resume);
    assert.deepEqual(launches, ['ses-old', null]);
    assert.equal(env.children[0].exitCode, 137);
    assert.equal(logged(env, 'agy_session_load_failed_fresh_start').length, 1);
    assert.equal(env.store.published.sessionId, 'ses-new');
    env.runtime.submit([{ text: 'hello', seq: 8 }]);
    assert.match((await env.script.next('prompt')).body, new RegExp(`${CATCH_UP}[^]*\nhello$`));
    await env.runtime.stop();
  });

  it('launches again when the catalogue of the process just started fits the effort differently', async () => {
    const env = newRuntime({ id: 'codex', store: makeStore({ runtime: 'codex' }), model: 'm-1', effort: 'xhigh' });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const models = [{ id: 'm-1', effortsKnown: true, efforts: ['low', 'high'] }];
    await answer(env.script, 'open', session('ses-1', { model: 'm-1', effort: 'xhigh', ready: false, models }));
    await answer(env.script, 'applySettings', null);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'open', session('ses-2', { model: 'm-1', effort: 'low', ready: false, models }));
    await started;
    const efforts = [await env.script.next('launch'), await env.script.next('launch')].map((call) => call.args[0].effort);
    assert.deepEqual(efforts, ['xhigh', 'low']);
    assert.equal(env.runtime.threadId, 'ses-2');
    await env.runtime.stop();
  });

  it('names the model in force: what the CLI says it runs, else what the catalogue resolves the request to', async () => {
    const env = newRuntime({ model: 'sonnet' });
    const started = env.runtime.start();
    await open(env, 'ses-1', { model: 'sonnet' });
    await started;
    assert.equal(env.runtime.resolvedModel, 'sonnet');
    (await answerLater(env, [
      { id: 'default', isDefault: true, resolvedModel: 'claude-opus-5-5', effortsKnown: false, efforts: [] },
      { id: 'sonnet', resolvedModel: 'claude-sonnet-5-5', effortsKnown: false, efforts: [] },
    ]));
    assert.equal(env.runtime.resolvedModel, 'claude-sonnet-5-5');
    env.script.host.settingsChanged({ model: 'claude-sonnet-5-5-20260101' });
    assert.equal(env.runtime.resolvedModel, 'claude-sonnet-5-5-20260101');
    // Requested, not applied yet: the session's model is not the answer.
    env.runtime.applySettings({ model: 'default' });
    assert.equal(env.runtime.resolvedModel, 'claude-opus-5-5');
    await env.runtime.stop();

    const unnamed = newRuntime();
    await start(unnamed, 'ses-1', { models: [{ id: 'default', isDefault: true, resolvedModel: 'claude-opus-5-5', effortsKnown: false, efforts: [] }] });
    assert.equal(unnamed.runtime.resolvedModel, 'claude-opus-5-5');
    unnamed.script.host.settingsChanged({ model: 'claude-opus-5-5-20260101' });
    assert.equal(unnamed.runtime.resolvedModel, 'claude-opus-5-5-20260101');
    await unnamed.runtime.stop();
  });
});

// Holds the contract's invariant (runtime/contract.mjs): every input a submit() accepted
// is settled in exactly one callback. The Core has no integration test of its own for this,
// so these unit tests are its only fence; do not delete or rewrite one without an equivalent.
describe('[contract] SessionRuntime: input during a live turn', () => {
  it('steers into the live turn; the steer\'s inputs end with it once the CLI has taken it', async () => {
    const env = newRuntime();
    await start(env, 'ses-1', { model: 'model-a' });
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    // A /model choice waits for the next turn; the steer runs on the live one's.
    env.runtime.applySettings({ model: 'model-b' });
    assert.deepEqual(env.runtime.submit([{ text: 'two', seq: 2 }]), { accepted: true, disposition: 'enqueued' });
    const { body, steer } = await env.script.next('steer');
    assert.equal(body, 'two');
    assert.equal(env.runtime.state.queued, 0);
    assert.equal(rows(env, 'agent.steered').length, 0, 'not before the CLI is seen to have it');
    steer.taken();
    assert.deepEqual(rows(env, 'agent.steered').map((row) => [row.summary, row.inboundSeq, row.metadata.inboundSeqs, row.metadata.model]), [
      ['two', 2, [2], 'model-a'],
    ]);
    assert.equal(env.script.count('applySettings'), 0);
    turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1, 2] }]);
    assert.equal(env.store.published.syncedThroughSeq, 2);
    await env.runtime.stop();
  });

  it('records report IDs only on the prompt or accepted steer that carried them', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'system report', receiptId: 'task-report:17' },
      { text: 'other', receiptId: 'another-kind:99' }]);
    const { turn } = await env.script.next('prompt');
    const first = rows(env, 'agent.turn_started')[0].metadata;
    assert.deepEqual(first.inboundSeqs, []);
    assert.deepEqual(first.taskReportIds, [17]);
    assert.equal(env.runtime.hasTurnInput('task-report:17'), true);
    env.runtime.submit([{ text: '[task report] task=t1 state=done', seq: 1 }]);
    (await env.script.next('steer')).steer.taken();
    assert.deepEqual(rows(env, 'agent.steered')[0].metadata.taskReportIds, []);
    env.runtime.submit([{ text: 'next report', receiptId: 'task-report:18' }]);
    const { steer } = await env.script.next('steer');
    assert.equal(rows(env, 'agent.steered').length, 1);
    assert.equal(env.runtime.hasTurnInput('task-report:18'), false);
    steer.taken();
    assert.equal(env.runtime.hasTurnInput('task-report:18'), true);
    assert.deepEqual(rows(env, 'agent.steered')[1].metadata.taskReportIds, [18]);
    turn.ended({});
    assert.equal(env.runtime.hasTurnInput('task-report:18'), false);
    await env.runtime.stop();
  });

  it('a dropped steer goes to the head of the queue, and out of the turn\'s watermark', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    const { steer } = await env.script.next('steer');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'three', seq: 3 }]);
    steer.dropped(new Error('Internal error'));
    assert.equal(env.runtime.state.queued, 2);
    steer.taken();
    turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1] }]);
    assert.equal(env.store.published.syncedThroughSeq, 1);
    assert.equal(rows(env, 'agent.steered').length, 0);
    assert.equal((await env.script.next('prompt')).body, 'two\nthree');
    await env.runtime.stop();
  });

  it('a steer the end of the turn raced opens the next turn', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    await env.script.next('steer');
    turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1] }]);
    assert.equal(env.store.published.syncedThroughSeq, 1);
    const next = await env.script.next('prompt');
    assert.equal(next.body, 'two');
    next.turn.ended({});
    assert.deepEqual(env.succeeded[1], { inboundSeqs: [2] });
    await env.runtime.stop();
  });

  it('steers what waited for the turn to take input once the CLI has acknowledged it', async () => {
    const env = newRuntime();
    await start(env);
    env.script.steerable = false;
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    env.runtime.submit([{ text: 'three', seq: 3 }]);
    assert.equal(env.runtime.state.queued, 2);
    env.script.steerable = true;
    turn.acknowledged();
    const { body, steer } = await env.script.next('steer');
    assert.equal(body, 'two\nthree');
    assert.equal(env.runtime.state.queued, 0);
    steer.taken();
    turn.ended({});
    assert.deepEqual(env.succeeded, [{ inboundSeqs: [1, 2, 3] }]);
    await env.runtime.stop();
  });

  it('never steers ahead of queued input or into a turn being cancelled', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const first = await env.script.next('prompt');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    env.script.steerable = true;
    env.runtime.submit([{ text: 'three', seq: 3 }]);
    assert.equal(env.runtime.state.queued, 2);
    first.turn.ended({});
    assert.equal((await env.script.next('prompt')).body, 'two\nthree');

    assert.equal(env.runtime.cancelTurn(), true);
    env.runtime.submit([{ text: 'four', seq: 4 }]);
    assert.equal(env.runtime.state.queued, 1);
    assert.equal(env.script.count('steer'), 0);
    await env.runtime.stop();
  });

  it('offers the queue to the driver again when a steer has been taken', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    const { steer } = await env.script.next('steer');
    // One unconfirmed steer at a time: the driver takes no other yet.
    env.script.steerable = false;
    env.runtime.submit([{ text: 'three', seq: 3 }]);
    env.runtime.submit([{ text: 'four', seq: 4 }]);
    assert.equal(env.script.count('steer'), 1);
    env.script.steerable = true;
    steer.taken();
    assert.equal((await env.script.next('steer')).body, 'three\nfour');
    assert.equal(env.runtime.state.queued, 0);
    await env.runtime.stop();
  });

  it('cancels a turn in place: it ends as cancelled whatever the CLI answers, and the queue drains', async () => {
    const env = newRuntime();
    await start(env);
    assert.equal(env.runtime.cancelTurn(), false, 'no live turn');
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    assert.equal(env.runtime.cancelTurn(), true);
    assert.equal(env.script.count('cancel'), 1);
    turn.ended({});
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], error: 'agy turn ended: cancelled' }]);
    assert.equal((await env.script.next('prompt')).body, 'two');
    assert.equal(env.runtime.threadId, 'ses-1');
    assert.equal(env.children.length, 1);
    await env.runtime.stop();
  });

  it('an interrupt lets go of the turn and of the queue, and writes nothing until the CLI has let go', async () => {
    const env = newRuntime();
    await start(env);
    await env.runtime.interruptTurn();
    assert.deepEqual(env.abandoned, [], 'nothing held, nothing reported');
    env.runtime.submit([{ text: 'one', seq: 1, receiptId: 'r-1' }]);
    const { turn } = await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    await env.script.next('steer');
    // The CLI takes no further steer: this one waits for the next turn.
    env.script.steerable = false;
    env.runtime.submit([{ text: 'three', seq: 3 }, { text: 'a task report', receiptId: 'r-3' }]);

    await env.runtime.interruptTurn();
    assert.deepEqual(env.abandoned, [
      { inboundSeqs: [1, 2], receiptIds: ['r-1'] },
      { inboundSeqs: [3], unstarted: true, receiptIds: ['r-3'],
        items: [{ text: 'three', seq: 3 }, { text: 'a task report', seq: null, receiptId: 'r-3' }] },
    ]);
    assert.deepEqual(env.runtime.state, { connected: true, activeTurn: 0, queued: 0 });
    assert.equal(env.runtime.turnInProgress, false);
    turn.ended({ error: new Error('the answer of a turn nobody waits for') });
    assert.deepEqual(env.failed, []);

    // The session is kept: what the Core hands back runs in it, once the CLI has let go.
    env.runtime.submit([{ text: 'one, again', seq: 1 }]);
    const cancel = await env.script.next('cancel');
    await flush();
    assert.equal(env.script.count('prompt'), 1);
    cancel.resolve();
    assert.equal((await env.script.next('prompt')).body, 'one, again');
    assert.equal(env.runtime.threadId, 'ses-1');
    assert.equal(env.children.length, 1);
    await env.runtime.stop();
  });

  it('an interrupt takes the inputs waiting behind the settings gate before it opens a turn', async () => {
    const env = newRuntime();
    await start(env, 'ses-1', { model: 'model-a' });
    env.runtime.applySettings({ model: 'model-b' });
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const applying = await env.script.next('applySettings');
    const interrupted = env.runtime.interruptTurn();
    applying.resolve({ model: 'model-b' });
    await interrupted;
    assert.deepEqual(env.abandoned, [{ inboundSeqs: [1], unstarted: true, items: [{ text: 'one', seq: 1 }] }]);
    assert.equal(env.script.count('prompt'), 0);
    await env.runtime.stop();
  });

  // The contract's invariant (contract.mjs): however a turn ends, every input
  // a submit() accepted is reported in exactly one callback.
  it('settles every accepted input exactly once: steered, queued through a cancel, interrupted, lost with the process, stopped', async () => {
    const env = newRuntime();
    const settled = () => [
      ...env.succeeded.map((info) => ['succeeded', info.inboundSeqs]),
      ...env.failed.map((info) => ['failed', info.inboundSeqs]),
      ...env.abandoned.map((info) => [info.unstarted ? 'unstarted' : 'abandoned', info.inboundSeqs]),
    ];
    const once = (seqs) => assert.deepEqual(settled().flatMap(([, reported]) => reported).sort((a, b) => a - b), seqs);
    await start(env);

    // Steered into the live turn: ends with it.
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const first = await env.script.next('prompt');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    (await env.script.next('steer')).steer.taken();
    // Arriving while a cancel settles: waits, then is the next turn.
    assert.equal(env.runtime.cancelTurn(), true);
    env.runtime.submit([{ text: 'three', seq: 3 }]);
    first.turn.ended({});
    (await env.script.next('cancel')).resolve();
    once([1, 2]);
    const second = await env.script.next('prompt');
    assert.equal(second.body, 'three');

    // Interrupted: the turn's inputs, a steer not taken yet, and what waits behind it.
    env.runtime.submit([{ text: 'four', seq: 4 }]);
    await env.script.next('steer');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'five', seq: 5 }]);
    await env.runtime.interruptTurn();
    (await env.script.next('cancel')).resolve();
    once([1, 2, 3, 4, 5]);
    assert.deepEqual(settled().slice(-2), [['abandoned', [3, 4]], ['unstarted', [5]]]);

    // The process exits in the middle of a turn: the turn's inputs fail, the queue waits for the next process.
    env.runtime.submit([{ text: 'six', seq: 6 }]);
    await env.script.next('prompt');
    env.runtime.submit([{ text: 'seven', seq: 7 }]);
    env.children.at(-1).exit(1, null);
    once([1, 2, 3, 4, 5, 6]);
    await open(env, 'ses-2');
    const afterExit = await env.script.next('prompt');
    assert.match(afterExit.body, /seven$/);

    // Stopped: the live turn fails; an unstarted input is reported because it carries a receipt.
    env.runtime.submit([{ text: 'eight', seq: 8, receiptId: 'r-8' }]);
    await env.runtime.stop();
    once([1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(settled().filter(([kind]) => kind === 'failed').map(([, seqs]) => seqs), [[1, 2], [6], [8], [7]]);
  });
});

describe('SessionRuntime: model and effort', () => {
  it('applies requested settings before the next turn, never to the live one', async () => {
    const env = newRuntime({ model: 'model-a' });
    const started = env.runtime.start();
    await open(env, 'ses-1', { model: 'the-default' });
    const atStart = await env.script.next('applySettings');
    assert.deepEqual(atStart.args, [{ model: 'model-a', effort: '' }]);
    atStart.resolve({ model: 'model-a', effort: '' });
    await started;
    assert.equal(env.runtime.resolvedModel, 'model-a');

    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const { turn } = await env.script.next('prompt');
    env.runtime.applySettings({ model: 'model-b' });
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    assert.equal(env.script.count('applySettings'), 1);
    turn.ended({});
    const gate = await env.script.next('applySettings');
    assert.deepEqual(gate.args, [{ model: 'model-b', effort: '' }]);
    assert.equal(env.runtime.turnInProgress, true);
    assert.equal(env.script.count('prompt'), 1);
    gate.resolve({ model: 'model-b', effort: '' });
    assert.equal((await env.script.next('prompt')).body, 'two');
    assert.deepEqual(rows(env, 'agent.turn_started').map((row) => row.metadata.model), ['model-a', 'model-b']);
    await env.runtime.stop();
  });

  it("records a turn's model as the id that was asked for, and what the CLI runs where none was", async () => {
    // TraeX's catalogue: the id `/model` takes, and the CLI's own name for it.
    const models = [
      { id: 'the-default', isDefault: true, resolvedModel: 'The-Default', effortsKnown: false, efforts: [] },
      { id: 'gpt-6-luna', resolvedModel: 'GPT-6-Luna', effortsKnown: false, efforts: [] },
    ];
    const env = newRuntime();
    await start(env, 'ses-1', { model: 'the-default', models });
    const turnOn = async (text, seq) => {
      env.runtime.submit([{ text, seq }]);
      const { turn } = await env.script.next('prompt');
      turn.ended({});
    };
    await turnOn('one', 1);

    env.runtime.applySettings({ model: 'gpt-6-luna' });
    assert.equal(env.runtime.resolvedModel, 'GPT-6-Luna');
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    const gate = await env.script.next('applySettings');
    assert.deepEqual(gate.args, [{ model: 'gpt-6-luna', effort: '' }]);
    gate.resolve({ model: 'gpt-6-luna', effort: '' });
    (await env.script.next('prompt')).turn.ended({});
    assert.deepEqual(rows(env, 'agent.turn_started').map((row) => row.metadata.model), ['the-default', 'gpt-6-luna']);
    await env.runtime.stop();
  });

  it('fails the inputs waiting behind settings that cannot be applied, and tries again for the next', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.applySettings({ model: 'model-x' });
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await refuse(env.script, 'applySettings', new Error('model not found: model-x'));
    await flush();
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], error: 'model not found: model-x' }]);
    assert.equal(env.script.count('prompt'), 0);
    assert.equal(env.runtime.model, 'model-x');
    assert.equal(env.runtime.turnInProgress, false);

    env.runtime.submit([{ text: 'two', seq: 2 }]);
    await answer(env.script, 'applySettings', { model: 'model-x', effort: '' });
    assert.ok((await env.script.next('prompt')).body.endsWith('\ntwo'));
    await env.runtime.stop();
  });

  it('asks for the nearest effort the model offers, or none', async () => {
    // codex: a catalog entry whose effort is selectable.
    const env = newRuntime({ id: 'codex', store: makeStore({ runtime: 'codex' }), model: 'm-1', effort: 'xhigh' });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const opening = await env.script.next('open');
    assert.deepEqual([opening.args[0].model, opening.args[0].effort], ['m-1', 'xhigh'], 'no catalogue yet: as requested');
    opening.resolve(session('ses-1', {
      model: 'm-1',
      effort: 'low',
      models: [
        { id: 'm-1', effortsKnown: true, efforts: ['low', 'high'] },
        { id: 'm-2', effortsKnown: true, efforts: [] },
      ],
    }));
    await started;
    assert.equal(env.script.count('applySettings'), 0, 'xhigh is not offered; the nearest, low, is what the session runs');

    env.runtime.applySettings({ effort: 'high' });
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    const offered = await env.script.next('applySettings');
    assert.deepEqual(offered.args, [{ model: 'm-1', effort: 'high' }]);
    offered.resolve({ model: 'm-1', effort: 'high' });
    (await env.script.next('prompt')).turn.ended({});

    env.runtime.applySettings({ model: 'm-2' });
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    assert.deepEqual((await env.script.next('applySettings')).args, [{ model: 'm-2', effort: '' }]);
    await env.runtime.stop();
  });

  // F7 on Copilot 1.0.119 (gemini-4-neon): session.model.switchTo answered
  // modelState.reasoningEffort "low", and the next agent.turn_started had no effort.
  it('records on each turn the effort the CLI says it runs', async () => {
    const env = newRuntime({ id: 'copilot', store: makeStore({ runtime: 'copilot' }), model: 'gemini-4-neon', effort: 'medium' });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.0.119', steer: true });
    (await env.script.next('open')).resolve(session('ses-1', {
      model: 'gemini-4-neon',
      models: [{ id: 'gemini-4-neon', effortsKnown: true, efforts: ['low', 'medium', 'high', 'xhigh'] }],
    }));
    await answer(env.script, 'applySettings', { model: 'gemini-4-neon', effort: 'medium' });
    await started;
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    (await env.script.next('prompt')).turn.ended({});

    env.runtime.applySettings({ effort: 'low' });
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    await answer(env.script, 'applySettings', { model: 'gemini-4-neon', effort: 'low' });
    await env.script.next('prompt');
    assert.deepEqual(rows(env, 'agent.turn_started').map((row) => row.metadata.effort), ['medium', 'low']);
    await env.runtime.stop();
  });

  it('asks again before the next turn for a setting the driver could not apply', async () => {
    const env = newRuntime({ id: 'codex', store: makeStore({ runtime: 'codex' }), effort: 'high' });
    const started = env.runtime.start();
    await open(env, 'ses-1');
    // No model is known yet to put the effort on: the answer names nothing.
    await answer(env.script, 'applySettings', {});
    await started;
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await flush();
    assert.equal(env.script.count('prompt'), 0);
    const again = await env.script.next('applySettings');
    assert.deepEqual(again.args, [{ model: '', effort: 'high' }]);
    again.resolve({ model: 'm-1', effort: 'high' });
    (await env.script.next('prompt')).turn.ended({});
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    await env.script.next('prompt');
    assert.equal(env.script.count('applySettings'), 2);
    await env.runtime.stop();
  });
});

describe('SessionRuntime: losing the process, and stop', () => {
  // Settles the inputs of a turn the process died in (contract.mjs: exactly one callback per
  // accepted input). No integration test covers it; keep it unless replaced by an equivalent.
  it('[contract] after an exit mid-turn fails the inputs and reads the journal into one fresh session', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1, receiptId: 'r-1' }]);
    await env.script.next('prompt');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    env.children[0].exit(1, null);
    assert.deepEqual(env.failed, [
      { inboundSeqs: [1], receiptIds: ['r-1'], error: 'agy connection lost (code 1, signal null)' },
    ]);
    assert.equal(env.store.published.sessionReady, false, 'that session is never resumed');
    assert.equal(env.store.published.syncedThroughSeq, 0, 'nothing here may read as delivered');
    assert.equal(env.runtime.state.connected, false);

    await open(env, 'ses-2');
    const { body } = await env.script.next('prompt');
    assert.match(body, new RegExp(`${CATCH_UP}[^]*\ntwo$`));
    assert.equal(env.script.count('resume'), 0);
    assert.equal(env.store.published.sessionId, 'ses-2');

    // A frame over the bound: the driver calls host.fatal, the child is
    // killed, and the turn fails with that error.
    env.script.host.fatal(new Error('agy stdout line exceeded local limit'));
    assert.equal(env.children[1].exitCode, 137);
    assert.deepEqual(env.failed[1], { inboundSeqs: [2], error: 'agy stdout line exceeded local limit' });
    await env.runtime.stop();
  });

  it('after an exit while idle resumes the same session', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    (await env.script.next('prompt')).turn.ended({});
    env.children[0].exit(0, null);
    assert.deepEqual(env.failed, []);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const resume = await env.script.next('resume');
    assert.equal(resume.args[0], 'ses-1');
    resume.resolve(session('ses-1'));
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    assert.equal((await env.script.next('prompt')).body, 'two');
    assert.equal(env.store.published.sessionReady, true);
    await env.runtime.stop();
  });

  it('a start that has failed goes no further when what its handshake waited for comes back', async () => {
    const env = newRuntime({ store: makeStore({ published: resumable() }) });
    const started = env.runtime.start();
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-old'));
    await started;
    env.children[0].exit(0, null);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await refuse(env.script, 'resume', new Error('session not found'));
    // The fresh session that replaces a lost transcript.
    const open = await env.script.next('open');
    // The child dies while the handshake waits; the next start is attached.
    env.children[1].exit(1, null);
    await env.script.next('connect');
    open.resolve(session('ses-new'));
    await flush();
    const attached = env.script.calls.findLastIndex((call) => call.method === 'attach');
    assert.deepEqual(env.script.calls.slice(attached).map((call) => call.method), ['attach', 'launch', 'connect']);
    await env.runtime.stop();
  });

  it('kills a CLI that does not let go of an abandoned turn, and resumes the session on a new process', async () => {
    const env = newRuntime({ controlTimeoutMs: 5 });
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await env.script.next('prompt');
    await env.runtime.interruptTurn();
    await env.script.next('cancel');
    // The deadline is unref'd, as in the daemon; something else has to keep the loop alive.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(env.children[0].exitCode, 137);
    assert.match(logged(env, 'agy_disconnected')[0].error, /agy did not let go of an abandoned turn/);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    assert.equal((await env.script.next('resume')).args[0], 'ses-1');
    await env.runtime.stop();
  });

  it('retries a start that fails with a backoff that doubles up to its cap and starts over after a success', async () => {
    const env = newRuntime();
    await start(env);
    env.children[0].exit(1, null);
    for (let attempt = 0; attempt < 4; attempt += 1) await refuse(env.script, 'connect', new Error('still down'));
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    await answer(env.script, 'resume', session('ses-1'));
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await env.script.next('prompt');
    env.children.at(-1).exit(1, null);
    await refuse(env.script, 'connect', new Error('down again'));
    await env.script.next('connect');
    assert.deepEqual(logged(env, 'agy_reconnect_failed').map((entry) => entry.backoffMs), [1, 2, 4, 4, 1]);
    await env.runtime.stop();
  });

  // Settles the inputs held at stop() (contract.mjs: exactly one callback per accepted input,
  // the receipt-less queue excepted). No integration test covers it; keep it unless replaced by an equivalent.
  it('[contract] stop fails the live turn and a queue that carries a receipt, and retires a session stopped mid-turn', async () => {
    const env = newRuntime();
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1, receiptId: 'r-1' }]);
    await env.script.next('prompt');
    env.script.steerable = false;
    env.runtime.submit([{ text: 'two', seq: 2, receiptId: 'r-2' }]);
    await Promise.all([env.runtime.stop(), env.runtime.stop()]);
    assert.deepEqual(env.failed, [
      { inboundSeqs: [2], receiptIds: ['r-2'], error: 'agy stopped before queued work started' },
      { inboundSeqs: [1], receiptIds: ['r-1'], error: 'agy stopped during an active turn' },
    ]);
    assert.equal(env.store.published.sessionReady, false);
    assert.equal(env.children[0].exitCode, 0);
    assert.equal(env.runtime.state.connected, false);
    assert.deepEqual(env.runtime.submit([{ text: 'three', seq: 3 }]), { accepted: false, reason: 'stopping' });

    // Queued inbound without a receipt stays in the journal for the next start.
    const idle = newRuntime();
    idle.runtime.submit([{ text: 'waiting', seq: 9 }]);
    await idle.runtime.stop();
    assert.deepEqual(idle.failed, []);
  });

  it('keeps the session of a runtime that repairs an open turn, and resumes it after an exit', async () => {
    const env = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    (await env.script.next('prompt')).turn.acknowledged();
    const reads = env.store.historyReads;
    env.runtime.submit([{ text: 'a steer it took', seq: 2 }]);
    (await env.script.next('steer')).steer.taken();
    env.runtime.submit([{ text: 'a steer it never took', seq: 3 }]);
    await env.script.next('steer');
    env.children[0].exit(1, null);
    // The turn fails for what the transcript holds; the steer it never took is
    // not in the failure, it is queued again. The watermark stops at what the
    // transcript has, and nothing is owed back: the queued steer carries the
    // rest of the input itself, so no catch-up follows it.
    assert.deepEqual(env.failed, [{ inboundSeqs: [1, 2],
      error: 'dsh connection lost (code 1, signal null)' }]);
    assert.equal(env.store.published.syncedThroughSeq, 2, 'the journal is not behind the transcript');
    assert.equal(env.store.published.sessionReady, true, 'the session that repairs the turn is kept');
    assert.equal(env.store.published.sessionId, 'ses-1');

    // The reconnect resumes it instead of opening a fresh one, so the turn the
    // log left open is repaired in place and nothing is read back from the journal.
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const resume = await env.script.next('resume');
    assert.equal(resume.args[0], 'ses-1');
    resume.resolve(session('ses-1'));
    await until(() => env.runtime.state.connected);
    // The steer nobody took runs as a turn of its own. The transcript holds
    // everything else, so nothing has to be read back for it: a catch-up here
    // would repeat in the prompt what the session already has.
    const queued = await env.script.next('prompt');
    assert.match(queued.body, /a steer it never took$/);
    assert.equal(env.store.historyReads, reads, 'the session has the rest already');
    queued.turn.ended({});
    env.runtime.submit([{ text: 'four', seq: 4 }]);
    assert.equal((await env.script.next('prompt')).body, 'four');
    await env.runtime.stop();
  });

  // The other half of the same rule: a process that dies before the CLI took the
  // prompt leaves nothing of that turn in the transcript.
  it('keeps that session when the prompt was never acknowledged, and owes the catch-up too', async () => {
    const env = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1 }]);
    await env.script.next('prompt');
    const reads = env.store.historyReads;
    env.children[0].exit(1, null);
    // Nothing of that turn is in the transcript: the session stays, and the next
    // prompt reads the journal again or the input would be gone for good.
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], error: 'dsh connection lost (code 1, signal null)' }]);
    assert.equal(env.store.published.syncedThroughSeq, 0);
    await answer(env.script, 'connect', { version: '1.2.3', steer: true });
    const resume = await env.script.next('resume');
    resume.resolve(session('ses-1'));
    await until(() => env.runtime.state.connected);
    env.runtime.submit([{ text: 'two', seq: 2 }]);
    assert.match((await env.script.next('prompt')).body, new RegExp(`${CATCH_UP}[^]*two$`));
    assert.equal(env.store.historyReads, reads + 1);
    await env.runtime.stop();
  });

  it('keeps a repaired session at stop only when the transcript holds the whole turn', async () => {
    const env = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
    await start(env);
    env.runtime.submit([{ text: 'one', seq: 1, receiptId: 'r-1' }]);
    (await env.script.next('prompt')).turn.acknowledged();
    await env.runtime.stop();
    assert.deepEqual(env.failed, [{ inboundSeqs: [1], receiptIds: ['r-1'],
      error: 'dsh stopped during an active turn' }]);
    assert.equal(env.store.published.syncedThroughSeq, 1);
    assert.equal(env.store.published.sessionReady, true, 'a stop inside a turn keeps a session that repairs it');

    // A queue this stop empties only comes back through the catch-up of a fresh
    // start, so that session goes with it.
    const queued = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
    await start(queued);
    queued.runtime.submit([{ text: 'one', seq: 1 }]);
    await queued.script.next('prompt');
    queued.script.steerable = false;
    queued.runtime.submit([{ text: 'two', seq: 2 }]);
    await queued.runtime.stop();
    assert.equal(queued.store.published.sessionReady, false);

    // A steer the CLI never took is not in the transcript, and a stop cannot
    // queue it for the next start: the catch-up that would carry it lives in
    // this process, so a restart would resume a session missing its input.
    const partial = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
    await start(partial);
    partial.runtime.submit([{ text: 'one', seq: 1 }]);
    (await partial.script.next('prompt')).turn.acknowledged();
    partial.runtime.submit([{ text: 'a steer it never took', seq: 2 }]);
    await partial.script.next('steer');
    await partial.runtime.stop();
    assert.equal(partial.store.published.sessionReady, false, 'the transcript does not hold the whole turn');
    assert.equal(partial.store.published.syncedThroughSeq, 0, 'and nothing may be read as delivered');

    // A session a lost process left owing something only this process knows (the
    // catch-up for a prompt it never took, or a steer queued to be sent again) is
    // not resumable after a stop that comes before the next prompt pays it.
    for (const steer of [false, true]) {
      const lost = newRuntime({ id: 'dsh', store: makeStore({ runtime: 'dsh' }) });
      await start(lost);
      lost.runtime.submit([{ text: 'one', seq: 1 }]);
      const prompt = await lost.script.next('prompt');
      if (steer) {
        prompt.turn.acknowledged();
        lost.runtime.submit([{ text: 'a steer it never took', seq: 2 }]);
        await lost.script.next('steer');
      }
      lost.children[0].exit(1, null);
      assert.equal(lost.store.published.sessionReady, true);
      await lost.runtime.stop();
      assert.equal(lost.store.published.sessionReady, false, steer ? 'the queued steer' : 'the owed catch-up');
    }
  });
});

describe('SessionRuntime: frame trace', () => {
  // Through a real driver: the frames are the JsonRpcPeer's, the file the engine's.
  async function handshake(runtimeTraceFile) {
    const children = [];
    const sent = [];
    const warnings = [];
    const runtime = new SessionRuntime({ ...config, opencodeBin: 'opencode', runtimeTraceFile }, makeStore({ runtime: 'opencode' }), {
      debug() {}, info() {}, warn: (event) => warnings.push(event), error() {},
    }, {
      authorityToken: 'token-1',
      cognitionEpoch: 1,
      spawn: () => {
        const child = new FakeChild();
        child.stdin.write = (text) => sent.push(text);
        children.push(child);
        return child;
      },
      terminateProcessTree: (child, signal) => child.exit(signal === 'SIGKILL' ? 137 : 0, signal),
    }, createOpencodeDriver);
    const started = runtime.start();
    await flush();
    const initialize = JSON.parse(sent[0]);
    const reply = JSON.stringify({ jsonrpc: '2.0', id: initialize.id, result: { agentInfo: { name: 'opencode', version: '1.19.6' } } });
    children[0].stdout.emit('data', `${reply}\n`);
    await flush();
    await runtime.stop();
    await assert.rejects(started, /stopped during startup/);
    return { sent, reply, warnings };
  }

  it('appends every frame written to and read from the CLI, in order, and writes nothing when unset', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-trace-')), 'trace.ndjson');
    const { sent, reply } = await handshake(file);
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.map(({ runtime, dir, frame }) => ({ runtime, dir, frame })), [
      { runtime: 'opencode', dir: 'out', frame: sent[0].trimEnd() },
      { runtime: 'opencode', dir: 'in', frame: reply },
      { runtime: 'opencode', dir: 'out', frame: sent[1].trimEnd() },
    ]);
    assert.equal(JSON.parse(sent[1]).method, 'session/new');
    assert.ok(lines.every(({ t }) => Number.isInteger(t)));
    fs.rmSync(path.dirname(file), { recursive: true });

    // Unset, nothing tries to write: a write would fail on '' and warn.
    const untraced = await handshake('');
    assert.equal(untraced.sent.length, 2);
    assert.deepEqual(untraced.warnings, []);
  });

  it('is readable by its owner only, and leaves the authority token out', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-trace-'));
    const file = path.join(directory, 'trace.ndjson');
    const env = newRuntime({ runtimeTraceFile: file });
    const started = env.runtime.start();
    const [{ trace }] = (await env.script.next('attach')).args;
    // agy, Copilot and Droid name the Core's tool server, token included, in a session frame.
    trace('out', JSON.stringify({ method: 'session/new', params: { mcpServers: [{ args: ['--authority', 'token-1'] }] } }));
    await open(env);
    await started;
    // Windows has no POSIX mode bits to check.
    if (supportsFileModes) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const [{ frame }] = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(JSON.parse(frame).params.mcpServers[0].args, ['--authority', '<authority token>']);
    await env.runtime.stop();
    fs.rmSync(directory, { recursive: true });
  });
});

describe('Router preference delivery', () => {
  const item = (seq, owner = 'global', sender = 'personal') => ({
    seq, text: `line ${seq}`, preferences: { line: `message_id=m${seq}`, owner, sender, senderKey: 'a' },
    recall: 'search hit', skills: '<openviking_skills>\n- skill\n</openviking_skills>',
  });
  async function setup(t, id = 'pi') {
    const env = newRuntime({ id, store: makeStore({ runtime: id }) });
    await start(env);
    t.after(() => env.runtime.stop());
    return env;
  }
  async function send(env, ...items) {
    env.runtime.submit(items);
    return env.script.next('prompt');
  }
  const counts = (body) => ['owner', 'sender'].map((who) => body.split(`who="${who}"`).length - 1);
  const withoutSender = (seq) => {
    const input = item(seq, 'global', null);
    input.preferences.senderKey = 'b';
    return input;
  };

  it('marks a steer without sender preferences even if the CLI consumes it after compaction', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1));
    first.turn.acknowledged();
    env.runtime.submit([withoutSender(2), withoutSender(3)]);
    const queued = await env.script.next('steer');
    queued.steer.taken();
    env.script.host.contextCompacted();
    assert.match(queued.body, /message_id=m2: no sender preferences for this line/);
    assert.doesNotMatch(queued.body, /daemon preferences message_id=m3|same sender as/);
    assert.deepEqual(counts(queued.body), [1, 0]);
    first.turn.ended();
  });

  it('marks an unbound sender after a failed turn leaves input in the transcript', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1));
    first.turn.acknowledged();
    first.turn.ended({ error: new Error('failed') });
    const next = await send(env, withoutSender(2));
    assert.match(next.body, /message_id=m2: no sender preferences for this line/);
    assert.deepEqual(counts(next.body), [1, 0]);
    next.turn.ended();
  });

  it('keeps the sender boundary across notices without allowing references through them', async (t) => {
    const env = await setup(t);
    const notice = { text: '[daemon notice] update', seq: null };
    const { body, turn } = await send(env, item(1), notice, item(2), notice, withoutSender(3));
    assert.match(body, /message_id=m3: no sender preferences for this line/);
    assert.doesNotMatch(body, /same sender as/);
    assert.deepEqual(counts(body), [1, 2]);
    turn.ended();
  });

  it('marks an unbound sender across turns without reliable compaction events', async (t) => {
    const env = await setup(t, 'agy');
    (await send(env, item(1))).turn.ended();
    const next = await send(env, withoutSender(2));
    assert.match(next.body, /message_id=m2: no sender preferences for this line/);
    assert.deepEqual(counts(next.body), [1, 0]);
    next.turn.ended();
  });

  it('restores omitted owner preferences on the next input after mid-turn compaction', async (t) => {
    const env = await setup(t);
    (await send(env, withoutSender(1))).turn.ended();
    const current = await send(env, withoutSender(2));
    assert.doesNotMatch(current.body, /daemon preferences/);
    current.turn.acknowledged();
    env.script.host.contextCompacted();
    current.turn.ended();
    assert.equal(env.script.count('steer'), 0);
    const next = await send(env, withoutSender(3));
    assert.match(next.body, /message_id=m3: no sender preferences for this line\]\n<memory who="owner"/);
    next.turn.ended();
  });

  it('refreshes changed, restored and compacted preferences; never suppresses search or next-turn Skills', async (t) => {
    const env = await setup(t);
    const run = async (items, expected, compact = false) => {
      const { body, turn } = await send(env, ...items);
      assert.deepEqual(counts(body), expected);
      assert.equal(body.match(/search hit/g).length, items.length);
      assert.equal(body.match(/- skill/g).length, 1);
      turn.acknowledged();
      if (compact) env.script.host.contextCompacted();
      turn.ended();
      return body;
    };
    await run([item(1), item(2)], [1, 1]);
    assert.match(await run([item(3)], [0, 0]), /same sender as message_id=m1/);
    await run([item(4, 'updated')], [1, 0]);
    await run([item(5, 'updated', 'changed')], [0, 1]);
    assert.match(await run([item(6, null, null)], [0, 0]), /message_id=m6: no sender preferences for this line/);
    await run([item(7, 'updated', 'changed')], [1, 1], true);
    await run([item(8, 'updated', 'changed')], [1, 1]);
    env.script.host.contextCompacted();
    await run([item(9, 'updated', 'changed')], [1, 1]);
  });

  it('marks the first line without sender preferences and restores a full binding after the gap', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1), item(2));
    first.turn.acknowledged();
    first.turn.ended();
    const { body, turn } = await send(env, item(3, 'new owner rule', null), item(4, 'new owner rule', null), item(5, 'new owner rule'));
    assert.match(body, /message_id=m3: no sender preferences for this line\]\n<memory who="owner"/);
    assert.doesNotMatch(body, /daemon preferences message_id=m4|same sender as/);
    assert.match(body, /message_id=m5: standing preferences for this line\]\n<memory who="sender"/);
    turn.acknowledged();
    turn.ended();
  });

  it('only deduplicates inside one prompt without reliable compaction events', async (t) => {
    const env = await setup(t, 'agy');
    for (const seq of [1, 3]) {
      const { body, turn } = await send(env, item(seq), item(seq + 1));
      assert.deepEqual(counts(body), [1, 1]);
      turn.acknowledged();
      turn.ended();
    }
  });

  it('recomposes untaken steers, reports once, and never commits refused or failed prompts', async (t) => {
    const env = await setup(t);
    const reports = [];
    const tracked = (seq) => ({ ...item(seq), onAttached: (...flags) => reports.push([seq, ...flags]) });
    const first = await send(env, tracked(1));
    assert.deepEqual(reports, []);
    first.turn.ended({ refused: true, error: new Error('refused') });
    const retry = await send(env, tracked(2));
    assert.deepEqual(counts(retry.body), [1, 1]);
    retry.turn.acknowledged();
    retry.turn.acknowledged();
    env.runtime.submit([tracked(3)]);
    const pending = await env.script.next('steer');
    assert.deepEqual(counts(pending.body), [1, 1]);
    retry.turn.ended({ error: new Error('failed') });
    const next = await env.script.next('prompt');
    assert.deepEqual(counts(next.body), [1, 1]);
    assert.deepEqual(reports, [[2, true, true]]);
    next.turn.acknowledged();
    env.runtime.submit([tracked(4)]);
    (await env.script.next('steer')).steer.taken();
    next.turn.ended();
    assert.deepEqual(reports, [[2, true, true], [3, true, true], [4, true, true]]);
  });

  it('resends after process restart even on resume, and after a fresh session replaces it', async (t) => {
    const env = await setup(t);
    (await send(env, item(1))).turn.ended();
    for (const seq of [2, 3]) {
      env.children.at(-1).exit(0, null);
      await answer(env.script, 'connect', { version: '1.2.3', steer: true });
      if (seq === 2) await answer(env.script, 'resume', session('ses-1'));
      else {
        await refuse(env.script, 'resume', new Error('lost'));
        await answer(env.script, 'open', session('ses-2'));
      }
      const { body, turn } = await send(env, item(seq));
      assert.deepEqual(counts(body), [1, 1]);
      turn.ended();
    }
  });

  it('recomposes queued items after compaction and clears abandoned turns', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1));
    env.runtime.submit([item(2)]);
    const pending = await env.script.next('steer');
    assert.deepEqual(counts(pending.body), [1, 1]);
    first.turn.acknowledged();
    pending.steer.taken();
    env.runtime.submit([item(3)]);
    const steer = await env.script.next('steer');
    assert.deepEqual(counts(steer.body), [1, 1]);
    steer.steer.dropped(new Error('busy'));
    env.script.host.contextCompacted();
    first.turn.ended();
    const retry = await env.script.next('prompt');
    assert.deepEqual(counts(retry.body), [1, 1]);
    retry.turn.ended();
    const changed = await send(env, item(4, 'different'));
    changed.turn.acknowledged();
    await env.runtime.interruptTurn();
    await answer(env.script, 'cancel');
    assert.deepEqual(counts((await send(env, item(5))).body), [1, 1]);
  });

  it('keeps a steer self-contained if the CLI consumes it only after compaction', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1));
    first.turn.acknowledged();
    env.runtime.submit([item(2), item(3)]);
    const queued = await env.script.next('steer');
    queued.steer.taken();
    env.script.host.contextCompacted();
    // The CLI already owns this exact text. Only reference the same batch.
    assert.deepEqual(counts(queued.body), [1, 1]);
    assert.match(queued.body, /same sender as message_id=m2/);
    assert.doesNotMatch(queued.body, /message_id=m1/);
    first.turn.ended();
    assert.deepEqual(counts((await send(env, item(4))).body), [1, 1]);
  });

  it('does not rely on or count a steer taken then dropped by the driver', async (t) => {
    const env = await setup(t);
    const first = await send(env, item(1));
    first.turn.acknowledged();
    const reports = [];
    env.runtime.submit([{ ...item(2, 'change', 'new'), onAttached: (...flags) => reports.push(flags) }]);
    const provisional = await env.script.next('steer');
    provisional.steer.taken();
    env.runtime.submit([item(3, 'change', 'new')]);
    const later = await env.script.next('steer');
    assert.deepEqual(counts(later.body), [1, 1]);
    later.steer.taken();
    provisional.steer.dropped(new Error('removed from queue'));
    first.turn.ended();
    assert.deepEqual(reports, []);
    const retry = await env.script.next('prompt');
    assert.deepEqual(counts(retry.body), [0, 0]);
    assert.match(retry.body, /same sender as message_id=m3/);
    retry.turn.ended();
    assert.deepEqual(reports, [[false, false]]);
  });

  it('does not advance preference state on stale session acceptance or an unacknowledged failure', async (t) => {
    const env = await setup(t);
    const reports = [];
    const failed = await send(env, { ...item(1), onAttached: () => reports.push(1) });
    failed.turn.ended({ error: new Error('no acknowledgement') });
    assert.deepEqual(reports, []);
    const stale = await send(env, item(2));
    assert.deepEqual(counts(stale.body), [1, 1]);
    env.store.published.sessionId = 'another';
    stale.turn.ended();
    assert.deepEqual(counts((await send(env, item(3))).body), [1, 1]);
  });
});
