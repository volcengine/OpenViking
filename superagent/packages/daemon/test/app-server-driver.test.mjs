// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createCodexDriver } from '../src/runtime/drivers/codex.mjs';
import { createTraexDriver } from '../src/runtime/drivers/traex.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  codexBin: 'codex',
  traexBin: 'traecli',
  workspace: '/tmp/superagent-workspace',
  profile: 'test-profile',
  larkCliBin: '/fake/lark-cli',
  slackCliBin: '/fake-slack/slack',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
  actionSocketPath: '/data/actions.sock',
  sendTimeoutMs: 5_000,
};

const HOST_EVENTS = [
  'modelWorking', 'text', 'note', 'thinking', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged',
  'openVikingLoaded', 'contextCompacted', 'fatal',
];
const LAUNCH = { dir: '/tmp/unused', authorityToken: 'token', systemPrompt: 'POLICY', resume: null, model: '', effort: '' };
const PARAMS = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A driver attached to a scripted app-server. `seen` is everything the driver
// told the engine, in order: host events as [name, value], handle calls as
// [name] or [name, outcome]. `cli` is the other end of the pipe.
function attachDriver({ createDriver = createCodexDriver, driverConfig = config } = {}) {
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const driver = createDriver({
    config: driverConfig, logger: quietLogger, host, timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000 },
  });
  const written = [];
  driver.attach({ write: (text) => written.push(JSON.parse(text)), trace() {} });
  const send = async (frame) => {
    driver.receive(`${JSON.stringify(frame)}\n`);
    await settle();
  };
  const cli = {
    send,
    calls: (method) => written.filter((frame) => frame.method === method),
    reply: (id) => written.find((frame) => frame.id === id && frame.method === undefined),
    answer: (request, result) => send({ id: request.id, result }),
    fail: (request, code, message) => send({ id: request.id, error: { code, message } }),
    notify: (method, params) => send({ method, params }),
    ask: (id, method, params = {}) => send({ id, method, params }),
  };
  const turn = { acknowledged: () => seen.push(['acknowledged']), ended: (outcome) => seen.push(['ended', outcome]) };
  const steer = (name) => ({
    taken: () => seen.push([`${name} taken`]),
    dropped: (error) => seen.push([`${name} dropped`, error.message]),
  });
  return { driver, cli, seen, turn, steer, written };
}

// A driver whose thread `th-1` is open, as after the engine's start.
async function openThread(options = {}) {
  const env = attachDriver(options);
  const opened = env.driver.open({ ...PARAMS, ...options.params });
  // TraeX reads its models' providers first.
  const [listing] = env.cli.calls('model/list');
  if (listing) await env.cli.answer(listing, { data: [] });
  await env.cli.answer(env.cli.calls('thread/start')[0], { thread: { id: 'th-1' }, model: 'gpt-default' });
  env.session = await opened;
  return env;
}

// A turn the app-server has named `turn-1`.
async function liveTurn(options) {
  const env = await openThread(options);
  env.driver.prompt('hello', env.turn);
  await env.cli.answer(env.cli.calls('turn/start')[0], { turn: { id: 'turn-1' } });
  return env;
}

const names = (seen) => seen.map(([name]) => name);
const completed = (id, status = 'completed', error = null) => ['turn/completed', { threadId: 'th-1', turn: { id, status, error } }];

describe('app-server driver: launch and handshake', () => {
  it('launches codex app-server with the policy, the Core\'s tools, its own switches and OpenViking\'s plugin off', () => {
    const { driver } = attachDriver();
    const { command, args, env } = driver.launch(LAUNCH);
    assert.equal(command, 'codex');
    assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
    const rendered = args.join('\n');
    // The policy goes in thread/start and thread/resume, never on the command line.
    assert.equal(args.some((arg) => arg.startsWith('developer_instructions=')), false);
    const toolArgs = JSON.parse(args.find((arg) => arg.startsWith('mcp_servers.personal_agent.args=')).split('=').slice(1).join('='));
    assert.deepEqual(toolArgs, ['/release/packages/daemon/src/actions/mcp.mjs', '--socket', '/data/actions.sock', '--authority', 'token']);
    assert.match(rendered, /mcp_servers\.personal_agent\.command=/);
    assert.match(rendered, /mcp_servers\.personal_agent\.startup_timeout_sec=10/);
    assert.match(rendered, /mcp_servers\.personal_agent\.tool_timeout_sec=10/);
    for (const flag of ['service_tier="fast"', 'features.fast_mode=true', 'features.tool_suggest=false']) {
      assert.ok(args.includes(flag), flag);
    }
    // The owner's own plugins and connectors stay: Computer Use is a plugin.
    for (const flag of ['features.plugins=false', 'features.apps=false']) assert.ok(!args.includes(flag), flag);
    // OpenViking's own plugin and Codex's own memory stay off (ov-isolation.mjs).
    assert.match(rendered, /plugins\.openviking-memory@openviking\.enabled=false/);
    assert.match(rendered, /features\.memories=false/);
    assert.doesNotMatch(rendered, /hooks\.PreToolUse/);
    assert.equal(env.LARKSUITE_CLI_PROFILE, 'test-profile');
    assert.ok(env.PATH.startsWith(['/fake', '/fake-slack', ''].join(path.delimiter)));
    assert.equal(env.OPENVIKING_USAGE_VIEW, 'off');
    assert.equal(env.PERSONAL_AGENT_SOCKET, '/data/actions.sock');
    assert.equal(env.PERSONAL_AGENT_AUTHORITY, 'token');
    assert.deepEqual([driver.id, driver.policyVersion, driver.startHint], ['codex', 'steer-v2', undefined]);
  });

  it('launches traecli app-server without Codex-only service-tier flags, and hints at what a failed start means', () => {
    const { driver } = attachDriver({ createDriver: createTraexDriver });
    const { command, args, env } = driver.launch(LAUNCH);
    assert.equal(command, 'traecli');
    assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
    const rendered = args.join('\n');
    assert.doesNotMatch(rendered, /service_tier|features\.fast_mode|features\.plugins|features\.tool_suggest|features\.apps/);
    assert.match(rendered, /mcp_servers\.personal_agent\.command=/);
    assert.match(rendered, /features\.memories=false/);
    assert.equal(env.OPENVIKING_USAGE_VIEW, 'off');
    assert.deepEqual([driver.id, driver.policyVersion], ['traex', 'traex-steer-v1']);
    assert.match(driver.startHint, /requires a TraeX with app-server support/);
  });

  for (const scheduler of ['workers', 'legacy']) {
    it(`installs the router hook and its trust override only for workers scheduling (${scheduler})`, async () => {
      const { driver, cli } = attachDriver({ driverConfig: { ...config, scheduler } });
      const hooked = driver.launch(LAUNCH).args.some((arg) => arg.startsWith('hooks.PreToolUse='));
      assert.equal(hooked, scheduler === 'workers');
      driver.open(PARAMS).catch(() => {});
      assert.equal(cli.calls('thread/start')[0].params.config?.bypass_hook_trust === true, scheduler === 'workers');
    });
  }

  it('passes the policy in thread/start and thread/resume, so no command line has to carry it', () => {
    // Windows caps a command line at 32767 characters; this policy is past it.
    const policy = 'system policy 中文 & "\n'.repeat(4000);
    const { driver, cli } = attachDriver();
    const { args } = driver.launch({ ...LAUNCH, systemPrompt: policy });
    assert.equal(args.some((arg) => arg.startsWith('developer_instructions=')), false);
    assert.ok(args.join(' ').length < 32767);
    driver.open({ ...PARAMS, systemPrompt: policy }).catch(() => {});
    driver.resume('th-old', { ...PARAMS, systemPrompt: policy }).catch(() => {});
    assert.equal(cli.calls('thread/start')[0].params.developerInstructions, policy);
    assert.equal(cli.calls('thread/resume')[0].params.developerInstructions, policy);
  });

  it('initializes without a jsonrpc member, then starts a thread unattended under the requested model and effort', async () => {
    const { driver, cli, written } = attachDriver();
    const connected = driver.connect();
    const [initialize] = cli.calls('initialize');
    assert.equal('jsonrpc' in initialize, false);
    assert.deepEqual(initialize.params, { clientInfo: { name: 'ov-superagent', version: '1' }, capabilities: { experimentalApi: true } });
    await cli.answer(initialize, { userAgent: 'ov-superagent/0.160.0' });
    assert.deepEqual(await connected, { version: 'ov-superagent/0.160.0' });
    assert.deepEqual(written[1], { method: 'initialized', params: {} });

    const opened = driver.open({ ...PARAMS, model: 'gpt-x', effort: 'high' });
    const [start] = cli.calls('thread/start');
    assert.deepEqual(start.params, {
      developerInstructions: 'POLICY', cwd: '/tmp/superagent-workspace', approvalPolicy: 'never', sandbox: 'danger-full-access',
      config: { model_reasoning_effort: 'high' }, model: 'gpt-x',
    });
    await cli.answer(start, { thread: { id: 'th-1' }, model: 'gpt-x-resolved', reasoningEffort: 'high' });
    assert.deepEqual(await opened, { sessionId: 'th-1', model: 'gpt-x', effort: 'high' });

    // With nothing requested the thread says what it runs.
    const plain = attachDriver();
    const defaulted = plain.driver.open(PARAMS);
    assert.equal('config' in plain.cli.calls('thread/start')[0].params, false);
    await plain.cli.answer(plain.cli.calls('thread/start')[0], { thread: { id: 'th-2' }, model: 'gpt-default', reasoningEffort: null });
    assert.deepEqual(await defaulted, { sessionId: 'th-2', model: 'gpt-default', effort: '' });

    const broken = attachDriver();
    const failed = broken.driver.open(PARAMS);
    broken.cli.answer(broken.cli.calls('thread/start')[0], {});
    await assert.rejects(failed, /thread\/start returned no thread id/);
  });

  it('resumes a thread, and rejects when the app-server has none', async () => {
    const { driver, cli } = attachDriver();
    const resumed = driver.resume('th-old', { ...PARAMS, effort: 'low' });
    const [resume] = cli.calls('thread/resume');
    assert.deepEqual([resume.params.threadId, resume.params.approvalPolicy, resume.params.config.model_reasoning_effort], ['th-old', 'never', 'low']);
    await cli.answer(resume, { thread: { id: 'th-old' }, model: 'gpt-default' });
    assert.deepEqual(await resumed, { sessionId: 'th-old', model: 'gpt-default', effort: 'low', empty: false });

    const gone = attachDriver();
    const refused = gone.driver.resume('th-gone', PARAMS);
    gone.cli.fail(gone.cli.calls('thread/resume')[0], -32600, 'no rollout found for thread id th-gone');
    await assert.rejects(refused, /no rollout found/);
  });

  it('lists the visible models with their efforts, and says nothing when model/list fails', async () => {
    const { driver, cli } = await openThread();
    const listed = driver.listModels();
    await cli.answer(cli.calls('model/list')[0], { data: [
      { id: 'gpt-a', model: 'gpt-a-2026', displayName: 'GPT A', isDefault: true, defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, 'xhigh'] },
      { id: 'gpt-b' },
      { id: 'gpt-hidden', hidden: true },
      { model: 'no-id' },
    ] });
    assert.deepEqual(await listed, [
      { id: 'gpt-a', resolvedModel: 'gpt-a-2026', displayName: 'GPT A', isDefault: true, defaultEffort: 'medium', effortsKnown: true, efforts: ['low', 'high', 'xhigh'] },
      { id: 'gpt-b', effortsKnown: false, efforts: [] },
    ]);
    const failing = driver.listModels();
    await cli.fail(cli.calls('model/list')[1], -32601, 'method not found');
    assert.equal(await failing, null);
  });
});

describe('app-server driver: a turn', () => {
  it('starts a turn with the model and effort in force, acknowledges it when it is named, and ends at its completion', async () => {
    const { driver, cli, seen, turn } = await openThread({ params: { model: 'gpt-x', effort: 'high' } });
    driver.prompt('hello', turn);
    const [start] = cli.calls('turn/start');
    assert.deepEqual(start.params, { threadId: 'th-1', input: [{ type: 'text', text: 'hello' }], model: 'gpt-x', effort: 'high' });
    assert.equal(driver.canSteer(), false, 'a steer names the turn');
    await cli.answer(start, { turn: { id: 'turn-1' } });
    assert.deepEqual(seen, [['acknowledged']]);
    assert.equal(driver.canSteer(), true);
    await cli.notify('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    await cli.notify(...completed('turn-1'));
    assert.deepEqual(seen, [['acknowledged'], ['ended', {}]]);

    // Settings ride on the next turn/start; no effort is an explicit null.
    assert.deepEqual(await driver.applySettings({ model: 'gpt-y', effort: '' }), { model: 'gpt-y', effort: '' });
    driver.prompt('again', turn);
    assert.deepEqual(cli.calls('turn/start')[1].params, { threadId: 'th-1', input: [{ type: 'text', text: 'again' }], model: 'gpt-y', effort: null });
    assert.deepEqual(await driver.applySettings({ model: '', effort: 'low' }), { effort: 'low' });
  });

  it('takes turn/started as the turn\'s name when the answer is late, and a completion without either as its end', async () => {
    const named = await openThread();
    named.driver.prompt('hello', named.turn);
    await named.cli.notify('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    assert.deepEqual(named.seen, [['acknowledged']]);
    await named.cli.answer(named.cli.calls('turn/start')[0], { turn: { id: 'turn-1' } });
    assert.deepEqual(named.seen, [['acknowledged']]);

    const fast = await openThread();
    fast.driver.prompt('very fast turn', fast.turn);
    await fast.cli.notify(...completed('turn-very-fast'));
    assert.deepEqual(fast.seen, [['ended', {}]]);
  });

  it('fails the turn with the innermost error of a failed completion; an interrupted one is an end like any other', async () => {
    const failed = await liveTurn();
    const wrapped = JSON.stringify({ error: { message: 'The model is overloaded. sk-abcdefghijklmnop' } });
    await failed.cli.notify(...completed('turn-1', 'failed', { message: wrapped }));
    assert.match(failed.seen.at(-1)[1].error.message, /^The model is overloaded\. \[REDACTED\]$/);

    const unnamed = await liveTurn();
    await unnamed.cli.notify(...completed('turn-1', 'failed'));
    assert.equal(unnamed.seen.at(-1)[1].error.message, '未知错误');

    const interrupted = await liveTurn();
    await interrupted.cli.notify(...completed('turn-1', 'interrupted'));
    assert.deepEqual(interrupted.seen.at(-1), ['ended', {}]);
  });

  it('refuses a turn the app-server would not start', async () => {
    const { driver, cli, seen, turn } = await openThread();
    driver.prompt('hello', turn);
    await cli.fail(cli.calls('turn/start')[0], -32600, 'temporary start failure');
    assert.equal(seen.at(-1)[0], 'ended');
    assert.deepEqual([seen.at(-1)[1].refused, seen.at(-1)[1].error.message], [true, 'temporary start failure']);
  });

  it('ignores the notifications of another thread and the completion of another turn', async () => {
    const { cli, seen } = await liveTurn();
    await cli.notify('turn/completed', { threadId: 'th-0', turn: { id: 'turn-1', status: 'completed' } });
    await cli.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', threadId: 'th-0' } });
    await cli.notify(...completed('turn-abandoned', 'interrupted'));
    assert.deepEqual(names(seen), ['acknowledged']);
    await cli.notify(...completed('turn-1'));
    assert.deepEqual(names(seen), ['acknowledged', 'ended']);
  });

  it('accepts the TraeX app-server compacted notification on the current turn', async () => {
    const { cli, seen } = await liveTurn({ createDriver: createTraexDriver });
    seen.length = 0;
    await cli.notify('thread/compacted', { threadId: 'old', turnId: 'turn-1' });
    await cli.notify('thread/compacted', { threadId: 'th-1', turnId: 'turn-1' });
    assert.deepEqual(seen, [['contextCompacted', undefined]]);
  });

  it('accepts a late compaction only for the last completed turn and only once', async () => {
    const { cli, seen } = await liveTurn();
    await cli.notify(...completed('turn-1'));
    seen.length = 0;
    const params = { threadId: 'th-1', turnId: 'turn-1' };
    await cli.notify('thread/compacted', { ...params, turnId: 'old' });
    await cli.notify('thread/compacted', { ...params, threadId: 'old' });
    assert.deepEqual(seen, []);
    await cli.notify('item/completed', { ...params, item: { type: 'contextCompaction', id: 'c' } });
    await cli.notify('thread/compacted', params);
    assert.deepEqual(seen, [['contextCompacted', undefined]]);
  });

  it('reports a completed compaction once, ignoring stale turns and failed items', async () => {
    const { cli, seen } = await liveTurn();
    seen.length = 0;
    const params = { threadId: 'th-1', turnId: 'turn-1', item: { type: 'contextCompaction', id: 'c' } };
    await cli.notify('item/started', params);
    assert.deepEqual(seen.splice(0), [['modelWorking', false]]);
    await cli.notify('item/completed', { ...params, turnId: 'old' });
    for (const status of ['failed', 'cancelled']) {
      await cli.notify('item/completed', { ...params, item: { ...params.item, status } });
    }
    assert.deepEqual(seen, []);
    await cli.notify('item/completed', params);
    await cli.notify('thread/compacted', { threadId: 'th-1', turnId: 'turn-1' });
    assert.deepEqual(seen, [['contextCompacted', undefined]]);
  });

  it('reports reasoning, each message, tools with their label and server, and the last call\'s usage', async () => {
    const { cli, seen } = await liveTurn();
    seen.length = 0;
    const tool = { type: 'mcpToolCall', id: 'item-1', server: 'openviking', tool: 'read_resource', arguments: { uri: 'viking://user/path' } };
    await cli.notify('item/started', { threadId: 'th-1', item: { type: 'reasoning', id: 'r1' } });
    await cli.notify('item/completed', { threadId: 'th-1', item: { type: 'reasoning', id: 'r1', summary: ['plan the reply'], content: ['in detail'] } });
    await cli.notify('item/started', { threadId: 'th-1', item: { type: 'agentMessage', id: 'm1', text: '' } });
    await cli.notify('item/completed', { threadId: 'th-1', item: { type: 'agentMessage', id: 'm1', text: 'I will look.' } });
    await cli.notify('item/started', { threadId: 'th-1', item: { ...tool, status: 'inProgress' } });
    await cli.notify('item/completed', { threadId: 'th-1', item: { ...tool, status: 'completed', result: { content: [{ type: 'text', text: 'resource body' }] }, error: null } });
    await cli.notify('item/started', { threadId: 'th-1', item: { type: 'userMessage', id: 'u1' } });
    await cli.notify('thread/tokenUsage/updated', { threadId: 'th-1', tokenUsage: {
      last: { inputTokens: 900, cachedInputTokens: 800, outputTokens: 40, reasoningOutputTokens: 10, totalTokens: 940 }, total: {}, modelContextWindow: 200_000,
    } });
    assert.deepEqual(seen, [
      ['modelWorking', true],
      ['modelWorking', false],
      ['thinking', 'plan the reply\nin detail'],
      ['modelWorking', true],
      ['modelWorking', false],
      ['note', 'I will look.'],
      ['modelWorking', false],
      ['toolCalled', { id: 'item-1', title: 'openviking · read_resource', name: 'read_resource', label: 'openviking · read_resource', server: 'openviking', input: { uri: 'viking://user/path' } }],
      ['toolEnded', { id: 'item-1', failed: false, output: [{ type: 'text', text: 'resource body' }] }],
      ['modelWorking', false],
      ['usage', { inputScope: 'lastCall', inputTokens: 900, cachedInputTokens: 800, outputTokens: 40, reasoningTokens: 10, contextWindow: 200_000 }],
    ]);
  });

  it('names every kind of tool item, reports a call that finished unannounced, and a failure with its error', async () => {
    const { cli, seen } = await liveTurn();
    seen.length = 0;
    const items = [
      { type: 'commandExecution', id: 'c1', command: 'rg x', commandActions: [{ name: 'rg' }], status: 'failed', exitCode: 2, aggregatedOutput: 'no match' },
      { type: 'commandExecution', id: 'c2', command: 'ls', status: 'completed', exitCode: 0, aggregatedOutput: 'a.txt' },
      { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ kind: { type: 'update' }, path: 'a.txt', diff: '+x' }] },
      { type: 'webSearch', id: 'w1', query: 'q', results: ['r'] },
      { type: 'imageView', id: 'i1', path: '/tmp/a.png' },
      { type: 'imageGeneration', id: 'g1', revisedPrompt: 'a cat', failure: 'blocked' },
      { type: 'collabAgentToolCall', id: 'a1', tool: { type: 'spawn' }, prompt: 'help' },
      { type: 'dynamicToolCall', id: 'd1', namespace: 'ns', tool: 'do', arguments: {}, contentItems: ['done'] },
      { type: 'mcpToolCall', id: 'm1', server: 'openviking', tool: 'read_resource', status: 'failed', arguments: {}, result: null, error: { message: 'not found: viking://user/path' } },
    ];
    for (const item of items) await cli.notify('item/completed', { threadId: 'th-1', item });
    const called = seen.filter(([name]) => name === 'toolCalled').map(([, tool]) => [tool.id, tool.name, tool.label, tool.server]);
    assert.deepEqual(called, [
      ['c1', 'rg', '运行命令 · rg', undefined],
      ['c2', 'shell', '运行命令', undefined],
      ['f1', 'file_change', '修改文件 · 1', undefined],
      ['w1', 'web_search', '搜索网页', undefined],
      ['i1', 'image_view', '查看图片', undefined],
      ['g1', 'image_generation', '生成图片', undefined],
      ['a1', 'spawn', '协作 Agent', undefined],
      ['d1', 'do', 'ns · do', 'ns'],
      ['m1', 'read_resource', 'openviking · read_resource', 'openviking'],
    ]);
    const ended = Object.fromEntries(seen.filter(([name]) => name === 'toolEnded').map(([, tool]) => [tool.id, tool]));
    assert.deepEqual(ended.c1, { id: 'c1', failed: true, output: 'no match', exitCode: 2 });
    assert.deepEqual(ended.c2, { id: 'c2', failed: false, output: 'a.txt', exitCode: 0 });
    assert.deepEqual(ended.f1, { id: 'f1', failed: false, output: '+x' });
    assert.deepEqual(ended.g1, { id: 'g1', failed: true, output: 'blocked' });
    assert.deepEqual(ended.m1, { id: 'm1', failed: true, output: 'not found: viking://user/path' });
  });

  for (const createDriver of [createCodexDriver, createTraexDriver]) {
    it(`${createDriver.name} answers server requests without consuming its own pending requests or inventing approvals`, async () => {
      const { driver, cli, seen, written } = await openThread({ createDriver });
      const listing = driver.listModels();
      const pending = cli.calls('model/list').at(-1);
      const cases = [
        ['item/commandExecution/requestApproval', { decision: 'decline' }],
        ['item/fileChange/requestApproval', { decision: 'decline' }],
        // Deny the call but let the turn go on, as the v2 'decline' does.
        ['execCommandApproval', { decision: 'denied' }],
        ['applyPatchApproval', { decision: 'denied' }],
        ['item/permissions/requestApproval', { permissions: {}, scope: 'turn' }],
        ['item/tool/requestUserInput', { answers: {} }],
        ['mcpServer/elicitation/request', { action: 'cancel', content: null }],
      ];
      for (const [method, expected] of cases) {
        // Request ids belong to each direction independently. Also answer requests
        // from an abandoned thread, so the old turn can finish shutting down.
        await cli.ask(pending.id, method, { threadId: 'old-thread' });
        assert.deepEqual(written.at(-1), { id: pending.id, result: expected });
      }
      await cli.ask('future-request', 'future/interactive');
      assert.deepEqual([written.at(-1).id, written.at(-1).error.code], ['future-request', -32601]);
      const answers = written.length;
      await cli.notify('serverRequest/resolved', {});
      assert.equal(written.length, answers, 'notifications get no response');
      await cli.answer(pending, { data: [] });
      assert.deepEqual(await listing, []);
      assert.deepEqual(seen, [...cases.map(([method]) => ['interactionDeclined', method]), ['interactionDeclined', 'future/interactive']]);
    });
  }
});

describe('app-server driver: steering and cancelling', () => {
  it('steers by the turn\'s id; the steer is taken when the app-server answers, dropped when it refuses', async () => {
    const { driver, cli, seen, steer } = await liveTurn();
    driver.steer('live correction', steer('first'));
    const [request] = cli.calls('turn/steer');
    assert.deepEqual(request.params, { threadId: 'th-1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'live correction' }] });
    await cli.answer(request, { turnId: 'turn-1' });
    assert.deepEqual(seen.at(-1), ['first taken']);

    driver.steer('too late', steer('second'));
    await cli.fail(cli.calls('turn/steer')[1], -32600, 'no active turn to steer');
    assert.deepEqual(seen.at(-1), ['second dropped', 'no active turn to steer']);
  });

  it('reads a steer\'s answer where it stands on the pipe: before the turn\'s completion it is the turn\'s', async () => {
    const { driver, cli, seen, steer } = await liveTurn();
    driver.steer('raced', steer('steer'));
    const [request] = cli.calls('turn/steer');
    driver.receive([
      JSON.stringify({ id: request.id, result: { turnId: 'turn-1' } }),
      JSON.stringify({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed' } } }),
      '',
    ].join('\n'));
    assert.deepEqual(names(seen), ['acknowledged', 'steer taken', 'ended']);
  });

  it('interrupts the turn by its id and is done when it completes', async () => {
    const { driver, cli, seen } = await liveTurn();
    let cancelled = false;
    driver.cancel().then(() => { cancelled = true; });
    assert.equal(driver.canSteer(), false);
    const [interrupt] = cli.calls('turn/interrupt');
    assert.deepEqual(interrupt.params, { threadId: 'th-1', turnId: 'turn-1' });
    await cli.answer(interrupt, {});
    assert.equal(cancelled, false);
    await cli.notify(...completed('turn-1', 'interrupted'));
    assert.equal(cancelled, true);
    assert.deepEqual(seen.at(-1), ['ended', {}]);
  });

  it('interrupts a turn cancelled before it had an id as soon as it is named; losing the process rejects a waiting cancel', async () => {
    const { driver, cli, seen, turn } = await openThread();
    driver.prompt('hello', turn);
    const cancelling = driver.cancel();
    assert.equal(cli.calls('turn/interrupt').length, 0);
    await cli.notify('turn/started', { threadId: 'th-1', turn: { id: 'turn-late' } });
    assert.equal(cli.calls('turn/interrupt')[0].params.turnId, 'turn-late');
    await cli.notify(...completed('turn-late', 'interrupted'));
    await cancelling;
    assert.deepEqual(names(seen), ['acknowledged', 'ended']);

    const lost = await liveTurn();
    const waiting = lost.driver.cancel();
    lost.driver.detach(new Error('codex connection lost'));
    await assert.rejects(waiting, /connection lost/);
    assert.equal(names(lost.seen).includes('ended'), false);
  });
});
