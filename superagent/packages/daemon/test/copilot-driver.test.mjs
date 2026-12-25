// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCopilotDriver } from '../src/runtime/drivers/copilot.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  copilotBin: 'copilot',
  workspace: '/tmp/superagent-workspace',
  actionSocketPath: '/tmp/superagent-data/actions.sock',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
};

const HOST_EVENTS = [
  'modelWorking', 'text', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged', 'contextCompacted', 'fatal',
];
const settle = () => new Promise((resolve) => setImmediate(resolve));
// A call that is to reject while the script goes on: awaited, it still does.
const pending = (promise) => {
  promise.catch(() => {});
  return promise;
};
const PARAMS = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };
// session.model.list entries as CLI 1.0.119 sends them: the levels in
// `capabilities.supports.reasoning_effort`; `auto` has empty capabilities.
const MODELS = [
  { id: 'm-a', name: 'Model A', capabilities: { supports: { reasoning_effort: ['low', 'high'], streaming: true } } },
  { id: 'm-b', name: 'Auto', capabilities: {} },
];

const frame = (message) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
};

// A driver attached to a scripted headless server. `seen` is everything the
// driver told the engine, in order: host events as [name, value], handle calls
// as [name] or [name, outcome]. `cli` is the other end of the pipe.
function attachDriver() {
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const driver = createCopilotDriver({
    config, logger: quietLogger, host, timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000 },
  });
  const written = [];
  driver.attach({ write: (text) => written.push(JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4))) });
  // Several frames in one chunk keep their order on the pipe.
  const send = async (...messages) => {
    driver.receive(messages.map(frame).join(''));
    await settle();
  };
  const answered = new Set();
  const cli = {
    calls: (method) => written.filter((message) => message.method === method),
    reply: (id) => written.find((message) => message.id === id && message.method === undefined),
    answer: (request, result) => send({ id: request.id, result }),
    fail: (request, code, message) => send({ id: request.id, error: { code, message } }),
    // Answer the oldest call of `method` not answered yet, once the driver has made it.
    next: async (method, result, error = null) => {
      await settle();
      const request = cli.calls(method).find((call) => !answered.has(call.id));
      assert.ok(request, `no ${method} call`);
      answered.add(request.id);
      await send(error ? { id: request.id, error } : { id: request.id, result });
      return request;
    },
    event: (type, data = {}) => ({ method: 'session.event', params: { sessionId: 'ses_1', event: { type, data } } }),
    send,
  };
  const turn = { acknowledged: () => seen.push(['acknowledged']), ended: (outcome) => seen.push(['ended', outcome]) };
  const steer = (name) => ({
    taken: () => seen.push([`${name} taken`]),
    dropped: (error) => seen.push([`${name} dropped`, error.message]),
  });
  return { driver, cli, seen, turn, steer };
}

// Answer what a session start asks after session.create or session.resume.
async function prepare(cli, models = MODELS) {
  await cli.next('session.options.update', {});
  await cli.next('session.permissions.setApproveAll', {});
  await cli.next('session.model.list', { list: models });
}

// A driver whose session `ses_1` runs m-a, as after the engine's start.
async function openSession() {
  const env = attachDriver();
  const opened = env.driver.open(PARAMS);
  await env.cli.next('session.create', { sessionId: 'ses_1', modelState: { modelId: 'm-a' } });
  await prepare(env.cli);
  await opened;
  return env;
}

// The session.send calls so far.
const sends = (cli) => cli.calls('session.send');
const names = (seen) => seen.map(([name]) => name);

describe('Copilot driver: server, sessions and settings', () => {
  it('connects to a server that speaks protocol 3 or later, signed in; signed out is kind auth', async () => {
    const connect = async (ping, status) => {
      const { driver, cli } = attachDriver();
      const connected = pending(driver.connect());
      await cli.next('ping', ping);
      if (status) await cli.next('auth.getStatus', status);
      return connected;
    };
    assert.deepEqual(await connect({ protocolVersion: 4 }, { isAuthenticated: true }), { version: 'protocol 4' });
    await assert.rejects(connect({ protocolVersion: 2 }), /protocol 2 is older than 3/);
    await assert.rejects(connect({ protocolVersion: 4 }, { isAuthenticated: false }), {
      kind: 'auth', code: 'COPILOT_NOT_LOGGED_IN',
    });
  });

  it('opens an unattended session with the policy appended and the Core\'s tools, and reads what it runs', async () => {
    const { driver, cli } = attachDriver();
    const opened = driver.open({ ...PARAMS, model: 'm-a' });
    const create = await cli.next('session.create', { sessionId: 'ses_1', modelState: { modelId: 'm-a', reasoningEffort: 'low' } });
    const { mcpServers, ...params } = create.params;
    assert.deepEqual(params, {
      clientName: 'ov-superagent',
      model: 'm-a',
      workingDirectory: '/tmp/superagent-workspace',
      streaming: true,
      requestPermission: false,
      requestUserInput: false,
      requestElicitation: false,
      enableConfigDiscovery: true,
      systemMessage: { mode: 'append', content: 'POLICY' },
      envValueMode: 'direct',
    });
    assert.deepEqual(mcpServers.personal_agent.args.slice(-2), ['--authority', 'token']);
    await prepare(cli);
    assert.deepEqual(await opened, {
      sessionId: 'ses_1',
      model: 'm-a',
      effort: 'low',
      models: [
        { id: 'm-a', displayName: 'Model A', isDefault: true, effortsKnown: true, efforts: ['low', 'high'] },
        { id: 'm-b', displayName: 'Auto', effortsKnown: false, efforts: [] },
      ],
    });
    assert.deepEqual(cli.calls('session.options.update')[0].params, { sessionId: 'ses_1', skipCustomInstructions: true });
    assert.deepEqual(cli.calls('session.permissions.setApproveAll')[0].params, { sessionId: 'ses_1', enabled: true });

    // The server takes any model id: the driver checks it against the list.
    const unknown = attachDriver();
    const refused = pending(unknown.driver.open({ ...PARAMS, model: 'm-x' }));
    await unknown.cli.next('session.create', { sessionId: 'ses_1', modelState: { modelId: 'm-x' } });
    await prepare(unknown.cli);
    await assert.rejects(refused, { code: 'MODEL_UNAVAILABLE', message: 'Unknown model: m-x' });
  });

  it('resumes a session, empty when it holds no user or assistant message; not signed in is kind auth', async () => {
    const resume = async (events) => {
      const { driver, cli } = attachDriver();
      const resumed = driver.resume('ses_1', PARAMS);
      const load = await cli.next('session.resume', {});
      assert.equal(load.params.sessionId, 'ses_1');
      assert.equal(load.params.systemMessage.content, 'POLICY');
      await cli.next('session.getMessages', { events });
      await prepare(cli);
      return resumed;
    };
    assert.equal((await resume([{ type: 'session.start' }, { type: 'user.message' }])).empty, false);
    assert.equal((await resume([{ type: 'session.start' }])).empty, true);

    const { driver, cli } = attachDriver();
    const resumed = pending(driver.resume('ses_1', PARAMS));
    await cli.next('session.resume', null, { code: -32603, message: 'Not authenticated' });
    await assert.rejects(resumed, { kind: 'auth', code: 'COPILOT_NOT_LOGGED_IN' });
  });

  it('model check: an id missing from the list is looked up once more, then refused without a switch', async () => {
    const { driver, cli } = await openSession();
    const applied = pending(driver.applySettings({ model: 'm-x', effort: '' }));
    await cli.next('session.model.list', { list: MODELS });
    await assert.rejects(applied, { code: 'MODEL_UNAVAILABLE' });
    assert.equal(cli.calls('session.model.switchTo').length, 0);

    // One that appeared since is switched to.
    const added = driver.applySettings({ model: 'm-c', effort: '' });
    await cli.next('session.model.list', { list: [...MODELS, { id: 'm-c' }] });
    await cli.next('session.model.switchTo', { modelState: { modelId: 'm-c' } });
    assert.deepEqual(await added, { model: 'm-c', effort: '' });
  });

  it('catalogue as CLI 1.0.119 lists it: a model without reasoning_effort takes none, `auto` is unknown; a switch reads modelState', async () => {
    const { driver, cli } = await openSession();
    const listed = driver.listModels();
    await cli.next('session.model.list', { list: [
      { id: 'auto', name: 'Auto', capabilities: {} },
      { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', policy: { state: 'enabled' }, capabilities: {
        supports: { max_thinking_budget: 32000, streaming: true, tool_calls: true, adaptive_thinking: 'unsupported' },
      } },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', capabilities: {
        supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], streaming: true, adaptive_thinking: 'unsupported' },
      } },
    ] });
    assert.deepEqual(await listed, [
      { id: 'auto', displayName: 'Auto', effortsKnown: false, efforts: [] },
      { id: 'claude-haiku-4.5', displayName: 'Claude Haiku 4.5', effortsKnown: true, efforts: [] },
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', effortsKnown: true, efforts: ['low', 'medium', 'high', 'xhigh'] },
    ]);

    const switched = driver.applySettings({ model: 'gemini-4-neon', effort: 'medium' });
    const switchTo = await cli.next('session.model.switchTo', {
      status: 'applied',
      deferred: false,
      modelId: 'gemini-4-neon',
      message: 'Model changed from GitHub Copilot • Gemini 4 Neon to GitHub Copilot • Gemini 4 Neon (medium)',
      deprecationWarnings: [],
      modelState: { modelId: 'gemini-4-neon', reasoningEffort: 'medium' },
    });
    assert.deepEqual(switchTo.params, { sessionId: 'ses_1', modelId: 'gemini-4-neon', reasoningEffort: 'medium' });
    assert.deepEqual(await switched, { model: 'gemini-4-neon', effort: 'medium' });
  });

  it('effort refusal: the model is marked as taking none and runs without one, in every later catalogue', async () => {
    const { driver, cli, seen } = await openSession();
    const applied = driver.applySettings({ model: 'm-b', effort: 'high' });
    await cli.next('session.model.switchTo', null, { code: -32603, message: 'Model m-b does not support reasoning effort' });
    await cli.next('session.model.switchTo', { modelState: { modelId: 'm-b' } });
    assert.deepEqual(cli.calls('session.model.switchTo').map((call) => call.params), [
      { sessionId: 'ses_1', modelId: 'm-b', reasoningEffort: 'high' },
      { sessionId: 'ses_1', modelId: 'm-b' },
    ]);
    const effortsOf = ({ id, effortsKnown, efforts }) => ({ id, effortsKnown, efforts });
    const marked = { id: 'm-b', effortsKnown: true, efforts: [] };
    const result = await applied;
    assert.deepEqual([result.model, result.effort, effortsOf(result.models[1])], ['m-b', '', marked]);

    const listed = driver.listModels();
    await cli.next('session.model.list', { list: MODELS });
    assert.deepEqual(effortsOf((await listed)[1]), marked);

    // A model Copilot switched by itself.
    await cli.send(cli.event('session.model_change', { newModel: 'm-a', reasoningEffort: 'low' }));
    assert.deepEqual(seen, [['settingsChanged', { model: 'm-a', effort: 'low' }]]);
  });
});

describe('Copilot driver: the sends of a turn', () => {
  it('idle against send ordering: an idle read before the answer is an earlier run\'s; the turn ends at the next one', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    const [prompt] = sends(cli);
    assert.deepEqual(prompt.params, { sessionId: 'ses_1', prompt: 'hello' });
    await cli.send(cli.event('session.idle'), { id: prompt.id, result: { messageId: 'msg-1' } });
    assert.deepEqual(names(seen), ['acknowledged']);

    await cli.send(
      cli.event('assistant.message_delta', { messageId: 'a1', deltaContent: 'Hi' }),
      cli.event('assistant.message', { messageId: 'a1', content: 'Hi' }),
      cli.event('session.idle'),
    );
    assert.deepEqual(seen, [
      ['acknowledged'], ['modelWorking', true], ['text', 'Hi'], ['ended', { error: null, refused: false }],
    ]);
  });

  it('an immediate send answered after the idle is a run of its own: the turn waits for its idle', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    assert.equal(driver.canSteer(), true);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = sends(cli);
    assert.deepEqual(steered.params, { sessionId: 'ses_1', prompt: 'second', mode: 'immediate' });
    await cli.answer(prompt, { messageId: 'msg-1' });
    await cli.send(cli.event('session.idle'));
    assert.deepEqual(names(seen), ['acknowledged']);
    await cli.answer(steered, { messageId: 'msg-2' });
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken']);
    await cli.send(cli.event('session.idle'));
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken', 'ended']);
  });

  it('a send Copilot refuses: the opening one ends the turn refused, a steer is dropped', async () => {
    const opening = await openSession();
    opening.driver.prompt('hello', opening.turn);
    await opening.cli.fail(sends(opening.cli)[0], -32602, 'Invalid params');
    assert.deepEqual(opening.seen.length, 1);
    assert.deepEqual([opening.seen[0][1].error.message, opening.seen[0][1].refused], ['Invalid params', true]);

    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = sends(cli);
    await cli.answer(prompt, { messageId: 'msg-1' });
    await cli.fail(steered, -32603, 'busy');
    await cli.send(cli.event('session.idle'));
    assert.deepEqual(seen, [['acknowledged'], ['s1 dropped', 'busy'], ['ended', { error: null, refused: false }]]);
  });

  it('a session error is the turn\'s error, and the turn waits at most 3 s for the idle after it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(sends(cli)[0], { messageId: 'msg-1' });
    await cli.send(cli.event('session.error', { errorType: 'quota', message: 'rate limited' }));
    t.mock.timers.tick(2_999);
    assert.deepEqual(names(seen), ['acknowledged']);
    t.mock.timers.tick(1);
    assert.equal(seen.at(-1)[1].error.message, 'rate limited');
  });

  it('abort settle: cancel resolves on the abort\'s answer, no steer meanwhile, the turn ends at the aborted idle or 3 s later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(sends(cli)[0], { messageId: 'msg-1' });
    let letGo = false;
    driver.cancel().then(() => { letGo = true; });
    assert.equal(driver.canSteer(), false);
    await cli.next('session.abort', {});
    assert.equal(letGo, true);
    assert.deepEqual(names(seen), ['acknowledged']);
    t.mock.timers.tick(3_000);
    assert.deepEqual(names(seen), ['acknowledged', 'ended']);

    // The next turn: an aborted idle it did not ask for is the end of the abandoned run.
    const next = { acknowledged() {}, ended: (outcome) => seen.push(['next ended', outcome]) };
    driver.prompt('again', next);
    await cli.answer(sends(cli)[1], { messageId: 'msg-2' });
    await cli.send(cli.event('session.idle', { aborted: true }));
    assert.equal(names(seen).at(-1), 'ended');
    driver.cancel();
    await cli.next('session.abort', {});
    await cli.send(cli.event('session.idle', { aborted: true }));
    assert.equal(names(seen).at(-1), 'next ended');
  });

  it('reports only successful compaction in the active session', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(sends(cli)[0], { messageId: 'msg-1' });
    const other = cli.event('session.compaction_complete', { success: true });
    other.params.sessionId = 'other';
    await cli.send(other, cli.event('session.compaction_start'), cli.event('session.compaction_complete', { success: false }));
    assert.ok(!names(seen).includes('contextCompacted'));
    await cli.send(cli.event('session.compaction_complete', { success: true, summaryContent: 'private' }));
    assert.deepEqual(seen.at(-1), ['contextCompacted', undefined]);
    await cli.send(cli.event('session.idle'));
    assert.equal(names(seen).at(-1), 'ended');
    await cli.send(other, cli.event('session.compaction_complete', { success: false }));
    assert.equal(names(seen).at(-1), 'ended');
    await cli.send(cli.event('session.compaction_complete', { success: true }));
    assert.deepEqual(seen.at(-1), ['contextCompacted', undefined]);
  });

  it('usage: each model call\'s input is the context so far; its output adds up over the turn', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(sends(cli)[0], { messageId: 'msg-1' });
    // Two calls of one turn as CLI 1.0.119 reports them (assistant.usage, trimmed).
    await cli.send(
      cli.event('assistant.usage', {
        model: 'gemini-4-neon', inputTokens: 39104, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0,
        reasoningTokens: 221, maxPromptTokens: 200000, initiator: 'user', finishReason: 'tool_calls',
      }),
      cli.event('assistant.usage', {
        model: 'gemini-4-neon', inputTokens: 39484, outputTokens: 16, cacheReadTokens: 37055, cacheWriteTokens: 0,
        reasoningTokens: 4, maxPromptTokens: 200000, initiator: 'agent', finishReason: 'stop',
      }),
      cli.event('session.idle', { mode: 'interactive' }),
    );
    assert.deepEqual(seen.filter(([name]) => name === 'usage' || name === 'ended').map(([name, value]) => (name === 'usage' ? value : name)), [
      { inputScope: 'lastCall', inputTokens: 39104, cachedInputTokens: 0, contextWindow: 200000, outputTokens: 300, reasoningTokens: 221 },
      { inputScope: 'lastCall', inputTokens: 39484, cachedInputTokens: 37055, contextWindow: 200000, outputTokens: 316, reasoningTokens: 225 },
      'ended',
    ]);
  });

  it('reports tool calls and declines every server request as unsupported', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(sends(cli)[0], { messageId: 'msg-1' });
    const reply = { decision_id: 'e-m-l8tp-1', markdown: 'READY-1800', message_id: 'm-l8tp-1', source: 'probe' };
    await cli.send(
      cli.event('tool.execution_start', { toolCallId: 't1', toolName: 'bash', arguments: { command: 'ls' } }),
      cli.event('tool.execution_complete', { toolCallId: 't1', success: false, error: { message: 'exit 1' } }),
      // An MCP tool as CLI 1.0.119 starts and ends it: named by the tool, not by its title.
      cli.event('tool.execution_start', {
        toolCallId: 'call_MHw4', toolName: 'personal_agent-reply_message', arguments: reply,
        toolTitle: 'Reply to a message', mcpServerName: 'personal_agent', mcpToolName: 'reply_message',
      }),
      cli.event('tool.execution_complete', {
        toolCallId: 'call_MHw4', success: true, result: { content: 'Delivered reply to message_id=m-l8tp-1. message_id=out-61691-1' },
      }),
      { id: 'q1', method: 'permission.request', params: {} },
    );
    assert.deepEqual(seen.slice(1), [
      ['modelWorking', false],
      ['toolCalled', { id: 't1', name: 'bash', input: { command: 'ls' } }],
      ['toolEnded', { id: 't1', failed: true, output: 'exit 1' }],
      ['modelWorking', false],
      ['toolCalled', { id: 'call_MHw4', name: 'reply_message', input: reply }],
      ['toolEnded', { id: 'call_MHw4', failed: false, output: 'Delivered reply to message_id=m-l8tp-1. message_id=out-61691-1' }],
      ['interactionDeclined', 'permission.request'],
    ]);
    assert.equal(cli.reply('q1').error.code, -32601);
  });
});
