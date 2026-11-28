// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { CopilotAgent } from '../src/copilot.mjs';
import { COPILOT_NOT_LOGGED_IN } from '../src/copilot-runtime.mjs';
import { RuntimeAdapter } from '../src/runtime-adapter.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 777_001;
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

  // The headless server frames every message with a Content-Length header.
  feed(...frames) { this.stdout.emit('data', frames.map(framed).join('')); }
  finish(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
  kill(signal = 'SIGTERM') { this.finish(signal === 'SIGKILL' ? 137 : 0, signal); }
}

const framed = (frame) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...frame });
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

const parsedWrites = (child) => child.writes.map((frame) => {
  const [header, body] = frame.split('\r\n\r\n');
  assert.equal(header, `Content-Length: ${Buffer.byteLength(body)}`);
  return JSON.parse(body);
});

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
    getCognitionState: () => ({ runtime: 'copilot', epoch: 1, authorityToken: 'cop-token' }),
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-copilot-test-'));
  const home = path.join(dir, 'user-home');
  const workspace = path.join(dir, 'workspace');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(home, '.copilot'), { recursive: true });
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
    copilotBin: 'copilot',
    copilotModel: '',
    copilotEffort: '',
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

  const agent = new CopilotAgent(cfg, store, quietLogger, {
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Polls across event-loop turns, and across real time for the timers a test waits on.
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    await (attempt < 200 ? flush() : new Promise((resolve) => setTimeout(resolve, 1)));
  }
  throw new Error('condition was not reached');
}

const sent = (child, method) => parsedWrites(child).filter((message) => message.method === method);

// The next request of `method` that has not been answered through here yet.
async function nextRequest(child, method) {
  child.answered ??= new Set();
  let request;
  await waitFor(() => {
    request = sent(child, method).find((message) => !child.answered.has(message.id));
    return Boolean(request);
  });
  child.answered.add(request.id);
  return request;
}

async function answer(child, method, result) {
  const request = await nextRequest(child, method);
  child.feed({ id: request.id, ...(result?.error ? { error: result.error } : { result }) });
  return request;
}

const MODELS = [
  { id: 'gpt-5', name: 'GPT-5', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  { id: 'claude-haiku-4.5', name: 'Haiku 4.5', supportedReasoningEfforts: [] },
  { id: 'local/model', name: 'local/model' },
];

// Walks the start sequence up to the model list.
async function driveStart(child, {
  sessionId = 'cop-sess-1', model = 'gpt-5', resume = null, login = { isAuthenticated: true, login: 'owner' }, models = MODELS,
} = {}) {
  await answer(child, 'ping', { message: 'pong: ov-superagent', protocolVersion: 4 });
  await answer(child, 'auth.getStatus', login);
  if (login.isAuthenticated !== true) return {};
  let opened;
  if (resume) {
    opened = await answer(child, 'session.resume', resume.error ? resume : { sessionId, modelState: { modelId: model } });
    if (!resume.error) await answer(child, 'session.getMessages', { events: resume.events ?? [] });
  }
  if (!resume || resume.error) opened = await answer(child, 'session.create', { sessionId, modelState: { modelId: model } });
  const options = await answer(child, 'session.options.update', {});
  const approve = await answer(child, 'session.permissions.setApproveAll', { success: true });
  await answer(child, 'session.model.list', { list: models });
  return { opened, options, approve };
}

async function startCopilot(t, fixtureOptions = {}, startOptions = {}) {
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
  await driveStart(child, startOptions);
  await started;
  t.after(() => fixture.agent.stop());
  return { ...fixture, child, succeeded, failed };
}

const event = (type, data = {}, sessionId = 'cop-sess-1') => ({
  method: 'session.event', params: { sessionId, event: { id: `${type}-${Math.random()}`, type, data } },
});

// Deliver a line and have Copilot take it.
async function send(agent, child, text, seq, result = { messageId: `msg-${seq}` }) {
  agent.deliver(text, seq, `r-${seq}`);
  const request = await nextRequest(child, 'session.send');
  if (result) {
    child.feed({ id: request.id, ...(result.error ? { error: result.error } : { result }) });
    await flush();
  }
  return request;
}


describe('CopilotAgent headless backend', () => {
  it('launches the headless server in an isolated COPILOT_HOME and opens a session with the policy, the MCP server and blanket approval', async (t) => {
    const { agent, spawns, dataDir, home } = makeFixture(t, {
      config: { copilotModel: 'gpt-5', copilotEffort: 'high' },
    });
    fs.writeFileSync(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({
      mcpServers: { openviking: { command: 'ov' }, 'user-mcp': { command: 'user' } },
    }));

    const startPromise = agent.start();
    const { child, args, options } = await waitForSpawn(spawns);
    assert.deepEqual(args, [
      '--headless', '--stdio', '--no-auto-update',
      '--disable-builtin-mcps', '--no-custom-instructions', '--disable-client-telemetry',
    ]);
    assert.equal(options.env.COPILOT_HOME, path.join(dataDir, 'copilot', 'home'));
    assert.equal(options.env.COPILOT_DISABLE_LOGIN_SHELL_ENV, '1');
    const sanitizedMcp = JSON.parse(fs.readFileSync(path.join(options.env.COPILOT_HOME, 'mcp-config.json'), 'utf8'));
    assert.deepEqual(Object.keys(sanitizedMcp.mcpServers), ['user-mcp']);

    const { opened, options: sessionOptions, approve } = await driveStart(child, { model: 'gpt-5' });
    assert.deepEqual(parsedWrites(child).slice(0, 3).map((message) => message.method), ['ping', 'auth.getStatus', 'session.create']);
    assert.equal(opened.params.model, 'gpt-5');
    assert.equal(opened.params.workingDirectory, agent.config.workspace);
    assert.deepEqual(opened.params.systemMessage, { mode: 'append', content: agent.systemPrompt });
    assert.deepEqual(Object.keys(opened.params.mcpServers), ['personal_agent']);
    assert.equal(opened.params.mcpServers.personal_agent.type, 'stdio');
    assert.ok(opened.params.mcpServers.personal_agent.args.includes('--authority'));
    assert.equal(opened.params.requestPermission, false);
    assert.equal(opened.params.requestUserInput, false);
    assert.equal(opened.params.enableConfigDiscovery, true);
    assert.deepEqual(sessionOptions.params, { sessionId: 'cop-sess-1', skipCustomInstructions: true });
    assert.deepEqual(approve.params, { sessionId: 'cop-sess-1', enabled: true });

    // The configured effort is one the model has: it is set with the model.
    const switched = await answer(child, 'session.model.switchTo', {
      status: 'applied', modelState: { modelId: 'gpt-5', reasoningEffort: 'high' },
    });
    assert.deepEqual(switched.params, { sessionId: 'cop-sess-1', modelId: 'gpt-5', reasoningEffort: 'high' });
    await startPromise;

    assert.equal(agent.sessionId, 'cop-sess-1');
    assert.equal(agent.resolvedModel, 'gpt-5');
    assert.equal(agent.sessionEffort, 'high');
    assert.equal(agent.capabilities.activeInput, 'steer');
    assert.equal(agent.policyVersion, 'copilot-headless-v1');
    const listed = agent.listModels();
    await answer(child, 'session.model.list', { list: MODELS });
    assert.deepEqual(await listed, [
      { id: 'gpt-5', displayName: 'GPT-5', isDefault: true, effortsKnown: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'claude-haiku-4.5', displayName: 'Haiku 4.5', effortsKnown: true, efforts: [] },
      { id: 'local/model', displayName: 'local/model', effortsKnown: false, efforts: [] },
    ]);
    await agent.stop();
  });

  it('asks a model without reasoning efforts for none, and refuses an effort it does not have', async (t) => {
    const { agent, child } = await startCopilot(t, {
      config: { copilotModel: 'claude-haiku-4.5', copilotEffort: 'medium' },
    }, { model: 'claude-haiku-4.5' });
    assert.equal(sent(child, 'session.model.switchTo').length, 0);
    assert.throws(() => agent.setEffort('high'), /does not support/);
  });

  it('remembers a model that refuses the effort as taking none, without failing the start', async (t) => {
    const fixture = makeFixture(t, { config: { copilotModel: 'local/model', copilotEffort: 'medium' } });
    const started = fixture.agent.start();
    const { child } = await waitForSpawn(fixture.spawns);
    await driveStart(child, { model: 'local/model' });
    await answer(child, 'session.model.switchTo', {
      error: { code: -32603, message: 'Request session.model.switchTo failed with message: Model local/model does not support reasoning effort' },
    });
    await started;
    t.after(() => fixture.agent.stop());
    const entry = fixture.agent.modelCatalog.find((model) => model.id === 'local/model');
    assert.deepEqual([entry.effortsKnown, entry.efforts], [true, []]);
    assert.throws(() => fixture.agent.setEffort('high'), /does not support/);
  });

  it('switches model and effort before the next turn with session.model.switchTo', async (t) => {
    const { agent, child, succeeded } = await startCopilot(t, { config: { copilotModel: 'gpt-5', copilotEffort: '' } });
    const adapter = new RuntimeAdapter('copilot', agent);
    adapter.applySettings({ model: 'claude-haiku-4.5', effort: 'high' });
    agent.deliver('hello', 1, 'r-1');
    const switched = await answer(child, 'session.model.switchTo', { status: 'applied', modelState: { modelId: 'claude-haiku-4.5' } });
    assert.deepEqual(switched.params, { sessionId: 'cop-sess-1', modelId: 'claude-haiku-4.5' }, 'a model without efforts gets none');
    const request = await nextRequest(child, 'session.send');
    child.feed({ id: request.id, result: { messageId: 'msg-1' } }, event('session.idle'));
    await waitFor(() => succeeded.length === 1);
    assert.equal(agent.resolvedModel, 'claude-haiku-4.5');
  });

  it('refuses a model that is not in Copilot\'s list, at the start and on a switch, because the server checks neither', async (t) => {
    const gone = makeFixture(t, { config: { copilotModel: 'removed-model' } });
    const started = gone.agent.start();
    const { child: goneChild } = await waitForSpawn(gone.spawns);
    await driveStart(goneChild, { model: 'removed-model' });
    await assert.rejects(() => started, { code: 'MODEL_UNAVAILABLE', message: 'Unknown model: removed-model' });

    const failed = [];
    const { agent, child } = await startCopilot(t, { options: { onTurnFailed: (info) => failed.push(info) } });
    agent.applySettings({ model: 'also-gone' });
    agent.deliver('hello', 1, 'r-1');
    await answer(child, 'session.model.list', { list: MODELS });
    await waitFor(() => failed.length === 1);
    assert.match(failed[0].error, /Unknown model: also-gone/);
    assert.equal(sent(child, 'session.model.switchTo').length, 0);
    assert.equal(sent(child, 'session.send').length, 0);
  });

  it('fails the start with COPILOT_NOT_LOGGED_IN when the server is not signed in, and names a server that is too old', async (t) => {
    const first = makeFixture(t);
    const started = first.agent.start();
    const { child } = await waitForSpawn(first.spawns);
    await driveStart(child, { login: { isAuthenticated: false, statusMessage: 'Not authenticated' } });
    await assert.rejects(() => started, { code: COPILOT_NOT_LOGGED_IN });
    assert.equal(sent(child, 'session.create').length, 0);

    const second = makeFixture(t);
    const startedOld = second.agent.start();
    const { child: old } = await waitForSpawn(second.spawns);
    await answer(old, 'ping', { message: 'pong', protocolVersion: 2 });
    await assert.rejects(() => startedOld, /headless protocol 2 is older than 3/);
  });

  it('runs a turn from session.send to session.idle and records its tool calls and notes', async (t) => {
    const { agent, child, store, succeeded } = await startCopilot(t);
    const request = await send(agent, child, 'first', 1);
    assert.deepEqual(request.params, { sessionId: 'cop-sess-1', prompt: 'first' });
    assert.equal(agent.turnActive, true);
    child.feed(
      event('user.message', { content: 'first', messageId: 'msg-1', delivery: 'idle' }),
      event('assistant.turn_start', { turnId: '0' }),
      event('tool.execution_start', { toolCallId: 'tc-1', toolName: 'personal_agent-send_message', mcpToolName: 'send_message', arguments: { chat_id: 'oc_1' } }),
      event('tool.execution_complete', { toolCallId: 'tc-1', success: true, result: { content: 'sent' } }),
      event('assistant.message_delta', { messageId: 'a-1', deltaContent: 'do' }),
      event('assistant.message_delta', { messageId: 'a-1', deltaContent: 'ne' }),
      event('assistant.message', { messageId: 'a-1', content: 'done' }),
      event('assistant.message', { messageId: 'a-2', content: ' and dusted' }),
      event('tool.execution_start', { toolCallId: 'tc-2', toolName: 'bash', arguments: { command: 'false' } }),
      event('tool.execution_complete', { toolCallId: 'tc-2', success: false, error: { message: 'exit 1' } }),
      event('session.idle', { mode: 'interactive' }, 'another-session'),
    );
    await flush();
    assert.equal(agent.turnActive, true, 'another session going idle is not this turn');
    child.feed(event('session.idle', { mode: 'interactive' }));
    await waitFor(() => succeeded.length === 1);
    assert.deepEqual(succeeded[0], { inboundSeqs: [1], receiptIds: ['r-1'] });
    const rows = store.activities.map((row) => [row.kind, row.status ?? null, row.summary ?? null]);
    assert.deepEqual(rows.filter(([kind]) => kind !== 'agent.turn_started'), [
      ['agent.tool_called', 'RUNNING', 'send_message'],
      ['agent.tool_completed', 'COMPLETED', 'send_message'],
      ['agent.note', null, 'done and dusted'],
      ['agent.tool_called', 'RUNNING', 'bash'],
      ['agent.tool_completed', 'FAILED', 'bash'],
      ['agent.turn_completed', 'completed', null],
    ]);
    assert.equal(store.activities.find((row) => row.kind === 'agent.tool_completed' && row.status === 'FAILED').metadata.error, 'exit 1');
  });

  it('steers a mid-turn message with session.send mode immediate, and the turn ends at the one session.idle', async (t) => {
    const store = makeStore();
    store.cognitionJournalSeqForInbound = (seq) => seq * 10;
    const { agent, child, succeeded } = await startCopilot(t, { store });
    await send(agent, child, 'first', 1);
    assert.equal(agent.tryStartBatch([{ text: 'racer', seq: 9 }]), false, 'a claim never steers');
    const steer = await send(agent, child, 'second', 2, null);
    assert.deepEqual(steer.params, { sessionId: 'cop-sess-1', prompt: 'second', mode: 'immediate' });
    assert.equal(agent.state.queued, 0);
    assert.equal(store.activities.some((row) => row.kind === 'agent.steered'), false, 'not before Copilot has taken it');
    child.feed({ id: steer.id, result: { messageId: 'msg-2' } });
    await flush();
    const steered = store.activities.filter((row) => row.kind === 'agent.steered');
    assert.deepEqual(steered.map((row) => [row.summary, row.inboundSeq, row.metadata]), [
      ['second', 2, { runtime: 'copilot', input: 'second', historyChars: 0, inboundSeqs: [2] }],
    ]);
    assert.equal(store.getGlobalSession().syncedThroughSeq, 0, 'nothing accepted before the turn ends');
    child.feed(event('user.message', { content: 'second', messageId: 'msg-2', delivery: 'steering' }), event('session.idle'));
    await waitFor(() => succeeded.length === 1);
    assert.deepEqual(succeeded[0].inboundSeqs, [1, 2]);
    assert.equal(store.getGlobalSession().syncedThroughSeq, 20);
    assert.equal(sent(child, 'session.send').length, 2, 'nothing was sent twice');
  });

  it('reads a steer by where its answer stands on the pipe relative to session.idle', async (t) => {
    const { agent, child, succeeded } = await startCopilot(t);
    // Answer and idle in one read: the idle is after the answer, so it covers the message.
    await send(agent, child, 'first', 1);
    const inTime = await send(agent, child, 'second', 2, null);
    child.feed({ id: inTime.id, result: { messageId: 'msg-2' } }, event('session.idle'));
    await waitFor(() => succeeded.length === 1);
    assert.deepEqual(succeeded[0].inboundSeqs, [1, 2]);

    // Idle first, answer after it: Copilot took the message into a run of
    // its own, and the turn lasts until that run is idle.
    await send(agent, child, 'third', 3);
    const late = await send(agent, child, 'fourth', 4, null);
    child.feed(event('session.idle'), { id: late.id, result: { messageId: 'msg-4' } });
    await flush();
    assert.equal(agent.turnActive, true);
    assert.equal(succeeded.length, 1);
    child.feed(event('session.idle'));
    await waitFor(() => succeeded.length === 2);
    assert.deepEqual(succeeded[1].inboundSeqs, [3, 4]);
    assert.equal(sent(child, 'session.send').length, 4);
  });

  it('puts a steer Copilot refuses back at the head of the queue for the next turn', async (t) => {
    const { agent, child, store, succeeded } = await startCopilot(t);
    await send(agent, child, 'first', 1);
    await send(agent, child, 'second', 2, { error: { code: -32603, message: 'Request session.send failed' } });
    assert.equal(agent.turnActive, true);
    assert.equal(agent.state.queued, 1);
    assert.equal(store.activities.some((row) => row.kind === 'agent.steered'), false);
    child.feed(event('session.idle'));
    const next = await nextRequest(child, 'session.send');
    assert.deepEqual(next.params, { sessionId: 'cop-sess-1', prompt: 'second' });
    assert.deepEqual(succeeded.map((info) => info.inboundSeqs), [[1]]);
    child.feed({ id: next.id, result: { messageId: 'msg-2' } }, event('session.idle'));
    await waitFor(() => succeeded.length === 2);
    assert.deepEqual(succeeded[1].inboundSeqs, [2]);
  });

  it('cancels with session.abort, takes no steer while cancelling, and ends the turn at the aborted idle', async (t) => {
    const { agent, child, failed, succeeded } = await startCopilot(t);
    const adapter = new RuntimeAdapter('copilot', agent);
    assert.equal(adapter.cancelTurn(), false, 'nothing to cancel while idle');
    await send(agent, child, 'first', 1);
    child.feed(event('session.idle', { aborted: true }));
    await flush();
    assert.equal(agent.turnActive, true, 'an abort nobody here asked for ended an earlier run');
    assert.equal(adapter.cancelTurn(), true);
    const abort = await answer(child, 'session.abort', { success: true });
    assert.deepEqual(abort.params, { sessionId: 'cop-sess-1' });
    agent.deliver('waiting meanwhile', 2, 'r-2');
    await flush();
    assert.equal(sent(child, 'session.send').length, 1);
    assert.equal(agent.state.queued, 1);
    child.feed(event('abort', { reason: 'user_initiated' }), event('session.idle', { aborted: true }));
    await waitFor(() => failed.length === 1);
    assert.deepEqual([failed[0].inboundSeqs, failed[0].error], [[1], 'copilot turn ended: cancelled']);
    const next = await nextRequest(child, 'session.send');
    assert.equal(next.params.prompt, 'waiting meanwhile');
    assert.equal(next.params.mode, undefined);
    child.feed({ id: next.id, result: { messageId: 'msg-2' } }, event('session.idle'));
    await waitFor(() => succeeded.length === 1);
  });

  it('ends a cancelled turn that never goes idle, because a background command is still running', async (t) => {
    const { agent, child, failed } = await startCopilot(t, { options: { idleSettleMs: 20 } });
    await send(agent, child, 'first', 1);
    assert.equal(agent.cancelTurn(), true);
    await answer(child, 'session.abort', { success: true });
    child.feed(event('abort', { reason: 'user_initiated' }));
    await waitFor(() => failed.length === 1);
    assert.equal(failed[0].error, 'copilot turn ended: cancelled');
  });

  it('holds the next run back until an abandoned turn\'s abort has answered', async (t) => {
    const abandoned = [];
    const { agent, child, succeeded } = await startCopilot(t, { options: { onTurnAbandoned: (info) => abandoned.push(info) } });
    await send(agent, child, 'first', 1);
    await agent.interruptTurn();
    assert.deepEqual(abandoned.map((info) => info.inboundSeqs), [[1]]);
    agent.deliver('second', 2, 'r-2');
    await flush();
    assert.equal(sent(child, 'session.send').length, 1, 'its idle would end the new turn');
    child.feed(event('session.idle', { aborted: true }));
    await answer(child, 'session.abort', { success: true });
    const next = await nextRequest(child, 'session.send');
    assert.equal(next.params.prompt, 'second');
    child.feed({ id: next.id, result: { messageId: 'msg-2' } }, event('session.idle'));
    await waitFor(() => succeeded.length === 1);
  });

  it('fails a turn on session.error, with or without the idle that follows it', async (t) => {
    const { agent, child, failed } = await startCopilot(t, { options: { idleSettleMs: 20 } });
    await send(agent, child, 'first', 1);
    child.feed(event('session.error', { errorType: 'query', message: 'Execution failed: Model "x" is not available.' }), event('session.idle'));
    await waitFor(() => failed.length === 1);
    assert.match(failed[0].error, /Model "x" is not available/);

    await send(agent, child, 'second', 2);
    child.feed(event('session.error', { errorType: 'authentication', errorCode: 'no_account', message: 'This session is not signed in.' }));
    await waitFor(() => failed.length === 2);
    assert.match(failed[1].error, /copilot is not logged in/);
  });

  it('restores the journal catch-up when Copilot refuses the opening message', async (t) => {
    const { agent, child, failed } = await startCopilot(t);
    assert.equal(agent.needsHistoryPrefix, true);
    await send(agent, child, 'first', 1, { error: { code: -32603, message: 'Request session.send failed with message: Session not found' } });
    await waitFor(() => failed.length === 1);
    assert.equal(agent.needsHistoryPrefix, true);
    assert.equal(agent.turnActive, false);
  });

  it('declines a request the server makes of this unattended client', async (t) => {
    const { child, store } = await startCopilot(t);
    child.feed({ id: 7, method: 'userInput.request', params: { question: 'secret-prompt' } });
    await flush();
    const reply = parsedWrites(child).find((message) => message.id === 7);
    assert.equal(reply.error.code, -32601);
    assert.deepEqual(store.activities.map((row) => [row.kind, row.metadata.method]), [['agent.interaction_declined', 'userInput.request']]);
    assert.doesNotMatch(JSON.stringify(store.activities), /secret-prompt/);
  });

  it('resumes with session.resume, replays the journal into an empty transcript, and opens a fresh session when the resume fails', async (t) => {
    const store = makeStore();
    const first = makeFixture(t, { store });
    store.setGlobalSession('cop-saved', first.agent.policyHash, { runtime: 'copilot', epoch: 1, syncedThroughSeq: 3, sessionReady: true });
    const started = first.agent.start();
    const { child } = await waitForSpawn(first.spawns);
    const { opened } = await driveStart(child, {
      sessionId: 'cop-saved', resume: { events: [{ type: 'user.message' }, { type: 'assistant.message' }, { type: 'session.start' }] },
    });
    await started;
    assert.equal(opened.method, 'session.resume');
    assert.equal(opened.params.sessionId, 'cop-saved');
    assert.deepEqual(opened.params.systemMessage, { mode: 'append', content: first.agent.systemPrompt });
    assert.equal(sent(child, 'session.create').length, 0);
    assert.equal(first.agent.sessionId, 'cop-saved');
    assert.equal(first.agent.needsHistoryPrefix, false);
    await first.agent.stop();

    const emptyStore = makeStore();
    const empty = makeFixture(t, { store: emptyStore });
    emptyStore.setGlobalSession('cop-empty', empty.agent.policyHash, { runtime: 'copilot', epoch: 1, syncedThroughSeq: 0, sessionReady: true });
    const startedEmpty = empty.agent.start();
    const { child: emptyChild } = await waitForSpawn(empty.spawns);
    await driveStart(emptyChild, { sessionId: 'cop-empty', resume: { events: [] } });
    await startedEmpty;
    assert.equal(empty.agent.needsHistoryPrefix, true, 'nothing was replayed: the journal has to be');
    await empty.agent.stop();

    const lostStore = makeStore();
    const lost = makeFixture(t, { store: lostStore });
    lostStore.setGlobalSession('cop-lost', lost.agent.policyHash, { runtime: 'copilot', epoch: 1, syncedThroughSeq: 3, sessionReady: true });
    const startedLost = lost.agent.start();
    const { child: lostChild } = await waitForSpawn(lost.spawns);
    await driveStart(lostChild, {
      sessionId: 'cop-fresh',
      resume: { error: { code: -32603, message: 'Request session.resume failed with message: Failed to load session events: Session not found: cop-lost' } },
    });
    await startedLost;
    assert.equal(lost.agent.sessionId, 'cop-fresh');
    assert.equal(lost.agent.needsHistoryPrefix, true);
    await lost.agent.stop();
  });

  it('fails the opening and the steered lines together when the process dies mid-turn', async (t) => {
    const { agent, child, failed } = await startCopilot(t, { options: { reconnectBaseMs: 5 } });
    await send(agent, child, 'first', 1);
    await send(agent, child, 'second', 2);
    await send(agent, child, 'not answered yet', 3, null);
    child.finish(1);
    await waitFor(() => failed.length === 1);
    await flush();
    assert.deepEqual(failed[0].inboundSeqs, [1, 2]);
    assert.equal(agent.sessionId, null, 'the transcript at death is unknown: never resumed');
    assert.equal(agent.state.queued, 1, 'the line Copilot never answered waits for the next process');
  });
});
