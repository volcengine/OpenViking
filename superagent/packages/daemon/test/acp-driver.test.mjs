// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createAcpDriver } from '../src/runtime/drivers/acp.mjs';
import { opencodeDialect } from '../src/runtime/drivers/opencode.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  opencodeBin: 'opencode',
  workspace: '/tmp/superagent-workspace',
  profile: 'test-profile',
  connectors: ['lark'],
  larkCliBin: '/fake/lark-cli',
  actionSocketPath: '/tmp/superagent-data/actions.sock',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
  sendTimeoutMs: 5_000,
};

const AGENT_TERMINATED = 'Agent execution terminated due to error.';
// A CLI of the other kind (Antigravity's shape): a newer prompt takes the turn
// over, the session carries its own parameters, the counts add up, a missing
// sign-in and a failed agent loop each have a text of their own.
const handoverDialect = {
  ...opencodeDialect,
  id: 'agy',
  steer: 'handover',
  usage: 'reported',
  sessionParams: ({ authorityToken, systemPrompt }) => ({ mcpServers: [{ name: 'tools', args: [authorityToken] }], policy: systemPrompt }),
  normalizeError: (error) => (/authentication required/i.test(error.message)
    ? Object.assign(new Error('agy is not logged in'), { kind: 'auth' })
    : error),
  turnEndError: (text) => (text.trimEnd().endsWith(AGENT_TERMINATED) ? new Error('agy agent execution terminated') : null),
};
const queueDialect = { ...opencodeDialect, steer: 'queue' };

const HOST_EVENTS = [
  'modelWorking', 'text', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged', 'fatal',
];
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A driver attached to a scripted CLI. `seen` is everything the driver told
// the engine, in order: host events as [name, value], handle calls as [name]
// or [name, outcome]. `cli` is the other end of the pipe.
function attachDriver(dialect = opencodeDialect) {
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const driver = createAcpDriver(dialect, {
    config, logger: quietLogger, host, timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000 },
  });
  const written = [];
  let writable = true;
  driver.attach({
    write(text) {
      if (!writable) throw new Error(`${dialect.id} is disconnected`);
      written.push(JSON.parse(text));
    },
  });
  const send = async (frame) => {
    driver.receive(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
    await settle();
  };
  const cli = {
    written,
    unplug() { writable = false; },
    // The frames of `method` the driver has written.
    calls: (method) => written.filter((frame) => frame.method === method),
    answer: (request, result) => send({ id: request.id, result }),
    fail: (request, code, message) => send({ id: request.id, error: { code, message } }),
    update: (update, sessionId = 'ses_1') => send({ method: 'session/update', params: { sessionId, update } }),
    ask: (id, method, params) => send({ id, method, params }),
  };
  const turn = { acknowledged: () => seen.push(['acknowledged']), ended: (outcome) => seen.push(['ended', outcome]) };
  // As the engine's handle: a steer is seen taken once, whatever says so again.
  const steer = (name) => {
    let taken = false;
    return {
      taken() {
        if (!taken) seen.push([`${name} taken`]);
        taken = true;
      },
      dropped: (error) => seen.push([`${name} dropped`, error.message]),
    };
  };
  return { driver, cli, seen, turn, steer };
}

// A driver whose session `ses_1` is open, as after the engine's handshake.
async function openSession(dialect) {
  const env = attachDriver(dialect);
  const opened = env.driver.open({ model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' });
  await env.cli.answer(env.cli.calls('session/new')[0], { sessionId: 'ses_1' });
  await opened;
  return env;
}

const endTurn = { stopReason: 'end_turn' };
const names = (seen) => seen.map(([name]) => name);

describe('OpenCode dialect', () => {
  it('launches opencode acp behind a daemon-owned config: the policy file, the Core\'s MCP server, no OpenViking plugin', () => {
    const { driver } = attachDriver();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-driver-test-'));
    try {
      const { command, args, env } = driver.launch({ dir, authorityToken: 'oc-token', systemPrompt: 'THE POLICY' });
      assert.equal(command, 'opencode');
      assert.deepEqual(args, ['acp', '--cwd', '/tmp/superagent-workspace']);
      assert.equal(env.LARKSUITE_CLI_PROFILE, 'test-profile');
      assert.equal(env.PATH.split(path.delimiter)[0], '/fake');
      assert.equal(env.PERSONAL_AGENT_SOCKET, '/tmp/superagent-data/actions.sock');
      assert.equal(env.PERSONAL_AGENT_AUTHORITY, 'oc-token');
      assert.equal(env.OPENCODE_CONFIG, path.join(dir, 'opencode.json'));
      // The global config folder is a copy without OpenCode's own config.
      assert.equal(env.XDG_CONFIG_HOME, path.join(dir, 'config-home'));
      assert.ok(fs.existsSync(path.join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json')));
      const written = JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG, 'utf8'));
      assert.deepEqual(written.mcp.personal_agent, {
        type: 'local',
        command: [
          process.execPath, '/release/packages/daemon/src/actions/mcp.mjs',
          '--socket', '/tmp/superagent-data/actions.sock', '--authority', 'oc-token',
        ],
        enabled: true,
        timeout: 10_000,
      });
      assert.equal(fs.readFileSync(written.instructions[0], 'utf8'), 'THE POLICY');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('connects as an unattended client and reads who answered: OpenCode, and whether this version folds prompts', async () => {
    const connect = (agentInfo) => {
      const { driver, cli } = attachDriver();
      const connected = driver.connect();
      const initialize = cli.calls('initialize')[0];
      cli.answer(initialize, { protocolVersion: 1, agentInfo });
      return { connected, initialize };
    };
    const current = connect({ name: 'OpenCode', version: '1.19.6' });
    assert.deepEqual(current.initialize.params, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ov-superagent', version: '1' },
    });
    assert.deepEqual(await current.connected, { version: '1.19.6', steer: true });
    assert.deepEqual(await connect({ name: 'OpenCode', version: '1.15.7' }).connected, { version: '1.15.7', steer: true });
    assert.deepEqual(await connect({ name: 'OpenCode', version: '1.15.6' }).connected, { version: '1.15.6', steer: false });
    await assert.rejects(connect({ name: 'SomeoneElse', version: '1.19.6' }).connected, /unrecognised ACP agent/);
  });

  it('opens a session in the workspace, reads its model catalogue, and applies a model through the config option', async () => {
    const { driver, cli } = attachDriver();
    const opened = driver.open({ model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' });
    assert.deepEqual(cli.calls('session/new')[0].params, { cwd: '/tmp/superagent-workspace', mcpServers: [] });
    await cli.answer(cli.calls('session/new')[0], {
      sessionId: 'ses_1',
      configOptions: [
        { id: 'mode', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
        { id: 'model', currentValue: 'ark/ep-b', options: [{ value: 'ark/ep-a', name: 'Ark A' }, { value: 'ark/ep-b' }] },
      ],
    });
    assert.deepEqual(await opened, {
      sessionId: 'ses_1',
      model: 'ark/ep-b',
      models: [
        { id: 'ark/ep-a', displayName: 'Ark A', effortsKnown: false, efforts: [] },
        { id: 'ark/ep-b', isDefault: true, effortsKnown: false, efforts: [] },
      ],
    });
    assert.equal(await driver.listModels(), null);

    const applied = driver.applySettings({ model: 'ark/ep-a', effort: '' });
    assert.deepEqual(cli.calls('session/set_config_option')[0].params, { sessionId: 'ses_1', configId: 'model', value: 'ark/ep-a' });
    await cli.answer(cli.calls('session/set_config_option')[0], {});
    assert.deepEqual(await applied, { model: 'ark/ep-a', effort: '' });

    // The coordinator classifies a model error by the CLI's own words and code.
    const refused = driver.applySettings({ model: 'ark/ep-gone', effort: '' });
    cli.fail(cli.calls('session/set_config_option')[1], -32602, 'Invalid params: model not found: ark/ep-gone');
    await assert.rejects(refused, { code: -32602, message: 'Invalid params: model not found: ark/ep-gone' });
  });

  it('fails an open that answers without a session id', async () => {
    const { driver, cli } = attachDriver();
    const opened = driver.open({ model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' });
    cli.answer(cli.calls('session/new')[0], {});
    await assert.rejects(opened, /opencode session\/new returned no session id/);
  });
});

describe('ACP driver: sessions', () => {
  it('gives session/new and session/load the dialect\'s parameters', async () => {
    const { driver, cli } = attachDriver(handoverDialect);
    const params = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };
    const session = { mcpServers: [{ name: 'tools', args: ['token'] }], policy: 'POLICY' };
    driver.open(params).catch(() => {});
    driver.resume('ses_9', params).catch(() => {});
    assert.deepEqual(cli.calls('session/new')[0].params, { cwd: '/tmp/superagent-workspace', ...session });
    assert.deepEqual(cli.calls('session/load')[0].params, { sessionId: 'ses_9', cwd: '/tmp/superagent-workspace', ...session });
  });

  it('counts the transcript a load replays instead of reporting it, and says when there was none', async () => {
    const { driver, cli, seen, turn } = attachDriver();
    const params = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };
    const resumed = driver.resume('ses_1', params);
    await cli.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier input' } });
    await cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } });
    await cli.update({ sessionUpdate: 'tool_call', toolCallId: 'old', title: 'bash', status: 'completed' });
    await cli.answer(cli.calls('session/load')[0], {
      configOptions: [{ id: 'model', currentValue: 'ark/ep-a', options: [{ value: 'ark/ep-a' }] }],
    });
    const session = await resumed;
    assert.equal(session.sessionId, 'ses_1');
    assert.equal(session.model, 'ark/ep-a');
    assert.equal(session.empty, false);
    assert.deepEqual(seen, []);

    // From here on an update belongs to the turn.
    driver.prompt('hello', turn);
    await cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'now' } });
    assert.deepEqual(seen, [['acknowledged'], ['modelWorking', true], ['text', 'now']]);

    const blank = attachDriver();
    const reloaded = blank.driver.resume('ses_2', params);
    await blank.cli.update({ sessionUpdate: 'available_commands_update', availableCommands: [] }, 'ses_2');
    await blank.cli.answer(blank.cli.calls('session/load')[0], null);
    assert.deepEqual(await reloaded, { sessionId: 'ses_2', model: '', models: [], empty: true });
  });

  it('passes an error of any call through the dialect: not signed in is kind auth, and a prompt it answers was refused', async () => {
    const { driver, cli, seen, turn } = await openSession(handoverDialect);
    const resumed = driver.resume('ses_1', { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' });
    cli.fail(cli.calls('session/load')[0], -32000, 'Authentication required');
    await assert.rejects(resumed, { kind: 'auth', message: 'agy is not logged in' });

    driver.prompt('hello', turn);
    await cli.fail(cli.calls('session/prompt')[0], -32000, 'Authentication required');
    assert.equal(seen.length, 1);
    assert.equal(seen[0][1].error.kind, 'auth');
    assert.equal(seen[0][1].refused, true);
  });
});

describe('ACP driver: the prompts of a turn', () => {
  it('queue: never steers; one prompt, and its answer is the turn\'s ending', async () => {
    const { driver, cli, seen, turn } = await openSession(queueDialect);
    const prompt = async (answer) => {
      seen.length = 0;
      driver.prompt('hello', turn);
      assert.equal(driver.canSteer(), false);
      await answer(cli.calls('session/prompt').at(-1));
      return seen[0];
    };
    assert.deepEqual(cli.calls('session/prompt'), []);
    assert.deepEqual(await prompt((request) => cli.answer(request, endTurn)), ['ended', { error: null }]);
    assert.deepEqual(cli.calls('session/prompt')[0].params, { sessionId: 'ses_1', prompt: [{ type: 'text', text: 'hello' }] });

    // Any stop reason but end_turn is a failed turn.
    const stopped = await prompt((request) => cli.answer(request, { stopReason: 'max_tokens' }));
    assert.equal(stopped[1].error.message, 'opencode turn ended: max_tokens');
    assert.equal(stopped[1].refused, undefined);

    // -32603 comes after the input reached the transcript (a provider failure);
    // the request errors come instead of running the prompt.
    const failed = await prompt((request) => cli.fail(request, -32603, 'Internal error'));
    assert.deepEqual([failed[1].error.message, failed[1].refused], ['Internal error', false]);
    const refused = await prompt((request) => cli.fail(request, -32602, 'Invalid params'));
    assert.deepEqual([refused[1].error.message, refused[1].refused], ['Invalid params', true]);

    // A prompt that cannot be written is refused too, and prompt() does not throw.
    cli.unplug();
    const unwritten = await prompt(() => settle());
    assert.deepEqual([unwritten[1].error.message, unwritten[1].refused], ['opencode is disconnected', true]);
  });

  it('fold: a steer is another prompt, taken when written; the turn ends when every prompt has answered', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    assert.equal(driver.canSteer(), true);
    driver.steer('second', steer('s1'));
    driver.steer('third', steer('s2'));
    assert.deepEqual(cli.calls('session/prompt').map((frame) => frame.params.prompt[0].text), ['first', 'second', 'third']);
    assert.deepEqual(seen, [['s1 taken'], ['s2 taken']]);

    // OpenCode answers them all when the run is over. The older one may come
    // late: the turn is open until then, and the newest prompt names its ending.
    const [first, second, third] = cli.calls('session/prompt');
    await cli.answer(second, endTurn);
    await cli.answer(third, { stopReason: 'max_tokens' });
    assert.equal(seen.length, 2);
    await cli.answer(first, endTurn);
    assert.deepEqual(names(seen).slice(2), ['ended']);
    assert.equal(seen.at(-1)[1].error.message, 'opencode turn ended: max_tokens');
  });

  it('fold: a steer the CLI refuses while the turn runs is dropped, and the turn goes on without it', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [first, second] = cli.calls('session/prompt');
    await cli.fail(second, -32602, 'Invalid params');
    assert.deepEqual(seen, [['s1 taken'], ['s1 dropped', 'Invalid params']]);
    await cli.answer(first, endTurn);
    assert.deepEqual(seen.at(-1), ['ended', { error: null }]);
  });

  it('handover: the older prompt answering first is the hand-over, and one steer waits for it at a time', async () => {
    const { driver, cli, seen, turn, steer } = await openSession(handoverDialect);
    driver.prompt('first', turn);
    assert.equal(driver.canSteer(), true);
    driver.steer('second', steer('s1'));
    assert.deepEqual(seen, [], 'written, not seen taken');
    assert.equal(driver.canSteer(), false, 'one unconfirmed steer');

    const [first, second] = cli.calls('session/prompt');
    await cli.answer(first, endTurn);
    assert.deepEqual(seen, [['s1 taken']]);
    assert.equal(driver.canSteer(), true);
    driver.steer('third', steer('s2'));
    const third = cli.calls('session/prompt')[2];
    await cli.answer(second, endTurn);
    assert.deepEqual(seen, [['s1 taken'], ['s2 taken']]);
    await cli.answer(third, endTurn);
    assert.deepEqual(seen.slice(2), [['ended', { error: null }]]);
  });

  it('handover: a steer refused while the older prompt still runs is dropped, and that prompt decides the turn again', async () => {
    const { driver, cli, seen, turn, steer } = await openSession(handoverDialect);
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [first, second] = cli.calls('session/prompt');
    // What agy 1.5.21 answers a prompt sent while a cancel settles.
    await cli.fail(second, -32603, 'Internal error');
    assert.deepEqual(seen, [['s1 dropped', 'Internal error']]);
    assert.equal(driver.canSteer(), true, 'the next steer hands over from the first prompt again');
    await cli.answer(first, { stopReason: 'refusal' });
    assert.equal(seen.at(-1)[1].error.message, 'agy turn ended: refusal');
  });

  it('handover: a steer that answers before the older prompt was taken, and the turn waits for the late answer', async () => {
    const { driver, cli, seen, turn, steer } = await openSession(handoverDialect);
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [first, second] = cli.calls('session/prompt');
    await cli.answer(second, endTurn);
    assert.deepEqual(seen, [['s1 taken']]);
    assert.equal(driver.canSteer(), false, 'nothing is left to hand over');
    // Whatever the older prompt answers, the newest one named the ending.
    await cli.fail(first, -32603, 'Internal error');
    assert.deepEqual(seen.slice(1), [['ended', { error: null }]]);
  });

  it('handover: an error after the hand-over is the turn\'s', async () => {
    const { driver, cli, seen, turn, steer } = await openSession(handoverDialect);
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [first, second] = cli.calls('session/prompt');
    await cli.answer(first, endTurn);
    await cli.fail(second, -32603, 'Internal error');
    assert.deepEqual(names(seen), ['s1 taken', 'ended']);
    assert.deepEqual([seen[1][1].error.message, seen[1][1].refused], ['Internal error', false]);
  });

  it('cancel: notifies the CLI and resolves when no prompt is open, however often it is asked', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    let letGo = 0;
    driver.cancel().then(() => { letGo += 1; });
    driver.cancel().then(() => { letGo += 1; });
    assert.deepEqual(cli.calls('session/cancel'), [
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_1' } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'ses_1' } },
    ]);
    const [first, second] = cli.calls('session/prompt');
    await cli.answer(first, { stopReason: 'cancelled' });
    assert.equal(letGo, 0, 'the CLI refuses a new prompt until every earlier one has answered');
    await cli.answer(second, { stopReason: 'cancelled' });
    assert.equal(letGo, 2);
    assert.equal(seen.at(-1)[1].error.message, 'opencode turn ended: cancelled');
  });

  it('detach: whatever waits for the process fails, and its turn is reported no further', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('first', turn);
    const cancelled = driver.cancel();
    const applied = driver.applySettings({ model: 'ark/ep-a', effort: '' });
    driver.detach(new Error('opencode connection lost'));
    await assert.rejects(cancelled, /opencode connection lost/);
    await assert.rejects(applied, /opencode connection lost/);
    await settle();
    assert.deepEqual(seen, []);

    // The next process starts clean.
    const written = [];
    driver.attach({ write: (text) => written.push(JSON.parse(text)) });
    driver.connect().catch(() => {});
    assert.equal(written[0].method, 'initialize');
    assert.equal(cli.calls('initialize').length, 0);
  });
});

describe('ACP driver: what happens inside a turn', () => {
  it('reports the model\'s work and a tool call once, with the arguments OpenCode sends after announcing it', async () => {
    const { driver, cli, seen, turn } = await openSession();
    // Outside a turn nothing is a turn event.
    await cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stray' } });
    assert.deepEqual(seen, []);

    driver.prompt('hello', turn);
    await cli.update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
    assert.deepEqual(seen, [], 'not proof that the prompt reached the transcript');
    await cli.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } });
    await cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } });
    await cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'look.' } }, 'ses_other');
    assert.deepEqual(seen.splice(0), [
      ['acknowledged'], ['modelWorking', true],
      ['acknowledged'], ['modelWorking', true], ['text', 'Let me '],
    ]);

    // As OpenCode 1.19.6 sends a bash call: announced with its cwd only.
    await cli.update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'bash', status: 'pending', rawInput: { cwd: '/w' } });
    assert.deepEqual(seen.splice(0), [['acknowledged'], ['modelWorking', false]]);
    const running = { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress', title: 'ls -la', rawInput: { command: 'ls -la', cwd: '/w' } };
    await cli.update(running);
    await cli.update(running);
    assert.deepEqual(seen.splice(0), [
      ['acknowledged'],
      ['toolCalled', { id: 'call_1', name: 'bash', title: 'ls -la', input: { command: 'ls -la', cwd: '/w' } }],
      ['acknowledged'],
    ]);
    const content = [{ type: 'content', content: { type: 'text', text: 'total 0\n' } }];
    await cli.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', content, rawOutput: { output: 'total 0\n' } });
    assert.deepEqual(seen.splice(0), [['acknowledged'], ['toolEnded', { id: 'call_1', failed: false, output: content }]]);
  });

  it('names a tool by `name` when the CLI sends one, and ends it on a failure with what it has', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.update({
      sessionUpdate: 'tool_call', toolCallId: 'call_2', name: 'run_command', title: 'Run make', status: 'in_progress', rawInput: { cmd: 'make' },
    });
    await cli.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_2', status: 'failed', rawOutput: 'exit 2' });
    // A call this turn never saw announced is not its own.
    await cli.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_0', status: 'completed' });
    assert.deepEqual(seen.filter(([name]) => name.startsWith('tool')), [
      ['toolCalled', { id: 'call_2', name: 'run_command', title: 'Run make', input: { cmd: 'make' } }],
      ['toolEnded', { id: 'call_2', failed: true, output: 'exit 2' }],
    ]);
  });

  it('declines a permission request with the reject option, and anything else it is asked', async () => {
    const { cli, seen } = await openSession();
    await cli.ask(7, 'session/request_permission', {
      sessionId: 'ses_1',
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    });
    await cli.ask(8, 'session/request_permission', { sessionId: 'ses_1', options: [{ optionId: 'yes', kind: 'allow_once' }] });
    await cli.ask(9, 'fs/read_text_file', { path: '/etc/passwd' });
    assert.deepEqual(cli.written.filter((frame) => frame.method === undefined), [
      { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'selected', optionId: 'no' } } },
      { jsonrpc: '2.0', id: 8, result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'This unattended daemon does not support this request.' } },
    ]);
    assert.deepEqual(seen, [['interactionDeclined', 'session/request_permission'], ['interactionDeclined', 'session/request_permission']]);
  });

  it('usage: the context from usage_update and the output summed over the turn\'s prompts, when the dialect reports it', async () => {
    const { driver, cli, seen, turn, steer } = await openSession(handoverDialect);
    driver.prompt('first', turn);
    driver.steer('second', steer('s1'));
    const [first, second] = cli.calls('session/prompt');
    await cli.update({ sessionUpdate: 'usage_update', used: 24_748, size: 200_000 });
    await cli.answer(first, { stopReason: 'end_turn', usage: { outputTokens: 5, thoughtTokens: 2 } });
    await cli.answer(second, { stopReason: 'end_turn', usage: { outputTokens: 7 } });
    assert.deepEqual(seen.filter(([name]) => name === 'usage'), [
      ['usage', { inputTokens: 24_748, contextWindow: 200_000 }],
      ['usage', { outputTokens: 5, reasoningTokens: 2 }],
      ['usage', { outputTokens: 12, reasoningTokens: 2 }],
    ]);
    assert.equal(seen.at(-1)[0], 'ended', 'the counts come before the ending');

    // OpenCode's counts are one model call's: none of them is reported.
    const opencode = await openSession();
    opencode.driver.prompt('first', opencode.turn);
    await opencode.cli.update({ sessionUpdate: 'usage_update', used: 24_748, size: 200_000 });
    await opencode.cli.answer(opencode.cli.calls('session/prompt')[0], { stopReason: 'end_turn', usage: { outputTokens: 5 } });
    assert.deepEqual(opencode.seen, [['ended', { error: null }]]);
  });

  it('fails a turn the dialect reads as failed from its closing text, under a normal end_turn', async () => {
    const { driver, cli, seen, turn } = await openSession(handoverDialect);
    const say = (text) => cli.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    driver.prompt('first', turn);
    await say(`Working. ${AGENT_TERMINATED}`);
    await cli.update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'bash', status: 'pending' });
    await say('All done.');
    await cli.answer(cli.calls('session/prompt')[0], endTurn);
    assert.deepEqual(seen.at(-1), ['ended', { error: null }], 'only the text the turn closed with counts');

    driver.prompt('second', turn);
    await say(`Trying.\n${AGENT_TERMINATED}\n`);
    await cli.answer(cli.calls('session/prompt')[1], endTurn);
    assert.equal(seen.at(-1)[1].error.message, 'agy agent execution terminated');
  });

  it('hands a frame over the bound to the engine as fatal', async () => {
    const { driver, seen } = await openSession();
    driver.receive('x'.repeat(5_000_001));
    assert.deepEqual(names(seen), ['fatal']);
    assert.match(seen[0][1].message, /opencode stdout line exceeded local limit/);
  });
});
