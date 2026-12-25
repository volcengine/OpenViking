// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DROID_CORE_SERVER, createDroidDriver } from '../src/runtime/drivers/droid.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  droidBin: 'droid',
  workspace: '/tmp/superagent-workspace',
  actionSocketPath: '/tmp/superagent-data/actions.sock',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
};

const HOST_EVENTS = [
  'modelWorking', 'text', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged', 'contextCompacted', 'fatal',
];
const settle = () => new Promise((resolve) => setImmediate(resolve));
const PARAMS = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };

// A driver attached to a scripted droid. `seen` is everything the driver told
// the engine, in order: host events as [name, value], handle calls as [name]
// or [name, outcome]. `cli` is the other end of the pipe.
function attachDriver() {
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const driver = createDroidDriver({
    config, logger: quietLogger, host, timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000 },
  });
  const written = [];
  driver.attach({ write: (text) => written.push(JSON.parse(text)) });
  const send = async (frame) => {
    driver.receive(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
    await settle();
  };
  const cli = {
    calls: (method) => written.filter((frame) => frame.method === method),
    reply: (id) => written.find((frame) => frame.id === id && frame.method === undefined),
    answer: (request, result, extra = {}) => send({ id: request.id, result, ...extra }),
    fail: (request, code, message) => send({ id: request.id, error: { code, message } }),
    notify: (notification, sessionId = 'ses_1') => send({
      method: 'droid.session_notification', params: { sessionId, notification },
    }),
    ask: (id, method) => send({ id, method, params: {} }),
  };
  const turn = { acknowledged: () => seen.push(['acknowledged']), ended: (outcome) => seen.push(['ended', outcome]) };
  const steer = (name) => ({
    taken: () => seen.push([`${name} taken`]),
    dropped: (error) => seen.push([`${name} dropped`, error.message]),
  });
  return { driver, cli, seen, turn, steer };
}

// A driver whose session `ses_1` is open, as after the engine's start.
async function openSession() {
  const env = attachDriver();
  const opened = env.driver.open(PARAMS);
  await env.cli.answer(env.cli.calls('droid.initialize_session')[0], { sessionId: 'ses_1', availableModels: [] });
  await opened;
  return env;
}

// The message ids and request ids of the add_user_message calls so far.
const messages = (cli) => cli.calls('droid.add_user_message').map((frame) => ({
  request: frame, requestId: frame.id, messageId: frame.params.messageId,
}));
const completed = (messageId, reason = 'completed') => ({ type: 'agent_turn_completed', turnId: messageId, reason });
const names = (seen) => seen.map(([name]) => name);

describe('Droid driver: sessions and settings', () => {
  it('opens a session unattended with the policy and the Core\'s tools, in Factory\'s envelope, and reads what it runs', async () => {
    const { driver, cli } = attachDriver();
    const opened = driver.open({ ...PARAMS, model: 'm-a', effort: 'high' });
    const [initialize] = cli.calls('droid.initialize_session');
    assert.deepEqual(
      [initialize.type, initialize.factoryApiVersion, initialize.factoryProtocolVersion],
      ['request', '1.0.0', '1.264.0'],
    );
    const { machineId, mcpServers, ...params } = initialize.params;
    assert.equal(typeof machineId, 'string');
    assert.deepEqual(params, {
      cwd: '/tmp/superagent-workspace',
      modelId: 'm-a',
      reasoningEffort: 'high',
      autonomyLevel: 'high',
      autoRejectPermissionRequests: true,
      disableBuiltinSkills: true,
      systemPromptOverride: 'POLICY',
    });
    assert.equal(mcpServers[0].name, DROID_CORE_SERVER);
    assert.deepEqual(mcpServers[0].args.slice(-2), ['--authority', 'token']);
    await cli.answer(initialize, {
      sessionId: 'ses_1',
      settings: { modelId: 'm-a', reasoningEffort: 'high' },
      availableModels: [
        { modelId: 'm-a', displayName: 'Model A', supportedReasoningEfforts: ['low', 'high'] },
        { modelId: 'm-b' },
      ],
    }, { factoryProtocolVersion: '1.300.0' });
    assert.deepEqual(await opened, {
      sessionId: 'ses_1',
      model: 'm-a',
      effort: 'high',
      models: [
        { id: 'm-a', displayName: 'Model A', isDefault: true, effortsKnown: true, efforts: ['low', 'high'] },
        { id: 'm-b', effortsKnown: false, efforts: [] },
      ],
    });

    // Droid's protocol version is echoed back from then on.
    driver.applySettings({ model: 'm-b', effort: '' }).catch(() => {});
    assert.equal(cli.calls('droid.update_session_settings')[0].factoryProtocolVersion, '1.300.0');

    const refused = attachDriver();
    const failed = refused.driver.open(PARAMS);
    refused.cli.answer(refused.cli.calls('droid.initialize_session')[0], { sessionId: 'ses_1' });
    await assert.rejects(failed, /returned no availableModels/);
  });

  it('names the Core\'s server so Droid loads its tools up front, not behind ToolSearch, on open and on resume', async () => {
    // Droid 0.241.1 (McpService.createMcpTool) defers every MCP tool unless
    // the server's name, lowercased with all but letters and digits removed,
    // contains one of these.
    const eager = (name) => ['github', 'agentbrowser'].some((word) => name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(word));
    assert.equal(eager('personal_agent'), false);
    assert.equal(eager(DROID_CORE_SERVER), true);
    // Still the Core's server by name, for whoever reads the tool names.
    assert.match(DROID_CORE_SERVER, /^personal_agent/);

    const { driver, cli } = attachDriver();
    driver.open(PARAMS).catch(() => {});
    driver.resume('ses_9', PARAMS).catch(() => {});
    for (const method of ['droid.initialize_session', 'droid.load_session']) {
      assert.deepEqual(cli.calls(method)[0].params.mcpServers.map(({ name }) => name), [DROID_CORE_SERVER], method);
    }
  });

  it('resumes a session, empty when Droid holds no message for it; not signed in is kind auth', async () => {
    const resume = async (result) => {
      const { driver, cli } = attachDriver();
      const resumed = driver.resume('ses_9', PARAMS);
      const [load] = cli.calls('droid.load_session');
      assert.equal(load.params.sessionId, 'ses_9');
      assert.equal(load.params.systemPromptOverride, 'POLICY');
      await cli.answer(load, result);
      return resumed;
    };
    assert.deepEqual(await resume({ session: { messages: [{ role: 'user' }] } }), { sessionId: 'ses_9', empty: false });
    assert.equal((await resume({ session: { messages: [] } })).empty, true);
    assert.equal((await resume({})).empty, true);

    const { driver, cli } = attachDriver();
    const resumed = driver.resume('ses_9', PARAMS);
    cli.fail(cli.calls('droid.load_session')[0], -32000, 'Authentication failed: please log in');
    await assert.rejects(resumed, { kind: 'auth', code: 'DROID_NOT_LOGGED_IN' });
  });

  it('applies the model and the effort it is given, lists models, and reports settings Droid changed by itself', async () => {
    const { driver, cli, seen } = await openSession();
    const model = driver.applySettings({ model: 'm-a', effort: '' });
    await cli.answer(cli.calls('droid.update_session_settings')[0], {});
    assert.deepEqual(await model, { model: 'm-a' });
    const effort = driver.applySettings({ model: '', effort: 'low' });
    await cli.answer(cli.calls('droid.update_session_settings')[1], {});
    assert.deepEqual(await effort, { effort: 'low' });
    assert.deepEqual(cli.calls('droid.update_session_settings').map((frame) => frame.params), [
      { modelId: 'm-a' }, { reasoningEffort: 'low' },
    ]);

    const listed = driver.listModels();
    await cli.answer(cli.calls('droid.list_models')[0], { models: [{ modelId: 'm-a' }, { modelId: 'm-c' }] });
    assert.deepEqual(await listed, [
      { id: 'm-a', isDefault: true, effortsKnown: false, efforts: [] },
      { id: 'm-c', effortsKnown: false, efforts: [] },
    ]);

    await cli.notify({ type: 'settings_updated', settings: { reasoningEffort: 'medium' } });
    assert.deepEqual(seen, [['settingsChanged', { effort: 'medium' }]]);
  });
});

describe('Droid driver: the messages of a turn', () => {
  it('reports the session_compacted notification only for this session', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(messages(cli)[0].request, {});
    const event = { type: 'session_compacted', summaryId: 'summary', removedCount: 4, visibleBoundaryMessageId: null };
    await cli.notify(event, 'other');
    await cli.notify({ type: 'session_compacted' });
    assert.ok(!names(seen).includes('contextCompacted'));
    await cli.notify(event);
    assert.deepEqual(seen.at(-1), ['contextCompacted', undefined]);
    await cli.notify(completed(messages(cli)[0].messageId));
    assert.equal(names(seen).at(-1), 'ended');
    await cli.notify({ ...event, summaryId: 'after-idle' });
    assert.deepEqual(seen.at(-1), ['contextCompacted', undefined]);
  });

  it('a prompt is acknowledged once queued, and its turn ends at the completion naming its message, not at a stale one', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    const [prompt] = messages(cli);
    assert.deepEqual(prompt.request.params, { messageId: prompt.messageId, text: 'hello', queuePlacement: 'end_of_turn' });
    await cli.answer(prompt.request, {});
    assert.deepEqual(seen, [['acknowledged']]);

    // The completion of an abandoned turn's loop.
    await cli.notify(completed('an-earlier-message'));
    assert.deepEqual(names(seen), ['acknowledged']);
    await cli.notify(completed(prompt.messageId));
    assert.deepEqual(seen.at(-1), ['ended', { error: null, refused: false }]);
  });

  it('completion reasons: only `completed` is a success, with the cause Droid reported before; a message it turns away is refused', async () => {
    const ending = async (frames) => {
      const { driver, cli, seen, turn } = await openSession();
      driver.prompt('hello', turn);
      const [prompt] = messages(cli);
      await cli.answer(prompt.request, {});
      for (const frame of frames(prompt.messageId)) await cli.notify(frame);
      return seen.at(-1)[1];
    };
    const failed = await ending((id) => [{ type: 'error', message: 'provider overloaded' }, completed(id, 'error')]);
    assert.equal(failed.error.message, 'provider overloaded');
    const limited = await ending((id) => [completed(id, 'model_rate_limited')]);
    assert.equal(limited.error.message, 'droid turn ended: model_rate_limited');
    const signedOut = await ending((id) => [completed(id, 'model_authentication_failed')]);
    assert.equal(signedOut.error.kind, 'auth');

    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.fail(messages(cli)[0].request, -32602, 'Invalid params');
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0][1].error.message, seen[0][1].refused], ['Invalid params', true]);
  });

  it('steer read: taken once queued; the turn waits for a steer the loop has not read, and ends with the loop that reads it', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    assert.equal(driver.canSteer(), true);
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = messages(cli);
    assert.deepEqual(steered.request.params, { messageId: steered.messageId, text: 'second', queuePlacement: 'end_of_turn' });
    await cli.answer(prompt.request, {});
    await cli.answer(steered.request, {});
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken']);

    // It arrived after the loop's last model request: Droid runs it next.
    await cli.notify(completed(prompt.messageId));
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken']);
    await cli.notify({ type: 'create_message', requestId: steered.requestId, message: { role: 'user', id: steered.messageId } });
    await cli.notify(completed(steered.messageId));
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken', 's1 taken', 'ended']);
    assert.equal(seen.at(-1)[1].error, null);
  });

  // Counts cut from Droid's frames, traced signed in on gpt-6-luna.
  it('usage: the context is the last call\'s input with its cache reads; the output adds up over the turn\'s loops', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = messages(cli);
    await cli.answer(prompt.request, {});
    await cli.answer(steered.request, {});
    await cli.notify({
      type: 'session_token_usage_changed',
      sessionId: 'ses_1',
      tokenUsage: { inputTokens: 557, outputTokens: 127, cacheCreationTokens: 20638, cacheReadTokens: 16987, thinkingTokens: 0, factoryCredits: 1405 },
      lastCallTokenUsage: { inputTokens: 3654, outputTokens: 40, cacheReadTokens: 16987 },
    });
    await cli.notify({
      type: 'agent_turn_completed',
      reason: 'completed',
      turnId: prompt.messageId,
      tokenUsage: { inputTokens: 563, outputTokens: 175, cacheCreationTokens: 20795, cacheReadTokens: 58336, thinkingTokens: 0, factoryCredits: 1589 },
    });
    await cli.notify({ type: 'create_message', requestId: steered.requestId, message: { role: 'user', id: steered.messageId } });
    await cli.notify({
      type: 'agent_turn_completed',
      reason: 'completed',
      turnId: steered.messageId,
      tokenUsage: { inputTokens: 15, outputTokens: 361, cacheCreationTokens: 891, cacheReadTokens: 105678, thinkingTokens: 222, factoryCredits: 543 },
    });
    assert.deepEqual(seen.filter(([name]) => name === 'usage' || name === 'ended').map(([name, value]) => (name === 'usage' ? value : name)), [
      { inputScope: 'lastCall', inputTokens: 20641, cachedInputTokens: 16987 },
      { outputTokens: 175, reasoningTokens: 0 },
      { outputTokens: 536, reasoningTokens: 222 },
      'ended',
    ]);
  });

  it('a tool announced with empty input is reported with the input of the assistant message that asks for it', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(messages(cli)[0].request, {});
    // Cut from Droid's frames: one tool_call, then the message, then the run.
    const id = 'call_yHnE8ZQDaGaPZv0XrGltWEZ5';
    const input = { query: 'select:personal_agent___openviking_find' };
    await cli.notify({ type: 'tool_call', toolUse: { type: 'tool_use', id, name: 'ToolSearch', input: {} } });
    await cli.notify({ type: 'create_message', message: {
      id: '16917322-ca29-4f63-9bed-7024cb39ae5a', role: 'assistant', content: [{ type: 'tool_use', id, name: 'ToolSearch', input }],
    } });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: 'ToolSearch', phase: 'queued' });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: 'ToolSearch', phase: 'executing' });
    await cli.notify({ type: 'tool_result', toolUseId: id, messageId: 'eb5f48ca-7cfc-40ef-a52b-1246a0f07107', content: 'Loaded 1 tool(s)', isError: false });
    assert.deepEqual(seen.filter(([name]) => name.startsWith('tool')), [
      ['toolCalled', { id, name: 'ToolSearch', title: 'ToolSearch', input }],
      ['toolEnded', { id, failed: false, output: 'Loaded 1 tool(s)' }],
    ]);
  });

  it('a tool whose input arrives over several tool_call frames is reported once, with the whole input', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(messages(cli)[0].request, {});
    // Cut from Droid's frames (D1): three tool_call frames as the input
    // streams in, then the message asking for the call, then the run.
    const id = 'toolu_bdrk_014wjMMbPEdxTW5cFRU52TJX';
    const name = 'personal_agent___finish_timer_occurrence';
    const occurrence = { occurrence_id: 'tm_09c5afca5bc442039909e3ec:1796380370000' };
    const input = {
      ...occurrence,
      delivery: { tool: 'send_message', input: {
        chat_id: 'dm-owner', source: 'probe', decision_id: 'timer:tm_09c5afca5bc442039909e3ec:1796380370000', markdown: 'D1-FIRED',
      } },
    };
    for (const partial of [{}, occurrence, input]) {
      await cli.notify({ type: 'tool_call', toolUse: { type: 'tool_use', id, name, input: partial } });
    }
    await cli.notify({ type: 'create_message', message: {
      id: 'cdbb80db-5c6b-4f76-a4ea-d9e56ccf82b2', role: 'assistant', content: [{ type: 'tool_use', id, name, input }],
    } });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: name, phase: 'queued' });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: name, phase: 'executing' });
    await cli.notify({ type: 'tool_result', toolUseId: id, messageId: 'm-result', content: 'ok', isError: false });
    assert.deepEqual(seen.filter(([event]) => event.startsWith('tool')), [
      ['toolCalled', { id, name, title: name, input }],
      ['toolEnded', { id, failed: false, output: 'ok' }],
    ]);
  });

  it('a tool announced with empty input and never updated is still reported once, at queued', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.answer(messages(cli)[0].request, {});
    const id = 'call_empty';
    await cli.notify({ type: 'tool_call', toolUse: { type: 'tool_use', id, name: 'TodoRead', input: {} } });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: 'TodoRead', phase: 'queued' });
    await cli.notify({ type: 'tool_execution_phase_changed', toolUseId: id, toolName: 'TodoRead', phase: 'executing' });
    await cli.notify({ type: 'tool_result', toolUseId: id, messageId: 'm-result', content: 'none', isError: false });
    assert.deepEqual(seen.filter(([event]) => event.startsWith('tool')), [
      ['toolCalled', { id, name: 'TodoRead', title: 'TodoRead', input: {} }],
      ['toolEnded', { id, failed: false, output: 'none' }],
    ]);
  });

  it('queue discarded: an interrupt throws the steer away, and the interrupted turn ends at idle, which is when cancel resolves', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = messages(cli);
    await cli.answer(prompt.request, {});
    await cli.answer(steered.request, {});
    let letGo = false;
    driver.cancel().then(() => { letGo = true; });
    assert.equal(cli.calls('droid.interrupt_session').length, 1);
    await cli.notify({ type: 'queued_messages_discarded', drainedRequestIds: [steered.requestId] });
    assert.deepEqual(seen.at(-1), ['s1 dropped', 'droid discarded the queued message']);
    assert.equal(letGo, false);
    await cli.notify({ type: 'droid_working_state_changed', newState: 'idle' });
    assert.equal(names(seen).at(-1), 'ended');
    assert.equal(letGo, true);
  });

  it('steer never read: 10 s after the loop ended it is dropped, and the turn ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [prompt, steered] = messages(cli);
    await cli.answer(prompt.request, {});
    await cli.answer(steered.request, {});
    await cli.notify(completed(prompt.messageId));
    t.mock.timers.tick(9_999);
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken']);
    t.mock.timers.tick(1);
    assert.deepEqual(names(seen), ['acknowledged', 's1 taken', 's1 dropped', 'ended']);
    assert.equal(seen.at(-1)[1].error, null);
  });

  it('declines what Droid asks of a person with its refusal code, anything else as unsupported', async () => {
    const { cli, seen } = await openSession();
    await cli.ask('q1', 'droid.ask_user');
    await cli.ask('q2', 'droid.something_new');
    assert.deepEqual([cli.reply('q1').error.code, cli.reply('q2').error.code], [-32000, -32601]);
    assert.equal(cli.reply('q1').type, 'response');
    assert.deepEqual(seen, [['interactionDeclined', 'droid.ask_user'], ['interactionDeclined', 'droid.something_new']]);
  });
});
