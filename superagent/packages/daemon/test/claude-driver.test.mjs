// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createClaudeDriver } from '../src/runtime/drivers/claude.mjs';
import { removeTempDir } from './safe-rm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  claudeBin: 'claude',
  workspace: '/tmp/superagent-workspace',
  profile: 'test-profile',
  larkCliBin: '/fake/lark-cli',
  slackCliBin: '/fake-slack/slack',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
  actionSocketPath: '/data/actions.sock',
};

const HELP = [
  '--input-format', '--output-format', '--resume', '--session-id', '--mcp-config',
  '--dangerously-skip-permissions', '--disallowed-tools', '--effort',
  '--append-system-prompt', '--no-chrome', '--model', '--print', '--permission-prompts', '--settings',
].join('\n');
const HOST_EVENTS = [
  'modelWorking', 'text', 'note', 'thinking', 'toolCalled', 'toolEnded', 'usage', 'interactionDeclined', 'settingsChanged',
  'openVikingLoaded', 'contextCompacted', 'fatal',
];
const LAUNCH = { authorityToken: 'token', systemPrompt: 'POLICY', resume: null, model: 'sonnet', effort: 'medium' };
const CATALOGUE = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', supportsEffort: false },
  { value: 'disabled', disabled: true },
];
const settle = () => new Promise((resolve) => setImmediate(resolve));
// The directory the engine gives each process, removed with it; here, at the end.
const dirs = [];
after(() => dirs.forEach(removeTempDir));

// A driver attached to a scripted claude. `seen` is everything the driver told
// the engine, in order: host events as [name, value], handle calls as [name]
// or [name, outcome]. `cli` is the other end of the pipe.
function attachDriver({ launch = {}, driverConfig = config, probes = {}, controlTimeoutMs = 1_000, observeUsage = false } = {}) {
  const seen = [];
  const names = observeUsage ? [...HOST_EVENTS, 'agentUsage'] : HOST_EVENTS;
  const host = Object.fromEntries(names.map((name) => [name, (value) => seen.push([name, value])]));
  const probed = [];
  const driver = createClaudeDriver({
    config: driverConfig,
    logger: quietLogger,
    host,
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs },
    probe: async (command, args, env) => {
      probed.push({ command, args, env });
      const answer = { '--version': '2.1.327 (Claude Code)\n', '--help': HELP, auth: JSON.stringify({ loggedIn: true }), ...probes }[args[0]];
      if (answer instanceof Error) throw answer;
      return { stdout: answer, stderr: '' };
    },
  });
  const written = [];
  const trace = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-driver-test-'));
  dirs.push(dir);
  driver.attach({ write: (text) => written.push(JSON.parse(text)), trace: (direction, frame) => trace.push([direction, frame]) });
  const launched = driver.launch({ dir, ...LAUNCH, ...launch });
  const feed = async (message) => {
    driver.receive(`${JSON.stringify(message)}\n`);
    await settle();
  };
  const cli = {
    feed,
    controls: (subtype) => written.filter((frame) => frame.type === 'control_request' && frame.request.subtype === subtype),
    messages: () => written.filter((frame) => frame.type === 'user'),
    answer: (request, response) => feed({
      type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response },
    }),
    fail: (request, error) => feed({ type: 'control_response', response: { subtype: 'error', request_id: request.request_id, error } }),
    lifecycle: (uuid, state) => feed({ type: 'command_lifecycle', command_uuid: uuid, state }),
    init: (fields = {}) => feed({ type: 'system', subtype: 'init', session_id: launched.args.at(-1), ...fields }),
    result: (fields = {}) => feed({ type: 'result', subtype: 'success', is_error: false, ...fields }),
  };
  const turn = { acknowledged: () => seen.push(['acknowledged']), ended: (outcome) => seen.push(['ended', outcome]) };
  const steer = (name) => ({
    taken: () => seen.push([`${name} taken`]),
    dropped: (error) => seen.push([`${name} dropped`, error.message]),
  });
  return { driver, cli, seen, turn, steer, launched, dir, trace, probed, written };
}

// A driver whose fresh session is open, as after the engine's start.
async function openSession(options) {
  const env = attachDriver(options);
  const opened = env.driver.open();
  await env.cli.answer(env.cli.controls('initialize')[0], { models: CATALOGUE });
  env.session = await opened;
  return env;
}

const names = (seen) => seen.map(([name]) => name);
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

describe('Claude driver: preflight and launch', () => {
  it('checks the version, the flags it passes and the sign-in, each with a run of the CLI', async () => {
    const { driver, probed } = attachDriver();
    await driver.preflight();
    assert.deepEqual(probed.map(({ command, args }) => [command, ...args]), [
      ['claude', '--version'], ['claude', '--help'], ['claude', 'auth', 'status', '--json'],
    ]);
    assert.ok(probed.every(({ env }) => env.LARKSUITE_CLI_PROFILE === 'test-profile'));
    assert.ok(probed.every(({ env }) => env.PATH.startsWith(['/fake', '/fake-slack', ''].join(path.delimiter))));
    assert.deepEqual(await driver.connect(), { version: '2.1.327 (Claude Code)' });

    const refusals = [
      [{ '--version': 'something else 1.0' }, /unrecognised version/],
      [{ '--help': HELP.replace('--permission-prompts', '') }, /missing required flag --permission-prompts; upgrade Claude Code to 2\.1\.259 or newer/],
      [{ '--help': HELP.replace('--mcp-config', '') }, /missing required flag --mcp-config$/],
      [{ auth: 'not json' }, /auth status returned invalid JSON/],
      [{ auth: JSON.stringify({ loggedIn: false }) }, /claude is not logged in/],
      [{ auth: new Error('claude preflight failed: exit 1') }, /preflight failed: exit 1/],
    ];
    for (const [probes, reason] of refusals) await assert.rejects(attachDriver({ probes }).driver.preflight(), reason);
  });

  it('launches stream-json unattended with the policy, the Core\'s tools and OpenViking\'s own pieces switched off', () => {
    const { launched, dir } = attachDriver();
    const { command, args, env } = launched;
    assert.equal(command, 'claude');
    for (const value of ['--print', '--dangerously-skip-permissions', '--verbose', '--no-chrome']) assert.ok(args.includes(value), value);
    assert.equal(argAfter(args, '--permission-prompts'), 'none');
    assert.equal(argAfter(args, '--input-format'), 'stream-json');
    assert.equal(argAfter(args, '--output-format'), 'stream-json');
    assert.equal(argAfter(args, '--disallowed-tools'), 'EnterPlanMode,ExitPlanMode');
    assert.ok(!args.includes('--append-system-prompt'));
    assert.equal(fs.readFileSync(argAfter(args, '--append-system-prompt-file'), 'utf8'), 'POLICY');
    assert.equal(argAfter(args, '--model'), 'sonnet');
    assert.equal(argAfter(args, '--effort'), 'medium');
    // The owner's other MCP servers load alongside personal_agent; OpenViking's
    // plugin and servers are switched off by one settings layer.
    assert.ok(!args.includes('--strict-mcp-config'));
    const settings = JSON.parse(fs.readFileSync(argAfter(args, '--settings'), 'utf8'));
    assert.equal(path.dirname(argAfter(args, '--settings')), dir);
    assert.equal(settings.enabledPlugins['openviking-memory@openviking'], false);
    assert.ok(settings.deniedMcpServers.some(({ serverName }) => serverName === 'openviking'));
    assert.equal(settings.hooks, undefined);
    const mcpConfig = argAfter(args, '--mcp-config');
    assert.equal(path.dirname(mcpConfig), dir, 'in the directory that goes with the process');
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpConfig, 'utf8')).mcpServers.personal_agent.args, [
      '/release/packages/daemon/src/actions/mcp.mjs', '--socket', '/data/actions.sock', '--authority', 'token',
    ]);
    assert.equal(env.PERSONAL_AGENT_SOCKET, '/data/actions.sock');
    assert.equal(env.LARKSUITE_CLI_PROFILE, 'test-profile');
    assert.equal(env.CLAUDECODE, undefined);
  });

  it('names a new session with --session-id and one the CLI has with --resume, and leaves unset settings out', () => {
    const fresh = attachDriver({ launch: { model: '', effort: '' } }).launched.args;
    assert.match(argAfter(fresh, '--session-id'), /^[0-9a-f-]{36}$/);
    assert.ok(!fresh.includes('--resume'));
    assert.ok(!fresh.includes('--model'));
    assert.ok(!fresh.includes('--effort'));
    assert.notEqual(argAfter(attachDriver().launched.args, '--session-id'), argAfter(attachDriver().launched.args, '--session-id'));

    const resumed = attachDriver({ launch: { resume: 'ses-old' } }).launched.args;
    assert.equal(argAfter(resumed, '--resume'), 'ses-old');
    assert.ok(!resumed.includes('--session-id'));
  });

  it('passes the policy through a private file of the process, so no command line has to carry it', () => {
    // Windows caps a command line at 32767 characters; this policy is past it.
    const policy = 'system policy 中文 & "\n'.repeat(4000);
    const { launched, dir } = attachDriver({ launch: { systemPrompt: policy } });
    assert.ok(!launched.args.includes('--append-system-prompt'));
    const file = argAfter(launched.args, '--append-system-prompt-file');
    assert.equal(path.dirname(file), dir);
    assert.equal(fs.readFileSync(file, 'utf8'), policy);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(launched.args.join(' ').length < 32767);
  });

  for (const scheduler of ['workers', 'legacy']) {
    it(`installs the router hook only for workers scheduling (${scheduler})`, () => {
      const { launched } = attachDriver({ driverConfig: { ...config, scheduler } });
      const settings = JSON.parse(fs.readFileSync(argAfter(launched.args, '--settings'), 'utf8'));
      assert.equal(Boolean(settings.hooks?.PreToolUse), scheduler === 'workers');
    });
  }
});

describe('Claude driver: sessions, models and settings', () => {
  it('opens the session it was launched for, not ready before a prompt, with the catalogue read without one', async () => {
    const { session, launched, cli, written } = await openSession();
    assert.equal(written.length, 1, 'one initialize, no prompt');
    assert.deepEqual(session, {
      sessionId: argAfter(launched.args, '--session-id'),
      model: 'sonnet',
      effort: 'medium',
      ready: false,
      models: [
        { id: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-5', isDefault: true, effortsKnown: true, efforts: ['low', 'high'] },
        { id: 'sonnet', displayName: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5', isDefault: false, effortsKnown: true, efforts: ['low', 'high'] },
        { id: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', resolvedModel: undefined, isDefault: false, effortsKnown: true, efforts: [] },
      ],
    });
    assert.equal(cli.messages().length, 0);
  });

  it('answers listModels from the process\'s one catalogue, asks again after a failure, and never invents one', async () => {
    const { driver, cli } = await openSession();
    assert.equal((await driver.listModels()).length, 3);
    assert.equal(cli.controls('initialize').length, 1);

    const failing = attachDriver();
    const opened = failing.driver.open();
    const concurrent = failing.driver.listModels();
    await failing.cli.fail(failing.cli.controls('initialize')[0], 'not available');
    assert.equal((await opened).models, undefined);
    assert.equal(await concurrent, null);
    const again = failing.driver.listModels();
    assert.equal(failing.cli.controls('initialize').length, 2);
    await failing.cli.answer(failing.cli.controls('initialize')[1], { models: CATALOGUE });
    assert.equal((await again).length, 3);

    // A request the process takes with it resolves to nothing.
    const lost = attachDriver();
    const pending = lost.driver.listModels();
    lost.driver.detach(new Error('claude connection lost'));
    assert.equal(await pending, null);
  });

  it('resumes a session the process has loaded, and asks for a new launch when it ends without one', async () => {
    const env = attachDriver({ launch: { resume: 'ses-old' } });
    const resumed = env.driver.resume('ses-old');
    await env.cli.answer(env.cli.controls('initialize')[0], { models: [] });
    assert.deepEqual(await resumed, { sessionId: 'ses-old', model: 'sonnet', effort: 'medium', models: [], empty: false });
    // The CLI knows the session: a prompt names it.
    env.driver.prompt('hello', env.turn);
    assert.equal(env.cli.messages()[0].session_id, 'ses-old');

    const gone = attachDriver({ launch: { resume: 'ses-gone' } });
    const refused = assert.rejects(gone.driver.resume('ses-gone'),
      (error) => error.relaunch === true && /No conversation found/.test(error.message));
    await gone.cli.result({ subtype: 'error_during_execution', is_error: true, num_turns: 0, errors: ['No conversation found with session ID: ses-gone'] });
    await refused;
  });

  it('takes model and effort only at launch', async () => {
    const { driver } = await openSession();
    assert.equal(await driver.applySettings({ model: 'opus', effort: 'high' }), null);
  });
});

describe('Claude driver: a turn', () => {
  it('writes the prompt as a user message, acknowledges at init and ends at the result with the run\'s usage', async () => {
    const { driver, cli, seen, turn, trace } = await openSession({ observeUsage: true });
    driver.prompt('hello', turn);
    const [message] = cli.messages();
    assert.deepEqual(message.message, { role: 'user', content: [{ type: 'text', text: 'hello' }] });
    assert.match(message.uuid, /^[0-9a-f-]{36}$/);
    assert.equal('session_id' in message, false, 'the CLI has no transcript for the session yet');

    await cli.lifecycle(message.uuid, 'queued');
    await cli.lifecycle(message.uuid, 'started');
    await cli.init({ model: 'claude-sonnet-5-5' });
    await cli.feed({ type: 'assistant', message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'thinking', thinking: 'hm' }] } });
    await cli.feed({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }] } });
    await cli.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } });
    await cli.feed({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }] } });
    await cli.feed({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'denied', is_error: true }] } });
    assert.equal(seen.some(([name]) => name === 'ended'), false);
    await cli.result({
      result: 'done', total_cost_usd: 0.02,
      usage: { input_tokens: 4, cache_read_input_tokens: 900, cache_creation_input_tokens: 96, output_tokens: 50 },
    });
    await cli.lifecycle(message.uuid, 'completed');
    assert.deepEqual(seen, [
      ['acknowledged'],
      ['settingsChanged', { model: 'claude-sonnet-5-5' }],
      ['modelWorking', true],
      ['thinking', 'hm'],
      ['modelWorking', true],
      ['note', 'Looking.'],
      ['modelWorking', false],
      ['toolCalled', { id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
      ['toolEnded', { id: 'toolu_1', failed: false, output: 'a.txt' }],
      ['toolEnded', { id: 'toolu_2', failed: true, output: 'denied' }],
      ['agentUsage', { requests: 1, input: 1000, cachedInput: 900, output: 50, model: 'claude-sonnet-5-5', partial: false }],
      ['usage', { inputScope: 'turn', inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50, costUsd: 0.02 }],
      ['ended', { error: null, refused: false }],
    ]);
    // Every line both ways is in the frame trace.
    assert.equal(trace.filter(([direction]) => direction === 'out').length, 2);
    assert.equal(trace.filter(([direction]) => direction === 'in').length, 11);

    // The next prompt names the session the CLI now knows.
    driver.prompt('again', turn);
    assert.match(cli.messages()[1].session_id, /^[0-9a-f-]{36}$/);
  });

  it('fails the turn with the result\'s error, also one reported as success with is_error', async () => {
    const outcome = async (result) => {
      const { driver, cli, seen, turn } = await openSession();
      driver.prompt('hello', turn);
      await cli.result(result);
      return seen.at(-1)[1];
    };
    assert.match((await outcome({ subtype: 'success', is_error: true, result: "You've hit your session limit · resets 5:30pm (UTC)" })).error.message, /session limit/);
    assert.equal((await outcome({ subtype: 'error', result: 'failed' })).error.message, 'failed');
    assert.equal((await outcome({ subtype: 'error_max_turns', errors: ['too many', 'turns'] })).error.message, 'too many | turns');
    assert.equal((await outcome({ subtype: 'error_during_execution' })).error.message, 'Claude error: error_during_execution');
    // A tool result with is_error does not fail a run that succeeded.
    assert.deepEqual(await outcome({ subtype: 'success', is_error: false, result: 'done' }), { error: null, refused: false });
  });

  it('refuses a prompt that cannot be written', () => {
    const { driver, dir, seen, turn } = attachDriver();
    driver.attach({ write: () => { throw new Error('claude is disconnected'); }, trace() {} });
    driver.launch({ dir, ...LAUNCH });
    driver.prompt('hello', turn);
    assert.deepEqual(names(seen), ['ended']);
    assert.equal(seen[0][1].refused, true);
    assert.match(seen[0][1].error.message, /disconnected/);
  });

  it('skips a tool result too long to read, closes its tool, and ends the process for any other line over the bound', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('what is in this picture?', turn);
    await cli.init();
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_media',
      type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(5_000_001) } }] }] } })}\n`;
    for (let index = 0; index < line.length; index += 65_536) driver.receive(line.slice(index, index + 65_536));
    assert.deepEqual(seen.at(-1), ['toolEnded', { id: 'toolu_media', failed: false, output: '[omitted: event over 5000000 bytes]' }]);
    await cli.result({ result: 'a cat' });
    assert.deepEqual(seen.at(-1), ['ended', { error: null, refused: false }]);

    driver.receive(`{"type":"assistant","message":"${'A'.repeat(5_000_001)}"}\n`);
    assert.equal(seen.at(-1)[0], 'fatal');
    assert.match(seen.at(-1)[1].message, /claude stdout line exceeded local limit/);
  });

  it('reports only the main session compact boundary', async () => {
    const { cli, seen } = await openSession();
    await cli.feed({ type: 'system', subtype: 'compact_boundary', parent_tool_use_id: 'subagent' });
    await cli.feed({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } });
    assert.deepEqual(seen, [['contextCompacted', undefined]]);
  });

  it('denies a permission request in its own shape, refuses any other control request, and says so', async () => {
    const { cli, seen, written } = await openSession();
    await cli.feed({ type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool', tool_name: 'Bash' } });
    const denied = written.at(-1);
    assert.equal(denied.type, 'control_response');
    assert.deepEqual([denied.response.request_id, denied.response.subtype, denied.response.response.behavior], ['permission', 'success', 'deny']);
    assert.match(denied.response.response.message, /unattended daemon/);
    await cli.feed({ type: 'control_request', request_id: 'unknown', request: { subtype: 'future_interaction' } });
    assert.deepEqual([written.at(-1).response.request_id, written.at(-1).response.subtype], ['unknown', 'error']);
    const responses = written.length;
    // --permission-prompts none: the CLI denied a prompt itself.
    await cli.feed({ type: 'system', subtype: 'permission_denied' });
    assert.equal(written.length, responses);
    assert.deepEqual(seen, [
      ['interactionDeclined', 'can_use_tool'], ['interactionDeclined', 'future_interaction'], ['interactionDeclined', 'permission_denied'],
    ]);
  });

  it('says so when a run starts with OpenViking\'s own plugin or server loaded', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    await cli.init({ plugins: [{ name: 'openviking-memory' }, { name: 'other' }], mcp_servers: [{ name: 'personal_agent' }, 'openviking'] });
    assert.deepEqual(seen.find(([name]) => name === 'openVikingLoaded'), ['openVikingLoaded', ['openviking-memory', 'openviking']]);
  });
});

describe('Claude driver: steering and cancelling', () => {
  it('a steer is taken when a run reads it, and the turn ends at that run\'s result', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    const [prompt] = cli.messages();
    await cli.lifecycle(prompt.uuid, 'started');
    await cli.init();
    assert.equal(driver.canSteer(), true);
    driver.steer('live correction', steer('steer'));
    const message = cli.messages()[1];
    assert.equal(message.message.content[0].text, 'live correction');
    await cli.lifecycle(message.uuid, 'queued');
    assert.deepEqual(names(seen), ['acknowledged']);
    await cli.lifecycle(message.uuid, 'started');
    assert.deepEqual(names(seen), ['acknowledged', 'steer taken']);
    await cli.lifecycle(message.uuid, 'completed');
    await cli.result({ usage: { input_tokens: 10, output_tokens: 5 } });
    assert.deepEqual(names(seen).slice(-2), ['usage', 'ended']);
  });

  it('a steer the run did not read is run by the CLI next: the turn lasts until that run\'s result, and its usage adds up', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    const [prompt] = cli.messages();
    await cli.lifecycle(prompt.uuid, 'started');
    await cli.init();
    driver.steer('late', steer('steer'));
    const late = cli.messages()[1];
    await cli.lifecycle(late.uuid, 'queued');
    await cli.result({ result: 'first answer', total_cost_usd: 0.01, usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 } });
    await cli.lifecycle(prompt.uuid, 'completed');
    assert.equal(names(seen).includes('ended'), false, 'the queued message is still to run');
    await cli.lifecycle(late.uuid, 'started');
    await cli.init();
    await cli.result({ result: 'late answer', total_cost_usd: 0.03, usage: { input_tokens: 200, cache_read_input_tokens: 150, output_tokens: 7 } });
    assert.deepEqual(seen.filter(([name]) => ['steer taken', 'usage', 'ended'].includes(name)), [
      ['usage', { inputScope: 'turn', inputTokens: 150, cachedInputTokens: 50, outputTokens: 20, costUsd: 0.01 }],
      ['steer taken'],
      ['usage', { inputScope: 'turn', inputTokens: 500, cachedInputTokens: 200, outputTokens: 27, costUsd: 0.03 }],
      ['ended', { error: null, refused: false }],
    ]);
  });

  it('distinguishes an absent cache count from a measured zero', async () => {
    for (const cache of [undefined, null, 0]) {
      const { driver, cli, seen, turn } = await openSession();
      driver.prompt('first', turn);
      await cli.init();
      await cli.result({ usage: { input_tokens: 123, cache_read_input_tokens: cache, output_tokens: 4 } });
      const usage = seen.find(([name]) => name === 'usage')[1];
      assert.equal(usage.inputTokens, 123);
      assert.equal(Object.hasOwn(usage, 'cachedInputTokens'), cache === 0);
    }
  });

  it('a CLI that reports no lifecycle is taken to have read every message by the first result', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('first', turn);
    await cli.init();
    driver.steer('live correction', steer('steer'));
    await cli.result();
    assert.deepEqual(names(seen), ['acknowledged', 'steer taken', 'ended']);
  });

  it('drops a steer that cannot be written and keeps the turn', async () => {
    const env = attachDriver();
    let broken = false;
    env.driver.attach({ write: () => { if (broken) throw new Error('claude is disconnected'); }, trace() {} });
    env.driver.launch({ dir: env.dir, ...LAUNCH });
    env.driver.prompt('first', env.turn);
    broken = true;
    env.driver.steer('lost', env.steer('steer'));
    assert.deepEqual(env.seen, [['steer dropped', 'claude is disconnected']]);
  });

  it('cancels with an interrupt, takes what it left queued out of the queue, and is done at the interrupted run\'s result', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('stuck', turn);
    const [prompt] = cli.messages();
    await cli.lifecycle(prompt.uuid, 'started');
    await cli.init();
    driver.steer('queued', steer('steer'));
    const queued = cli.messages()[1];
    await cli.lifecycle(queued.uuid, 'queued');

    let cancelled = false;
    driver.cancel().then(() => { cancelled = true; });
    assert.equal(driver.canSteer(), false, 'a message queued behind the interrupt would run after it');
    const [interrupt] = cli.controls('interrupt');
    await cli.answer(interrupt, { still_queued: [queued.uuid] });
    const [dequeue] = cli.controls('cancel_async_message');
    assert.equal(dequeue.request.message_uuid, queued.uuid);
    await cli.lifecycle(queued.uuid, 'cancelled');
    await cli.answer(dequeue, { cancelled: true, message_uuid: queued.uuid });
    assert.deepEqual(seen.at(-1), ['steer dropped', 'claude took the message out of its queue']);
    assert.equal(cancelled, false, 'the interrupted run has not ended');
    await cli.result({ subtype: 'error_during_execution', is_error: true });
    await cli.lifecycle(prompt.uuid, 'cancelled');
    assert.equal(cancelled, true);
    assert.equal(seen.at(-1)[0], 'ended');
    assert.match(seen.at(-1)[1].error.message, /error_during_execution/);
  });

  it('a queued message the interrupt could not take back is waited for: the CLI runs it next', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('stuck', turn);
    const [prompt] = cli.messages();
    await cli.lifecycle(prompt.uuid, 'started');
    driver.steer('queued', steer('steer'));
    const queued = cli.messages()[1];
    await cli.lifecycle(queued.uuid, 'queued');
    let cancelled = false;
    driver.cancel().then(() => { cancelled = true; });
    await cli.answer(cli.controls('interrupt')[0], {});
    await cli.result({ subtype: 'error_during_execution', is_error: true });
    assert.equal(cancelled, false);
    await cli.lifecycle(queued.uuid, 'started');
    await cli.result();
    assert.equal(cancelled, true);
    assert.deepEqual(names(seen).slice(-2), ['steer taken', 'ended']);
  });

  it('a prompt cancelled before any run read it was refused; losing the process rejects a waiting cancel', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('never read', turn);
    const [prompt] = cli.messages();
    await cli.lifecycle(prompt.uuid, 'queued');
    const cancelling = driver.cancel();
    await cli.answer(cli.controls('interrupt')[0], { still_queued: [prompt.uuid] });
    await cli.lifecycle(prompt.uuid, 'cancelled');
    await cancelling;
    assert.equal(seen.at(-1)[1].refused, true);

    const lost = await openSession();
    lost.driver.prompt('stuck', lost.turn);
    const waiting = lost.driver.cancel();
    lost.driver.detach(new Error('claude connection lost'));
    await assert.rejects(waiting, /connection lost/);
    assert.equal(names(lost.seen).includes('ended'), false);
  });
});
