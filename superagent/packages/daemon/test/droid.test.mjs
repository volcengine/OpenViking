// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { DroidAgent } from '../src/droid.mjs';
import { DROID_NOT_LOGGED_IN, parseDroidModels } from '../src/droid-runtime.mjs';
import { RuntimeAdapter } from '../src/runtime-adapter.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 778_001;
    this.exitCode = null;
    this.writes = [];
    this.stdin = new EventEmitter();
    this.stdin.writable = true;
    this.stdin.write = (line) => { this.writes.push(line); return true; };
    this.stdin.end = () => {};
    this.stdout = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter();
    this.stderr.setEncoding = () => {};
  }

  feed(frame) { this.stdout.emit('data', `${JSON.stringify(frame)}\n`); }
  finish(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
  kill(signal = 'SIGTERM') { this.finish(signal === 'SIGKILL' ? 137 : 0, signal); }
}

const parsedWrites = (child) => child.writes.map((line) => JSON.parse(line));

function makeStore({ globalOverride } = {}) {
  let global = {
    sessionId: null,
    policyHash: null,
    runtime: null,
    epoch: 0,
    syncedThroughSeq: 0,
    sessionReady: false,
    ...globalOverride,
  };
  const settings = {};
  const activities = [];
  return {
    settings,
    activities,
    getCognitionState: () => ({ runtime: 'droid', epoch: 1, authorityToken: 'dr-token' }),
    getGlobalSession: () => global,
    setGlobalSession(sessionId, policyHash, fields) {
      global = { sessionId, policyHash, ...fields };
    },
    publishOwnedSession({ sessionId, policyHash, runtime, epoch, acceptedThroughSeq, sessionReady }) {
      global = { sessionId, policyHash, runtime, epoch, syncedThroughSeq: acceptedThroughSeq, sessionReady };
      return true;
    },
    advanceOwnedSessionAcceptance({ sessionId, acceptedThroughSeq }) {
      if (global.sessionId !== sessionId) return false;
      global = { ...global, syncedThroughSeq: Math.max(global.syncedThroughSeq, acceptedThroughSeq) };
      return true;
    },
    markOwnedSessionUnresumable({ sessionId }) {
      if (global.sessionId !== sessionId) return false;
      global = { ...global, sessionReady: false };
      return true;
    },
    clearGlobalSession() { global = { sessionId: null, policyHash: null }; },
    getSetting: (key) => settings[key] ?? null,
    setSetting: (key, value) => { settings[key] = value; },
    recordActivity: (row) => activities.push(row),
    prepareOVContext() {},
    getOVContext: () => ({ sessionId: 'ov-1', messages: [] }),
    cognitionJournalBeforeInbound: () => 0,
    cognitionJournalSeqForInbound: (seq) => seq,
  };
}

function makeFixture(t, { config = {}, store = makeStore(), options = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-droid-test-'));
  const home = path.join(dir, 'user-home');
  const workspace = path.join(dir, 'workspace');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(home, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(home, '.factory', 'auth.v2.loginkeychain'), 'keychain-data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const spawns = [];
  const spawn = (command, args, spawnOptions) => {
    const child = new FakeChild();
    spawns.push({ command, args, options: spawnOptions, child });
    return child;
  };
  const cfg = {
    droidBin: 'droid',
    droidModel: '',
    droidEffort: 'medium',
    workspace,
    projectDir: dir,
    dataDir,
    profile: 'test-profile',
    connectors: ['lark'],
    larkCliBin: '/fake/lark-cli',
    slackCliBin: '/fake/slack',
    actionSocketPath: path.join(dataDir, 'actions.sock'),
    actionMcpPath: path.join(dir, 'actions-mcp.mjs'),
    sendTimeoutMs: 5_000,
    maxReplyChars: 1_000,
    dryRun: true,
    ...config,
  };
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prevHome; });

  const agent = new DroidAgent(cfg, store, quietLogger, {
    spawn,
    terminateProcessTree: (child, signal) => child.kill(signal),
    startStabilityMs: 10,
    controlTimeoutMs: 200,
    ...options,
  });
  return { agent, store, spawns, dir, home, workspace, dataDir };
}

async function waitForSpawn(spawns, index = 0) {
  while (spawns.length <= index) await new Promise((resolve) => setImmediate(resolve));
  return spawns[index];
}

function waitForWrite(child, predicate) {
  return new Promise((resolve) => {
    const check = () => {
      const match = parsedWrites(child).find(predicate);
      if (match) {
        child.stdin.write = origWrite;
        resolve(match);
        return true;
      }
      return false;
    };
    const origWrite = child.stdin.write;
    if (check()) return;
    child.stdin.write = (line) => {
      const ok = origWrite(line);
      check();
      return ok;
    };
  });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Polls across event-loop turns, and across real time for the timers a test waits on.
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    await (attempt < 200 ? flush() : new Promise((resolve) => setTimeout(resolve, 1)));
  }
  throw new Error('condition was not reached');
}

const note = (notification) => ({
  jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
  params: { sessionId: 'dr-sess-1', notification },
});

const userMessages = (child) => parsedWrites(child).filter((m) => m.method === 'droid.add_user_message');

// A started agent with one live session, ready for input.
async function startDroid(t, fixtureOptions = {}) {
  const succeeded = [];
  const failed = [];
  const fixture = makeFixture(t, {
    ...fixtureOptions,
    options: {
      onTurnSucceeded: (info) => succeeded.push(info),
      onTurnFailed: (info) => failed.push(info),
      ...fixtureOptions.options,
    },
  });
  const started = fixture.agent.start();
  const { child } = await waitForSpawn(fixture.spawns);
  const init = await waitForWrite(child, (m) => m.method === 'droid.initialize_session');
  child.feed({
    jsonrpc: '2.0', type: 'response', factoryProtocolVersion: '1.376.0', id: init.id,
    result: { sessionId: 'dr-sess-1', settings: { modelId: 'gpt-6-sol', reasoningEffort: 'medium' }, availableModels: SAMPLE_MODELS },
  });
  await started;
  t.after(() => fixture.agent.stop());
  return { ...fixture, child, succeeded, failed };
}

// Deliver the turn's opening line and have Droid queue it.
async function openTurn(agent, child, text = 'first', seq = 1) {
  const before = userMessages(child).length;
  agent.deliver(text, seq, `r-${seq}`);
  await waitFor(() => userMessages(child).length === before + 1);
  const message = userMessages(child).at(-1);
  child.feed({ jsonrpc: '2.0', type: 'response', id: message.id, result: {} });
  await flush();
  return message;
}

// Deliver a line into the live turn; `answer` is Droid's reply to it.
async function steerInto(agent, child, text, seq, answer = { result: {} }) {
  const before = userMessages(child).length;
  agent.deliver(text, seq, `r-${seq}`);
  await waitFor(() => userMessages(child).length === before + 1);
  const message = userMessages(child).at(-1);
  if (answer) {
    child.feed({ jsonrpc: '2.0', type: 'response', id: message.id, ...answer });
    await flush();
  }
  return message;
}

const readByLoop = (message) => note({
  type: 'create_message', requestId: message.id,
  message: { id: message.params.messageId, role: 'user', content: [{ type: 'text', text: message.params.text }] },
});

const SAMPLE_MODELS = [
  { id: 'gpt-6-sol', modelId: 'gpt-6-sol', displayName: 'GPT-6 Sol', supportedReasoningEfforts: ['none', 'low', 'medium', 'high'], defaultReasoningEffort: 'medium', deprecated: false },
  { id: 'auto', modelId: 'auto', displayName: 'Auto Model', supportedReasoningEfforts: ['none'], defaultReasoningEffort: 'none', deprecated: false },
  { id: 'old-model', modelId: 'old-model', displayName: 'Old', supportedReasoningEfforts: ['low'], deprecated: true },
];

describe('DroidAgent stream-jsonrpc backend', () => {
  it('filters deprecated/disabled models and keeps per-model reasoning efforts', () => {
    const models = parseDroidModels(SAMPLE_MODELS, 'gpt-6-sol');
    assert.deepEqual(models.map((m) => m.id), ['gpt-6-sol', 'auto']);
    assert.equal(models[0].isDefault, true);
    assert.deepEqual(models[0].efforts, ['none', 'low', 'medium', 'high']);
    assert.deepEqual(models[1].efforts, ['none']);
  });

  it('keeps HOME intact, sets FACTORY_HOME_OVERRIDE, initializes session with policy & MCP, and handles turns + interrupt', async (t) => {
    const successes = [];
    const failures = [];
    const { agent, store, spawns, dataDir, home } = makeFixture(t, {
      config: { droidModel: 'gpt-6-sol', droidEffort: 'high' },
      options: {
        onTurnSucceeded: (info) => successes.push(info),
        onTurnFailed: (info) => failures.push(info),
      },
    });
    const adapter = new RuntimeAdapter('droid', agent);
    const startPromise = adapter.start();

    const { args, options, child } = await waitForSpawn(spawns);
    assert.ok(args.includes('exec') && args.includes('stream-jsonrpc'));
    assert.equal(options.env.HOME, home);
    assert.equal(options.env.FACTORY_HOME_OVERRIDE, path.join(dataDir, 'droid', 'home'));
    assert.ok(fs.existsSync(path.join(options.env.FACTORY_HOME_OVERRIDE, '.factory', 'auth.v2.loginkeychain')));

    const init = await waitForWrite(child, (m) => m.method === 'droid.initialize_session');
    assert.equal(init.type, 'request');
    assert.equal(init.factoryApiVersion, '1.0.0');
    assert.equal(init.params.disableBuiltinSkills, true);
    assert.equal(init.params.autoRejectPermissionRequests, true);
    assert.equal(init.params.systemPromptOverride, agent.systemPrompt);
    assert.equal(init.params.mcpServers[0].name, 'personal_agent');

    child.feed({
      jsonrpc: '2.0', type: 'response', factoryProtocolVersion: '1.264.0', id: init.id,
      result: {
        sessionId: 'dr-sess-1',
        settings: { modelId: 'gpt-6-sol', reasoningEffort: 'high' },
        availableModels: SAMPLE_MODELS,
      },
    });
    await startPromise;

    assert.equal(agent.resolvedModel, 'gpt-6-sol');
    const listReqPromise = adapter.listModels();
    const listReq = await waitForWrite(child, (m) => m.method === 'droid.list_models');
    child.feed({ jsonrpc: '2.0', type: 'response', id: listReq.id, result: { models: SAMPLE_MODELS } });
    const catalog = await listReqPromise;
    assert.deepEqual(catalog.map((m) => m.id), ['gpt-6-sol', 'auto']);

    // Validate effort guard on current model and model/effort update via adapter.
    assert.throws(() => adapter.selectEffort('off'), /Unsupported effort off/);
    adapter.applySettings({ model: 'auto', effort: 'none' });

    const submit1 = adapter.submit([{ text: 'hello', seq: 1, receiptId: 'dr-r1' }], { admission: 'claim-if-idle' });
    assert.deepEqual(submit1, { accepted: true, disposition: 'started' });

    const upd = await waitForWrite(child, (m) => m.method === 'droid.update_session_settings');
    assert.deepEqual(upd.params, { modelId: 'auto', reasoningEffort: 'none' });
    child.feed({ jsonrpc: '2.0', type: 'response', id: upd.id, result: {} });

    const msg1 = await waitForWrite(child, (m) => m.method === 'droid.add_user_message');
    assert.equal(msg1.params.queuePlacement, 'end_of_turn');
    child.feed({ jsonrpc: '2.0', type: 'response', id: msg1.id, result: {} });

    // A message that arrives while turn 1 is live goes into it.
    const submit2 = adapter.submit([{ text: 'follow up', seq: 2, receiptId: 'dr-r2' }]);
    assert.deepEqual(submit2, { accepted: true, disposition: 'enqueued' });
    const steer = await waitForWrite(child, (m) => m.method === 'droid.add_user_message' && m.id !== msg1.id);
    assert.deepEqual({ text: steer.params.text, queuePlacement: steer.params.queuePlacement },
      { text: 'follow up', queuePlacement: 'end_of_turn' });
    assert.equal(steer.type, 'request');
    assert.equal(agent.state.queued, 0);
    child.feed({ jsonrpc: '2.0', type: 'response', id: steer.id, result: {} });
    await flush();
    assert.deepEqual(store.activities.filter((row) => row.kind === 'agent.steered').map((row) => row.metadata), [
      { runtime: 'droid', input: 'follow up', historyChars: 0, inboundSeqs: [2] },
    ]);

    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'tool_call', toolUse: { type: 'tool_use', id: 't-1', name: 'send_message', input: {} } } },
    });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'tool_call', toolUse: { type: 'tool_use', id: 't-1', name: 'send_message', input: { text: 'hi' } } } },
    });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'tool_execution_phase_changed', toolUseId: 't-1', toolName: 'send_message', phase: 'executing' } },
    });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'tool_result', toolUseId: 't-1', content: 'ok', isError: false } },
    });
    // Droid reads the queued message once the tool call is over.
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: {
        type: 'create_message', requestId: steer.id,
        message: { id: steer.params.messageId, role: 'user', content: [{ type: 'text', text: 'follow up' }] },
      } },
    });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'assistant_text_delta', textDelta: 'ok' } },
    });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'agent_turn_completed', reason: 'completed', turnId: msg1.params.messageId } },
    });
    await waitFor(() => !agent.turnActive);
    assert.deepEqual(successes.map((info) => info.receiptIds), [['dr-r1', 'dr-r2']]);

    adapter.submit([{ text: 'another turn', seq: 3, receiptId: 'dr-r3' }]);
    const msg2 = await waitForWrite(child, (m) => m.method === 'droid.add_user_message' && m.params.text === 'another turn');
    child.feed({ jsonrpc: '2.0', type: 'response', id: msg2.id, result: {} });
    assert.equal(adapter.cancelTurn(), true);
    const intr = await waitForWrite(child, (m) => m.method === 'droid.interrupt_session');
    child.feed({ jsonrpc: '2.0', type: 'response', id: intr.id, result: {} });
    child.feed({
      jsonrpc: '2.0', type: 'notification', method: 'droid.session_notification',
      params: { sessionId: 'dr-sess-1', notification: { type: 'droid_working_state_changed', newState: 'idle' } },
    });

    await adapter.whenIdle();
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].receiptIds, ['dr-r3']);
    assert.match(failures[0].error, /cancelled/);
    assert.ok(store.activities.some((row) => row.kind === 'agent.tool_completed' && row.metadata.toolName === 'send_message'));
    await adapter.stop();
  });

  it('resumes an existing session with droid.load_session and restores catch-up on refused turn or auth failure', async (t) => {
    const store = makeStore();
    const { agent: first, spawns: s1, workspace } = makeFixture(t, { store });
    const policyHash = first.policyHash;
    store.setGlobalSession('dr-saved', policyHash, {
      runtime: 'droid', epoch: 1, syncedThroughSeq: 3, sessionReady: true,
    });

    const p = first.start();
    const { child: c1 } = await waitForSpawn(s1);
    const loadReq = await waitForWrite(c1, (m) => m.method === 'droid.load_session');
    assert.equal(loadReq.params.sessionId, 'dr-saved');
    assert.equal(loadReq.params.disableBuiltinSkills, true);
    c1.feed({
      jsonrpc: '2.0', type: 'response', id: loadReq.id,
      result: {
        session: { messages: [{ id: '1' }, { id: '2' }] },
        settings: { modelId: 'gpt-6-sol', reasoningEffort: 'medium' },
        availableModels: SAMPLE_MODELS,
      },
    });
    await p;
    assert.equal(first.needsHistoryPrefix, false);
    await first.stop();

    const failTurn = makeFixture(t, { store: makeStore(), config: { workspace } });
    const p2 = failTurn.agent.start();
    const { child: c2 } = await waitForSpawn(failTurn.spawns);
    const init2 = await waitForWrite(c2, (m) => m.method === 'droid.initialize_session');
    c2.feed({
      jsonrpc: '2.0', type: 'response', id: init2.id,
      result: {
        sessionId: 'dr-2',
        settings: { modelId: 'gpt-6-sol', reasoningEffort: 'medium' },
        availableModels: SAMPLE_MODELS,
      },
    });
    await p2;
    failTurn.agent.deliver('trigger', 1, 'r-fail');
    const msg = await waitForWrite(c2, (m) => m.method === 'droid.add_user_message');
    c2.feed({
      jsonrpc: '2.0', type: 'response', id: msg.id,
      error: { code: -32000, message: 'Authentication failed' },
    });
    await failTurn.agent.whenIdle();
    assert.equal(failTurn.agent.needsHistoryPrefix, true);
    await failTurn.agent.stop();

    const unauth = makeFixture(t);
    const p3 = unauth.agent.start();
    const { child: c3 } = await waitForSpawn(unauth.spawns);
    const init3 = await waitForWrite(c3, (m) => m.method === 'droid.initialize_session');
    c3.feed({
      jsonrpc: '2.0', type: 'response', id: init3.id,
      error: { code: -32000, message: 'Authentication failed' },
    });
    await assert.rejects(() => p3, { code: DROID_NOT_LOGGED_IN });
  });

  it('writes Factory envelopes with the protocol version Droid reported', async (t) => {
    const { agent, child } = await startDroid(t);
    const message = await openTurn(agent, child);
    assert.deepEqual(Object.keys(message).slice(0, 4), ['jsonrpc', 'type', 'factoryApiVersion', 'factoryProtocolVersion']);
    assert.equal(message.type, 'request');
    assert.equal(message.factoryProtocolVersion, '1.376.0');
    child.feed({ jsonrpc: '2.0', type: 'request', id: 'ask-1', method: 'droid.ask_user', params: {} });
    await flush();
    const reply = parsedWrites(child).find((m) => m.id === 'ask-1');
    assert.equal(reply.type, 'response');
    assert.equal(reply.error.code, -32000);
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed' }));
    await waitFor(() => !agent.turnActive);
  });

  it('takes a refused steer back out of the turn and starts the next turn with it', async (t) => {
    const { agent, child, store, succeeded } = await startDroid(t);
    const first = await openTurn(agent, child);
    await steerInto(agent, child, 'second', 2, { error: { code: -32603, message: 'Failed to queue user message' } });
    assert.equal(agent.turnActive, true);
    assert.equal(agent.state.queued, 1);
    assert.equal(store.activities.some((row) => row.kind === 'agent.steered'), false);
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: first.params.messageId }));
    await waitFor(() => userMessages(child).length === 3);
    assert.deepEqual(succeeded.map((info) => info.inboundSeqs), [[1]]);
    assert.equal(userMessages(child)[2].params.text, 'second');
    const started = store.activities.filter((row) => row.kind === 'agent.turn_started');
    assert.deepEqual(started.map((row) => row.metadata.inboundSeqs), [[1], [2]]);
  });

  it('keeps the turn open for a steer Droid queued after its loop had ended, until Droid has run it', async (t) => {
    const { agent, child, succeeded } = await startDroid(t);
    const first = await openTurn(agent, child);
    const second = await steerInto(agent, child, 'second', 2);
    // The loop was already past its last read: Droid ends that turn and runs
    // the queued message as a loop of its own.
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: first.params.messageId }));
    child.feed(note({ type: 'droid_working_state_changed', newState: 'idle' }));
    await flush();
    assert.equal(agent.turnActive, true);
    assert.deepEqual(succeeded, []);
    child.feed(readByLoop(second));
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: second.params.messageId }));
    await waitFor(() => !agent.turnActive);
    assert.deepEqual(succeeded.map((info) => info.inboundSeqs), [[1, 2]]);
    assert.equal(userMessages(child).length, 2, 'nothing was sent twice');
  });

  it('queues a steer again when Droid never runs it', async (t) => {
    const { agent, child, succeeded } = await startDroid(t, { options: { steerSettleMs: 20 } });
    const first = await openTurn(agent, child);
    await steerInto(agent, child, 'second', 2);
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: first.params.messageId }));
    await waitFor(() => userMessages(child).length === 3);
    assert.deepEqual(succeeded.map((info) => info.inboundSeqs), [[1]]);
    assert.equal(userMessages(child)[2].params.text, 'second');
  });

  it('gets the steers an interrupt discarded back and runs them after the cancelled turn', async (t) => {
    const { agent, child, succeeded, failed } = await startDroid(t);
    const first = await openTurn(agent, child);
    const second = await steerInto(agent, child, 'second', 2);
    assert.equal(agent.cancelTurn(), true);
    await waitFor(() => parsedWrites(child).some((m) => m.method === 'droid.interrupt_session'));
    // A turn that is being cancelled takes no more input.
    agent.deliver('third', 3, 'r-3');
    await flush();
    assert.equal(userMessages(child).length, 2);
    child.feed(note({
      type: 'queued_messages_discarded', drainedRequestIds: [second.id], requestId: second.id,
      messages: [{ requestId: second.id, text: 'second' }], text: 'second',
    }));
    child.feed(note({ type: 'agent_turn_completed', reason: 'cancelled', turnId: first.params.messageId }));
    await waitFor(() => userMessages(child).length === 3);
    assert.deepEqual(failed.map((info) => [info.inboundSeqs, info.error]), [[[1], 'droid turn ended: cancelled']]);
    assert.equal(userMessages(child)[2].params.text, 'second\nthird');
    child.feed({ jsonrpc: '2.0', type: 'response', id: userMessages(child)[2].id, result: {} });
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: userMessages(child)[2].params.messageId }));
    await waitFor(() => !agent.turnActive);
    assert.deepEqual(succeeded.map((info) => info.inboundSeqs), [[2, 3]]);
  });

  it('fails a turn Droid ended for any reason other than completed, and ignores another turn\'s completion', async (t) => {
    const { agent, child, succeeded, failed } = await startDroid(t);
    await openTurn(agent, child, 'first', 1);
    child.feed(note({ type: 'agent_turn_completed', reason: 'cancelled', turnId: 'an-abandoned-turn' }));
    await flush();
    assert.equal(agent.turnActive, true, 'that completion names a message of an earlier turn');
    child.feed(note({ type: 'error', message: 'No access token available', errorType: 'Error', timestamp: 'now' }));
    child.feed(note({ type: 'agent_turn_completed', reason: 'model_authentication_failed' }));
    await waitFor(() => failed.length === 1);
    assert.match(failed[0].error, /droid is not logged in/);

    const second = await openTurn(agent, child, 'again', 2);
    child.feed(note({ type: 'error', message: 'upstream said no', errorType: 'Error', timestamp: 'now' }));
    child.feed(note({ type: 'agent_turn_completed', reason: 'model_request_rejected', turnId: second.params.messageId }));
    await waitFor(() => failed.length === 2);
    assert.equal(failed[1].error, 'droid turn ended: model_request_rejected: upstream said no');

    const third = await openTurn(agent, child, 'once more', 3);
    child.feed(note({ type: 'error', message: 'a retry that worked', errorType: 'Error', timestamp: 'now' }));
    child.feed(note({ type: 'agent_turn_completed', reason: 'completed', turnId: third.params.messageId }));
    await waitFor(() => succeeded.length === 1);
    assert.deepEqual(succeeded[0].inboundSeqs, [3]);
  });

  it('fails the opening and the steered lines together when the process dies mid-turn', async (t) => {
    const { agent, child, failed } = await startDroid(t, { options: { reconnectBaseMs: 5 } });
    await openTurn(agent, child);
    await steerInto(agent, child, 'second', 2);
    await steerInto(agent, child, 'not answered yet', 3, null);
    child.finish(1);
    await waitFor(() => failed.length === 1);
    await flush();
    assert.deepEqual(failed[0].inboundSeqs, [1, 2]);
    assert.equal(agent.sessionId, null, 'the transcript at death is unknown: never resumed');
    assert.equal(agent.state.queued, 1, 'the line Droid never answered waits for the next process');
  });
});
