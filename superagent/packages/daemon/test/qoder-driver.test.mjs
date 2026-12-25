// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createQoderDriver } from '../src/runtime/drivers/qoder.mjs';
import { discoverQoderModels, qoderModelEntries } from '../src/qoder-runtime.mjs';
import { removeTempDir } from './safe-rm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const HOST_EVENTS = [
  'modelWorking', 'text', 'note', 'thinking', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged',
  'openVikingLoaded', 'contextCompacted', 'fatal',
];
const LAUNCH = { authorityToken: 'token', systemPrompt: 'POLICY', resume: null, model: '' };
const RESULT_USAGE = { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 7 };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const dirs = [];
after(() => dirs.forEach(removeTempDir));

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-driver-test-'));
  dirs.push(dir);
  return dir;
}

// A driver attached to a scripted `qoderclicn --sdk` daemon. `seen` is what
// the driver told the engine; `written` is the other end of the pipe.
function attachDriver({ launch = {}, controlTimeoutMs = 1_000, attachFirst = false, config: overrides = {} } = {}) {
  const workspace = tempDir();
  const dir = tempDir();
  const bin = path.join(dir, 'qoderclicn');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  const config = {
    qoderBin: bin,
    workspace,
    profile: 'test-profile',
    connectors: [],
    actionMcpPath: path.join(dir, 'mcp.mjs'),
    actionSocketPath: path.join(dir, 'actions.sock'),
    ...overrides,
  };
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const checked = [];
  const driver = createQoderDriver({
    config,
    logger: quietLogger,
    host,
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs },
    probe: async (command, args, env) => {
      checked.push({ command, args, env });
      return { stdout: '1.1.104\n', stderr: '' };
    },
  });
  const written = [];
  const trace = [];
  const io = { write: (text) => written.push(JSON.parse(text)), trace: (direction, frame) => trace.push([direction, frame]) };
  if (attachFirst) driver.attach(io);
  const launched = driver.launch({ dir, ...LAUNCH, ...launch });
  if (!attachFirst) driver.attach(io);
  const feed = async (message) => {
    driver.receive(`${JSON.stringify(message)}\n`);
    await settle();
  };
  const daemonFrames = (type) => written.filter((frame) => frame.type === 'control_request' && frame.request.type === `daemon.${type}`);
  const sessionFrames = (subtype) => written.filter((frame) => frame.type === 'control_request'
    && (frame.request.subtype === subtype || frame.request.type === subtype));
  const answerDaemon = (frame, response = {}) => feed({
    type: 'control_response',
    response: { subtype: 'success', request_id: frame.request_id, response },
  });
  const answerSession = (frame, response = {}) => feed({
    type: 'control_response',
    session_id: 'sid-1',
    response: { subtype: 'success', request_id: frame.request_id, response },
  });
  return {
    driver, config, workspace, seen, written, trace, launched, checked, feed,
    daemonFrames, sessionFrames, answerDaemon, answerSession,
  };
}

async function connected(options = {}) {
  const context = attachDriver(options);
  const initializing = context.driver.connect();
  const initialize = context.daemonFrames('initialize').at(-1);
  await context.answerDaemon(initialize, {
    daemon_protocol_version: 2,
    daemon_version: '1.1.104',
    capabilities: ['multi_session_v2'],
  });
  const connectedInfo = await initializing;
  return { ...context, connect: connectedInfo };
}

async function opened(options = {}) {
  const context = await connected(options);
  const opening = context.driver.open();
  const openSession = context.daemonFrames('open_session').at(-1);
  await settle();
  await context.answerDaemon(openSession, { session_id: 'sid-1' });
  const initialize = context.sessionFrames('initialize').at(-1);
  await context.answerSession(initialize, { commands: [] });
  const session = await opening;
  return { ...context, session, openSession, initialize };
}

describe('qoder driver', () => {
  it('records the logical MCP call and its nested arguments through the CLI mcp_call wrapper', async () => {
    const context = await opened();
    context.driver.prompt('make a timer', { acknowledged() {}, ended() {} });
    const input = { schedule: { type: 'once', run_at: '2030-01-01T00:00:00Z' },
      delivery: { source: 'probe', chat_id: 'dm-owner' }, text: 'TIMER-CODE' };
    await context.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wrapped-1',
      name: 'mcp_call', input: { toolName: 'mcp__personal_agent__create_timer', arguments: input } }] } });
    assert.deepEqual(context.seen.find(([name]) => name === 'toolCalled'), ['toolCalled', {
      id: 'wrapped-1', name: 'mcp__personal_agent__create_timer', label: 'mcp_call', input,
    }]);
    await context.feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'wrapped-1', content: 'ok' }] } });
    assert.deepEqual(context.seen.find(([name]) => name === 'toolEnded'), ['toolEnded', {
      id: 'wrapped-1', failed: false, output: 'ok',
    }]);
  });

  it('keeps MCP discovery separate from an actual tool invocation', async () => {
    const context = await opened();
    context.driver.prompt('find a tool', { acknowledged() {}, ended() {} });
    const input = { toolName: 'mcp__personal_agent__create_timer' };
    await context.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'discovery-1',
      name: 'mcp_get', input }] } });
    assert.deepEqual(context.seen.find(([name]) => name === 'toolCalled'), ['toolCalled', {
      id: 'discovery-1', name: 'mcp_get', input,
    }]);
  });

  it('imports ordinary MCP servers, removes OpenViking by name and command, and reserves Core authority', async () => {
    const file = path.join(tempDir(), 'mcp.json');
    const servers = {
      bench_control: { command: 'node', args: ['control.mjs'] },
      openviking: { command: 'node', args: ['impostor.mjs'] },
      disguised: { command: 'uvx', args: ['openviking', 'mcp'] },
      personal_agent: { command: 'impostor' },
    };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
    const context = await opened({ config: { qoderMcpConfig: file } });
    const args = context.openSession.request.worker_args;
    const generated = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
    assert.deepEqual(Object.keys(generated.mcpServers).sort(), ['bench_control', 'personal_agent']);
    assert.deepEqual(generated.mcpServers.bench_control, servers.bench_control);
    assert.notEqual(generated.mcpServers.personal_agent.command, 'impostor');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers, servers);
  });

  it('reports a structured model status to fallback even when the error text names no outage', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('hello', { acknowledged() {}, ended: value => ended.push(value) });
    await context.feed({ type: 'error_notification', session_id: 'sid-1', status_code: 429,
      error_code: 'rate_limit_error', message: 'request rejected by the test gateway' });
    await context.feed({ type: 'result', session_id: 'sid-1', subtype: 'error_during_execution',
      is_error: true, result: 'request rejected by the test gateway' });
    assert.deepEqual(ended[0].error.failure, { status: 429, code: 'RATE_LIMIT_ERROR' });
  });

  it('does not fail a successful turn after a recovered error notification', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('hello', { acknowledged() {}, ended: value => ended.push(value) });
    await context.feed({ type: 'error_notification', session_id: 'sid-1', status_code: 429 });
    await context.feed({ type: 'result', session_id: 'sid-1', subtype: 'success' });
    assert.equal(ended[0].error, null);
  });

  it('keeps the reported status when a later error notification names none', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('hello', { acknowledged() {}, ended: value => ended.push(value) });
    await context.feed({ type: 'error_notification', session_id: 'sid-1', status_code: 429,
      error_code: 'rate_limit_error', message: 'request rejected by the test gateway' });
    await context.feed({ type: 'error_notification', session_id: 'sid-1', message: 'still failing' });
    await context.feed({ type: 'result', session_id: 'sid-1', subtype: 'error_during_execution',
      is_error: true, result: 'request rejected by the test gateway' });
    assert.deepEqual(ended[0].error.failure, { status: 429, code: 'RATE_LIMIT_ERROR' });
  });

  it('extracts the actual CLI proxy tunnel status without treating arbitrary numbers as status codes', async () => {
    for (const [detail, expected] of [
      ['Proxy refused to open a tunnel: 429 Rejected', { status: 429 }],
      ['Proxy refused to open a tunnel: 403 Forbidden', { status: 403 }],
      ['request rejected by the test gateway (429)', null],
    ]) {
      const context = await opened();
      const ended = [];
      context.driver.prompt('hello', { acknowledged() {}, ended: value => ended.push(value) });
      await context.feed({ type: 'result', session_id: 'sid-1', subtype: 'error_during_execution',
        is_error: true, errors: [detail] });
      assert.deepEqual(ended[0].error.failure, expected);
    }
  });

  it('connects with the engine attach-before-launch order', async () => {
    const context = await connected({ attachFirst: true });
    assert.equal(context.connect.version, '1.1.104');
    assert.equal(context.daemonFrames('initialize').length, 1);
  });

  it('preflights the CLI version and launches the daemon with the isolation env', async () => {
    const context = attachDriver();
    await context.driver.preflight();
    assert.deepEqual(context.checked[0].args, ['--version']);
    assert.match(context.launched.command, /qoderclicn/);
    assert.deepEqual(context.launched.args, ['--sdk']);
    assert.equal(context.launched.env.QODER_AGENT_SDK_DAEMON, '1');
    assert.equal(context.launched.env.QODER_AGENT_SDK_ENTRYPOINT, 'sdk-ts');
    assert.equal(context.launched.env.NODE_OPTIONS, undefined);
  });

  it('initializes the daemon and reports the version, steering and all', async () => {
    const context = await connected();
    assert.deepEqual(context.connect, { version: '1.1.104', steer: true });
    const initialize = context.daemonFrames('initialize')[0];
    assert.equal(initialize.request.daemon_protocol_version, 2);
    assert.equal(initialize.request.sdk_version, '1.0.61');
    assert.deepEqual(initialize.request.capabilities, ['multi_session_v2']);
    assert.deepEqual(initialize.request.auth, { type: 'qodercli' });
  });

  it('opens a fresh session with an isolated worker and the appended policy', async () => {
    const context = await opened();
    assert.match(context.session.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(context.session.ready, undefined);
    assert.deepEqual(context.openSession.request.cwd, context.workspace);
    const args = context.openSession.request.worker_args;
    assert.ok(args.includes('--setting-sources'));
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.ok(args.includes('--disable-builtin-skills'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes('--permission-mode'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.ok(args.includes('--session-id'));
    assert.equal(args[args.indexOf('--session-id') + 1], context.session.sessionId);
    assert.ok(!args.includes('--resume'));
    const mcpConfig = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
    assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['personal_agent']);
    assert.equal(context.initialize.request.appendSystemPrompt, 'POLICY');
    assert.equal(context.initialize.request.modelPolicyProvider, false);
  });

  it('reports the current session compact boundary without forwarding the summary', async () => {
    const { driver, feed, seen } = await opened();
    const boundary = { type: 'system', subtype: 'compact_boundary', session_id: 'sid-1' };
    await feed({ ...boundary, session_id: 'other' });
    await feed({ ...boundary, agent_id: 'child' });
    await feed({ ...boundary, subtype: 'status', status: 'compacting' });
    assert.ok(!seen.some(([name]) => name === 'contextCompacted'));
    await feed(boundary);
    assert.deepEqual(seen.pop(), ['contextCompacted', undefined]);
    driver.prompt('hello', { acknowledged() {}, ended() {} });
    await feed(boundary);
    assert.deepEqual(seen.at(-1), ['contextCompacted', undefined]);
  });

  it('settles a turn from its result, with usage and the model working', async () => {
    const context = await opened();
    const handle = {
      acknowledged: () => context.seen.push(['acknowledged']),
      ended: (outcome) => context.seen.push(['ended', outcome]),
    };
    context.driver.prompt('hello', handle);
    const user = context.written.filter((frame) => frame.type === 'user').at(-1);
    assert.equal(user.session_id, 'sid-1');
    assert.equal(user.message.content[0].text, 'hello');

    await context.feed({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'Auto' });
    assert.deepEqual(context.seen.find(([name]) => name === 'acknowledged'), ['acknowledged']);
    assert.deepEqual(context.seen.find(([name]) => name === 'settingsChanged'), ['settingsChanged', { model: 'Auto' }]);

    await context.feed({
      type: 'assistant',
      session_id: 'sid-1',
      message: { content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'hi' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file: 'a' } },
      ] },
    });
    assert.deepEqual(context.seen.filter(([name]) => name === 'thinking'), [['thinking', 'hmm']]);
    assert.deepEqual(context.seen.filter(([name]) => name === 'note'), [['note', 'hi']]);
    assert.deepEqual(context.seen.filter(([name]) => name === 'toolCalled'), [['toolCalled', { id: 't1', name: 'Read', input: { file: 'a' } }]]);
    assert.deepEqual(context.seen.filter(([name]) => name === 'modelWorking').at(-1), ['modelWorking', false]);

    await context.feed({
      type: 'user',
      session_id: 'sid-1',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file', is_error: false }] },
    });
    assert.deepEqual(context.seen.filter(([name]) => name === 'toolEnded'), [['toolEnded', { id: 't1', failed: false, output: 'file' }]]);

    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1', usage: RESULT_USAGE });
    const ended = context.seen.find(([name]) => name === 'ended');
    assert.deepEqual(ended, ['ended', { error: null }]);
    assert.deepEqual(context.seen.find(([name]) => name === 'usage'), ['usage', {
      inputScope: 'turn', inputTokens: 16, cachedInputTokens: 4, outputTokens: 7,
    }]);
  });

  it('ends a failed turn with the daemon report', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('hello', { acknowledged() {}, ended: (outcome) => ended.push(outcome) });
    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-1', result: 'Not logged in · Please run /login before using Qoder models' });
    assert.equal(ended.length, 1);
    assert.match(ended[0].error.message, /Not logged in/);
    assert.equal(ended[0].error.kind, 'auth');
  });

  it('interrupts in place and resolves cancel at the interrupted turn result', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('count', { acknowledged() {}, ended: (outcome) => ended.push(outcome) });
    const cancelling = context.driver.cancel();
    const interrupt = context.sessionFrames('interrupt').at(-1);
    assert.ok(interrupt);
    await context.answerSession(interrupt, { still_queued: [] });
    let resolved = false;
    cancelling.then(() => { resolved = true; });
    await settle();
    assert.equal(resolved, false, 'cancel waits for the turn to let go');
    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-1' });
    assert.equal(resolved, true);
    assert.equal(ended.length, 1);
  });

  it('steers input into the live turn at the message lifecycle', async () => {
    const context = await opened();
    const outcome = [];
    const steerHandle = { taken: () => outcome.push('taken'), dropped: (error) => outcome.push(`dropped: ${error.message}`) };
    context.driver.prompt('first', { acknowledged() {}, ended() {} });
    const opening = context.written.filter((frame) => frame.type === 'user').at(-1);
    assert.ok(opening.uuid, 'the turn names the message it sent');
    assert.equal(context.driver.canSteer(), true);

    context.driver.steer('correction', steerHandle);
    const steer = context.written.filter((frame) => frame.type === 'user').at(-1);
    assert.notEqual(steer.uuid, opening.uuid);
    assert.equal(steer.message.content[0].text, 'correction');
    assert.deepEqual(outcome, [], 'written is not read yet');

    await context.feed({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'queued', session_id: 'sid-1' });
    assert.deepEqual(outcome, [], 'the worker only holds it');
    await context.feed({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'started', session_id: 'sid-1' });
    assert.deepEqual(outcome, ['taken']);

    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1' });
    assert.deepEqual(outcome, ['taken'], 'a steer is settled once');
  });

  it('keeps the turn open for a steer the worker held, and answers it in a run of its own', async () => {
    const context = await opened();
    const outcome = [];
    let ended = 0;
    context.driver.prompt('one', { acknowledged() {}, ended() { ended++; } });
    context.driver.steer('late', { taken: () => outcome.push('taken'), dropped: () => outcome.push('dropped') });
    const steer = context.written.filter((frame) => frame.type === 'user').at(-1);
    await context.feed({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'queued', session_id: 'sid-1' });
    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1',
      usage: { input_tokens: 1, output_tokens: 1 } });
    assert.deepEqual(outcome, [], 'the answer of the first run does not claim the held steer');
    assert.equal(ended, 0, 'the turn stays open while the worker still owes it a run');
    assert.equal(context.driver.canSteer(), true, 'input still joins the open turn');
    assert.equal(context.sessionFrames('cancel_async_message').length, 0, 'nothing is withdrawn');

    await context.feed({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'started', session_id: 'sid-1' });
    assert.deepEqual(outcome, ['taken']);
    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1',
      usage: { input_tokens: 2, output_tokens: 3 } });
    await settle();
    assert.equal(ended, 1, 'the turn ends at the last run it owes');
    assert.deepEqual(context.seen.filter(([name]) => name === 'usage').at(-1),
      ['usage', { inputScope: 'turn', inputTokens: 3, outputTokens: 4 }]);
  });

  it('takes back what the interrupted turn left unread', async () => {
    const context = await opened();
    const ended = [];
    context.driver.prompt('count to ten', { acknowledged() {}, ended: (outcome) => ended.push(outcome) });
    const outcome = [];
    context.driver.steer('stop counting', { taken: () => outcome.push('taken'), dropped: (error) => outcome.push(error.message) });
    const steer = context.written.filter((frame) => frame.type === 'user').at(-1);

    const cancelling = context.driver.cancel();
    assert.equal(context.driver.canSteer(), false, 'no steer joins a turn that is letting go');
    await context.answerSession(context.sessionFrames('interrupt').at(-1), { still_queued: [steer.uuid] });
    await context.answerSession(context.sessionFrames('cancel_async_message').at(-1), { cancelled: true });
    await settle();
    assert.deepEqual(outcome, ['qoder ended its turn with the steer still queued']);
    assert.equal(context.sessionFrames('cancel_async_message').at(-1).request.message_uuid, steer.uuid,
      'the worker is told to forget it, so it does not answer it on its own');

    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-1' });
    await cancelling;
    assert.equal(ended.length, 1);
  });

  for (const resultFirst of [true, false]) {
    it(`waits for the result and withdrawal confirmation (result first: ${resultFirst})`, async () => {
      const context = await opened();
      let ended = 0;
      let dropped = 0;
      context.driver.prompt('first', { acknowledged() {}, ended() { ended++; } });
      context.driver.steer('unread', { taken() {}, dropped() { dropped++; } });
      const uuid = context.written.filter(f => f.type === 'user').at(-1).uuid;
      let finished = false;
      const cancelled = context.driver.cancel().then(() => { finished = true; });
      const result = { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-1' };
      if (resultFirst) await context.feed(result);
      await context.answerSession(context.sessionFrames('interrupt').at(-1), { still_queued: [uuid] });
      if (!resultFirst) await context.feed(result);
      assert.equal(ended, 0);
      assert.equal(finished, false);
      await context.answerSession(context.sessionFrames('cancel_async_message').at(-1), { cancelled: true });
      await cancelled;
      assert.equal(ended, 1);
      assert.equal(dropped, 1);
      assert.equal(finished, true);
    });
  }

  it('fails closed when the worker refuses to withdraw an unread input', async () => {
    const context = await opened();
    let ended = false;
    context.driver.prompt('first', { acknowledged() {}, ended() { ended = true; } });
    context.driver.steer('unread', { taken() {}, dropped() {} });
    const uuid = context.written.filter(f => f.type === 'user').at(-1).uuid;
    const rejected = assert.rejects(context.driver.cancel(), /could not withdraw/);
    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true });
    await context.answerSession(context.sessionFrames('interrupt').at(-1), { still_queued: [uuid] });
    await context.answerSession(context.sessionFrames('cancel_async_message').at(-1), { cancelled: false });
    await rejected;
    assert.equal(ended, false);
    assert.equal(context.seen.some(([name]) => name === 'fatal'), true);
  });

  for (const phase of ['interrupt', 'withdrawal']) {
    it(`fails cancellation when the ${phase} acknowledgement times out`, async () => {
      const context = await opened({ controlTimeoutMs: 30 });
      let ended = 0;
      context.driver.prompt('one', { acknowledged() {}, ended() { ended++; } });
      context.driver.steer('unread', { taken() {}, dropped() {} });
      const uuid = context.written.filter(frame => frame.type === 'user').at(-1).uuid;
      const cancellation = context.driver.cancel();
      assert.equal(context.driver.cancel(), cancellation, 'repeated cancel shares the same cleanup');
      const rejected = assert.rejects(cancellation, /timed out/);
      const keepAlive = setTimeout(() => {}, 500);
      try {
        await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true });
        if (phase === 'withdrawal') await context.answerSession(context.sessionFrames('interrupt').at(-1), { still_queued: [uuid] });
        await rejected;
        assert.equal(ended, 0, 'the process must retire before another turn starts');
        assert.equal(context.seen.filter(([name]) => name === 'fatal').length, 1);
      } finally { clearTimeout(keepAlive); }
    });
  }

  it('drops a withdrawn steer once when its lifecycle arrives before the control response', async () => {
    const context = await opened();
    let dropped = 0;
    context.driver.prompt('one', { acknowledged() {}, ended() {} });
    context.driver.steer('unread', { taken() {}, dropped() { dropped++; } });
    const uuid = context.written.filter(frame => frame.type === 'user').at(-1).uuid;
    const cancellation = context.driver.cancel();
    await context.answerSession(context.sessionFrames('interrupt').at(-1), { still_queued: [uuid] });
    await context.feed({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled' });
    await context.answerSession(context.sessionFrames('cancel_async_message').at(-1), { cancelled: true });
    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true });
    await cancellation;
    assert.equal(dropped, 1);
  });

  it('counts an unseen steer as read when the turn answered, and not when it failed', async () => {
    const context = await opened();
    const read = [];
    context.driver.prompt('one', { acknowledged() {}, ended() {} });
    context.driver.steer('two', { taken: () => read.push('taken'), dropped: () => read.push('dropped') });
    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1' });
    assert.deepEqual(read, ['taken'], 'the run drained its queue before it answered');

    context.driver.prompt('three', { acknowledged() {}, ended() {} });
    const failed = [];
    context.driver.steer('four', { taken: () => failed.push('taken'), dropped: () => failed.push('dropped') });
    await context.feed({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-1' });
    assert.deepEqual(failed, [], 'a turn that failed claims nothing: the engine queues the steer again');
  });

  it('refuses a steer with no turn live', async () => {
    const context = await opened();
    const dropped = [];
    assert.equal(context.driver.canSteer(), false);
    context.driver.steer('too late', { taken() {}, dropped: (error) => dropped.push(error.message) });
    assert.deepEqual(dropped, ['qoder has no turn to steer']);
  });

  it('applies the model in place and lists the daemon catalogue', async () => {
    const context = await opened();
    const applying = context.driver.applySettings({ model: 'auto' });
    await context.answerSession(context.sessionFrames('set_model').at(-1), {});
    assert.deepEqual(await applying, { model: 'auto' });

    const listing = context.driver.listModels();
    const frame = context.daemonFrames('get_models').at(-1);
    await context.answerDaemon(frame, {
      models: [
        { value: 'auto', displayName: 'Auto', isDefault: true, serverModel: { key: 'auto' } },
        { value: 'qwen-max', displayName: 'Qwen Max' },
      ],
    });
    const models = await listing;
    assert.deepEqual(models.map((model) => model.id), ['auto', 'qwen-max']);
    assert.deepEqual(models.map((model) => model.displayName), ['Auto', 'Qwen Max']);
    assert.equal(models[0].isDefault, true);
    assert.equal(models[0].resolvedModel, 'auto');
  });

  it('resumes with --resume and relaunches fresh when the transcript is gone', async () => {
    const context = attachDriver({ launch: { resume: 'sid-old' } });
    const resuming = context.driver.resume('sid-old', {});
    const rejected = assert.rejects(resuming, (error) => error.relaunch === true);
    const openSession = context.daemonFrames('open_session').at(-1);
    const args = openSession.request.worker_args;
    assert.equal(args[args.indexOf('--resume') + 1], 'sid-old');
    await context.feed({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: openSession.request_id,
        error: 'daemon resume/fork 找不到源会话 transcript：会话 "sid-old" 不存在（cwd=x）',
      },
    });
    await rejected;
  });

  it('declines a reverse request for a person and ignores a stray result', async () => {
    const context = await opened();
    await context.feed({ type: 'control_request', request_id: 'daemon_sdk_1', request: { subtype: 'can_use_tool' } });
    const response = context.written.filter((frame) => frame.type === 'control_response').at(-1);
    assert.equal(response.response.subtype, 'error');
    assert.equal(response.response.request_id, 'daemon_sdk_1');
    assert.deepEqual(context.seen.filter(([name]) => name === 'interactionDeclined'), [['interactionDeclined', 'can_use_tool']]);
    await context.feed({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1' });
    assert.equal(context.seen.some(([name]) => name === 'ended'), false);
  });
});

describe('qoder model discovery', () => {
  function writeStubQoder(scriptBody) {
    const dir = tempDir();
    const bin = path.join(dir, 'qoderclicn');
    fs.writeFileSync(bin, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 });
    return bin;
  }

  it('returns models directly when daemon.get_models answers immediately', async () => {
    const bin = writeStubQoder(`
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        const type = msg.request?.type;
        if (type === 'daemon.initialize') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { daemon_protocol_version: 2 } } }));
        } else if (type === 'daemon.get_models') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [
            { value: 'auto', displayName: 'Auto', isDefault: true, serverModel: { key: 'auto' } },
            { value: 'qmodel_latest', displayName: 'Qwen4-Max', serverModel: { key: 'qmodel_latest' } },
          ] } } }));
        }
      });
    `);
    const models = await discoverQoderModels({ qoderBin: bin }, { timeoutMs: 5_000 });
    assert.deepEqual(models, qoderModelEntries([
      { value: 'auto', displayName: 'Auto', isDefault: true, serverModel: { key: 'auto' } },
      { value: 'qmodel_latest', displayName: 'Qwen4-Max', serverModel: { key: 'qmodel_latest' } },
    ]));
  });

  it('opens an ephemeral session when daemon.get_models is empty before session init', async () => {
    const logFile = path.join(tempDir(), 'requests.jsonl');
    const bin = writeStubQoder(`
      const fs = require('node:fs');
      const rl = require('node:readline').createInterface({ input: process.stdin });
      let sessionOpened = false;
      rl.on('line', (line) => {
        fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
        const msg = JSON.parse(line);
        const type = msg.request?.type;
        if (type === 'daemon.initialize') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { daemon_protocol_version: 2 } } }));
        } else if (type === 'daemon.get_models') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [] } } }));
        } else if (type === 'daemon.open_session') {
          sessionOpened = true;
          console.log(JSON.stringify({ type: 'control_response', session_id: 'ephemeral-sid', response: { subtype: 'success', request_id: msg.request_id } }));
        } else if (type === 'initialize' && sessionOpened) {
          console.log(JSON.stringify({ type: 'system', subtype: 'available_models_update', models: [
            { value: 'auto', displayName: 'Auto', isDefault: true, serverModel: { key: 'auto' } },
            { value: 'dmodel', displayName: 'DeepSeek-V4-Pro', serverModel: { key: 'dmodel' } },
          ] }));
          console.log(JSON.stringify({ type: 'control_response', session_id: 'ephemeral-sid', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } } }));
        } else if (type === 'daemon.close_session') {
          console.log(JSON.stringify({ type: 'control_response', session_id: 'ephemeral-sid', response: { subtype: 'success', request_id: msg.request_id } }));
        }
      });
    `);
    const models = await discoverQoderModels({ qoderBin: bin }, { timeoutMs: 5_000 });
    assert.deepEqual(models.map(({ id, displayName }) => ({ id, displayName })), [
      { id: 'auto', displayName: 'Auto' },
      { id: 'dmodel', displayName: 'DeepSeek-V4-Pro' },
    ]);
    const frames = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const open = frames.find((frame) => frame.request?.type === 'daemon.open_session');
    assert.ok(open?.request?.worker_args?.includes('--no-session-persistence'));
    assert.ok(frames.some((frame) => frame.request?.type === 'daemon.close_session' && frame.session_id === 'ephemeral-sid'));
  });
});
