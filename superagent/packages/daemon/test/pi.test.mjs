// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { PI_BUILTIN_EXTENSIONS } from '../src/ov-isolation.mjs';
import { journalFixture } from './ov-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { after, describe, it } from 'node:test';
import { managedPiBin, piToolArgs, sanitizePiEnv, PI_VERSION, PI_MCP_EXTENSION, PI_MCP_STATUS } from '../src/pi-runtime.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { getRuntimeDefinition } from '../src/runtime-catalog.mjs';
import { createPiDriver, piRequestFailure } from '../src/runtime/drivers/pi.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';

// The Pi runtime as the factory builds it: the engine over the Pi driver,
// against a scripted `pi --mode rpc` child. Each engine mechanism is
// runtime-engine.test.mjs's business; here the driver's protocol and the
// engine run together.

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const PI_EFFORTS = getRuntimeDefinition('pi').efforts;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-pi-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const baseConfig = {
  piBin: 'pi',
  piEffort: 'medium',
  workspace: path.join(root, 'workspace'),
  projectDir: '/release',
  dataDir: path.join(root, 'data'),
  databasePath: path.join(root, 'test.sqlite3'),
  profile: 'test-profile',
  connectors: ['lark'],
  larkCliBin: '/fake/lark-cli',
  slackCliBin: '/fake-slack/slack',
  actionSocketPath: localSocketPath(path.join(root, 'data')),
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
  sendTimeoutMs: 5_000,
  maxReplyChars: 1_000,
  dryRun: true,
};

// A Pi that never runs. It says its MCP tools are there and answers the
// commands of a start by itself, as Pi does once its session exists, and it
// takes every prompt and steer; what a run does, a test feeds it.
// `answers[type]` replaces an answer: a function of the command giving the
// response's fields, or false to leave the command to the test.
class FakePi extends EventEmitter {
  constructor({ mcpStatus = 'ready', state = {}, answers = {} } = {}) {
    super();
    this.pid = 987_654_322;
    this.exitCode = null;
    this.commands = [];
    this.answers = {
      set_steering_mode: () => ({}),
      get_state: () => ({ data: { model: { provider: 'openai', id: 'gpt-4o' }, thinkingLevel: 'medium', messageCount: 0, ...state } }),
      prompt: () => ({ data: { disposition: 'started' } }),
      steer: () => ({ data: { disposition: 'queued' } }),
      clear_queue: () => ({ data: { steering: [], followUp: [] } }),
      abort: () => ({}),
      ...answers,
    };
    this.stdin = new EventEmitter();
    this.stdin.writable = true;
    this.stdin.write = (value) => {
      const command = JSON.parse(value);
      this.commands.push(command);
      const answer = this.answers[command.type];
      if (answer) queueMicrotask(() => this.respond(command, answer(command)));
      return true;
    };
    this.stdout = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter();
    this.stderr.setEncoding = () => {};
    if (mcpStatus) queueMicrotask(() => this.feed({ type: 'extension_ui_request', method: 'notify', message: `${PI_MCP_STATUS}:${mcpStatus}` }));
  }

  feed(value) { this.stdout.emit('data', `${JSON.stringify(value)}\n`); }
  respond(command, fields = {}) {
    this.feed({ type: 'response', id: command.id, command: command.type, success: true, ...fields });
  }
  refuse(command, error) { this.respond(command, { success: false, error }); }
  ofType(type) { return this.commands.filter((command) => command.type === type); }
  get prompts() { return this.ofType('prompt').map((command) => command.message); }
  get steers() { return this.ofType('steer').map((command) => command.message); }
  settle() { this.feed({ type: 'agent_settled' }); }
  finish(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

const helpFlags = [
  '--mode', '--append-system-prompt', '--thinking', '--session-id', '--session-dir',
  '--model', '--extension', '--approve', '--no-extensions', 'rpc',
].join('\n');

function makeStore({ globalOverride = {} } = {}) {
  let global = {
    sessionId: null,
    policyHash: null,
    runtime: null,
    epoch: 0,
    syncedThroughSeq: 0,
    sessionReady: false,
    ...globalOverride,
  };
  const activities = [];
  const rows = [
    {
      seq: 1, epoch: 1, kind: 'inbound', status: 'COMMITTED', atMs: 1,
      inboundSeq: 1, chatId: 'oc_old12345678', threadId: null,
      messageId: 'om_old12345678', actor: 'ou_old12345678', text: 'earlier question',
    },
    {
      seq: 2, epoch: 1, kind: 'outbound', status: 'COMMITTED', atMs: 2,
      inboundSeq: null, chatId: 'oc_old12345678', threadId: null,
      messageId: 'om_answer123456', actor: 'me', text: 'earlier answer',
    },
    {
      seq: 3, epoch: 1, kind: 'inbound', status: 'COMMITTED', atMs: 3,
      inboundSeq: 7, chatId: 'oc_now12345678', threadId: null,
      messageId: 'om_now12345678', actor: 'ou_now12345678', text: 'current request',
    },
    {
      seq: 4, epoch: 1, kind: 'inbound', status: 'COMMITTED', atMs: 4,
      inboundSeq: 8, chatId: 'oc_now12345678', threadId: null,
      messageId: 'om_fix12345678', actor: 'ou_now12345678', text: 'live correction',
    },
  ];
  return {
    activities,
    recentCognitionJournal: journalFixture(rows),
    getGlobalSession: () => global,
    publishOwnedSession({ runtime, sessionId, policyHash, epoch, acceptedThroughSeq, sessionReady }) {
      global = {
        sessionId,
        policyHash,
        runtime,
        epoch,
        syncedThroughSeq: acceptedThroughSeq,
        sessionReady,
      };
      return true;
    },
    advanceOwnedSessionAcceptance({ sessionId, acceptedThroughSeq }) {
      if (global.sessionId !== sessionId) return false;
      global = {
        ...global,
        syncedThroughSeq: Math.max(global.syncedThroughSeq, acceptedThroughSeq),
      };
      return true;
    },
    markOwnedSessionUnresumable({ sessionId }) {
      if (global.sessionId !== sessionId) return false;
      global = { ...global, sessionReady: false };
      return true;
    },
    global: () => global,
    getSetting: () => null,
    recordActivity(activity) { activities.push(activity); },
    cognitionJournal(_epoch, through, after = 0) {
      return rows.filter((row) => row.seq > after && row.seq <= through);
    },
    cognitionJournalBeforeInbound(inboundSeq) {
      const row = rows.find((item) => item.kind === 'inbound' && item.inboundSeq === inboundSeq);
      return row ? row.seq - 1 : rows.at(-1).seq;
    },
    cognitionJournalSeqForInbound(inboundSeq) {
      return rows.find((item) => item.kind === 'inbound' && item.inboundSeq === inboundSeq)?.seq ?? 0;
    },
  };
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('timed out waiting for condition');
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

// `persistent` are the long-lived children, in launch order; `calls` every
// spawn, the preflight's runs included.
function harness({ config = baseConfig, model = 'openai/gpt-4o', store = makeStore(), agentOptions = {}, version = PI_VERSION, pi = () => new FakePi() } = {}) {
  const calls = [];
  const persistent = [];
  const spawn = (bin, args, options) => {
    const probe = args.includes('--version') || args.includes('--help');
    const child = probe ? new FakePi({ mcpStatus: null }) : pi(persistent.length);
    calls.push({ bin, args, child, options });
    if (!probe) {
      persistent.push(child);
      return child;
    }
    queueMicrotask(() => {
      child.stdout.emit('data', args.includes('--version') ? `${version}\n` : helpFlags);
      child.finish();
    });
    return child;
  };
  const failures = [];
  const successes = [];
  const abandoned = [];
  const agent = new SessionRuntime(config, store, quietLogger, {
    authorityToken: 'token-pi',
    cognitionEpoch: 1,
    // The instance's configured model, as AgentRuntime passes it.
    initialModel: model,
    spawn,
    terminateProcessTree: (child, signal) => child.finish(signal === 'SIGKILL' ? 137 : 0, signal),
    startTimeoutMs: 200,
    startStabilityMs: 1,
    reconnectBaseMs: 1,
    reconnectCapMs: 2,
    onTurnFailed: (failure) => failures.push(failure),
    onTurnSucceeded: (info) => successes.push(info),
    onTurnAbandoned: (info) => abandoned.push(info),
    onAvailable: () => {},
    ...agentOptions,
  }, (driverOptions) => createPiDriver({
    ...driverOptions,
    isolationArgs: async () => ['-ne', ...PI_BUILTIN_EXTENSIONS.flatMap((entry) => ['--extension', entry])],
  }));
  return { agent, calls, persistent, store, failures, successes, abandoned };
}

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
// Submit, and let Pi answer the command it was written as.
async function deliver(agent, text, seq = null, receiptId = undefined) {
  agent.submit([{ text, seq, receiptId }]);
  await flush();
}

describe('Pi runtime: start', () => {
  it('preflights, starts pi --mode rpc, and prefixes the first real turn', async () => {
    const { agent, calls, persistent, store } = harness();
    await agent.start();

    const args = calls.at(-1).args;
    assert.equal(argAfter(args, '--mode'), 'rpc');
    assert.equal(argAfter(args, '--thinking'), 'medium');
    assert.equal(argAfter(args, '--model'), 'openai/gpt-4o');
    assert.equal(argAfter(args, '--session-id'), agent.threadId);
    assert.equal(argAfter(args, '--session-dir'), path.join(baseConfig.dataDir, 'pi-sessions'));
    assert.ok(args.includes('--approve'));
    const env = calls.at(-1).options.env;
    assert.equal(env.LARKSUITE_CLI_PROFILE, 'test-profile');
    assert.ok(calls.every((call) => call.options.env.PATH.startsWith(['/fake', '/fake-slack', ''].join(path.delimiter))));
    assert.equal(env.PERSONAL_AGENT_SOCKET, baseConfig.actionSocketPath);
    assert.equal(env.PERSONAL_AGENT_AUTHORITY, 'token-pi');
    assert.equal(env.LARK_APP_SECRET, undefined);
    assert.equal(env.PI_LARK_TOOLS_CONFIG, undefined);
    const promptPath = argAfter(args, '--append-system-prompt');
    const runtimePrompt = fs.readFileSync(promptPath, 'utf8');
    assert.equal(runtimePrompt, assembleConversationPolicy(baseConfig, { runtime: 'pi' }));
    // A router that does the work itself: a command without a timeout cannot
    // hold every chat, and the model knows to give longer work its own.
    assert.match(runtimePrompt, /stopped after 5 minutes, and none runs longer than 60/);
    assert.deepEqual([env.PERSONAL_AGENT_SHELL_DEFAULT_S, env.PERSONAL_AGENT_SHELL_MAX_S, env.PERSONAL_AGENT_SHELL_LIMIT_S],
      ['300', '3600', undefined]);
    assert.doesNotMatch(runtimePrompt, /Agent tools from bash|actions\/cli\.mjs/);
    assert.doesNotMatch(runtimePrompt, /lark-cli im \+messages-reply/);
    assert.equal(args[args.lastIndexOf('--extension') + 1], PI_MCP_EXTENSION);
    // Pi's own OpenViking extension stays off; its built-ins load by name.
    assert.ok(args.includes('-ne'));
    assert.deepEqual(args.filter((arg, index) => args[index - 1] === '--extension' && arg.startsWith('builtin:')),
      PI_BUILTIN_EXTENSIONS);
    assert.deepEqual(JSON.parse(env.PERSONAL_AGENT_MCP_CONFIG), {
      command: process.execPath,
      args: [baseConfig.actionMcpPath, '--socket', baseConfig.actionSocketPath, '--authority', 'token-pi'],
      timeout: 10,
    });
    // Ready once Pi has answered its first command, with the session it runs.
    assert.deepEqual(persistent[0].commands.map((command) => command.type), ['set_steering_mode', 'get_state']);
    assert.deepEqual(persistent[0].commands[0].mode, 'all');
    assert.deepEqual(agent.state, { connected: true, activeTurn: 0, queued: 0 });
    assert.deepEqual([store.global().runtime, store.global().sessionId, store.global().sessionReady], ['pi', agent.threadId, true]);

    await deliver(agent, '[chat=oc_now12345678 message_id=om_now12345678] current request', 7);
    const [prompt] = persistent[0].prompts;
    assert.match(prompt, /daemon recent history/);
    assert.match(prompt, /earlier question/);
    assert.match(prompt, /earlier answer/);
    assert.match(prompt, /history above, new messages below/);
    assert.match(prompt, /current request$/);
    // Which model and effort the turn runs on is in its first row.
    const started = store.activities.find((activity) => activity.kind === 'agent.turn_started');
    assert.deepEqual([started.metadata.model, started.metadata.effort], ['openai/gpt-4o', 'medium']);
    await agent.stop();
    assert.equal(fs.existsSync(promptPath), false, 'the policy file goes with the process');
  });

  it('caps a workers router\'s own shell instead of giving it the default timeout', async () => {
    const { agent, calls } = harness({ config: { ...baseConfig, scheduler: 'workers' } });
    await agent.start();
    const { args, options: { env } } = calls.at(-1);
    assert.deepEqual([env.PERSONAL_AGENT_SHELL_LIMIT_S, env.PERSONAL_AGENT_WORK_TOOL_BUDGET, env.PERSONAL_AGENT_SHELL_DEFAULT_S, env.PERSONAL_AGENT_SHELL_MAX_S],
      ['30', '6', undefined, undefined]);
    const runtimePrompt = fs.readFileSync(argAfter(args, '--append-system-prompt'), 'utf8');
    assert.match(runtimePrompt, /keep commands within 30 seconds/);
    assert.doesNotMatch(runtimePrompt, /stopped after 5 minutes/);
    await agent.stop();
  });

  it('runs the managed Pi with the daemon Node, and an explicit PI_BIN as given', async () => {
    const managed = harness({ config: { ...baseConfig, piBin: managedPiBin() } });
    await managed.agent.start();
    assert.equal(managed.calls.length, 3);
    for (const { bin, args } of managed.calls) {
      assert.equal(bin, process.execPath);
      assert.equal(args[0], managedPiBin());
    }
    assert.deepEqual(managed.calls.at(-1).args.slice(1, 3), ['--mode', 'rpc']);
    await managed.agent.stop();

    const explicit = harness();
    await explicit.agent.start();
    for (const { bin, args } of explicit.calls) {
      assert.equal(bin, 'pi');
      assert.notEqual(args[0], managedPiBin());
    }
    await explicit.agent.stop();
  });

  it('rejects unsupported Pi versions before starting a session', async () => {
    const { agent, persistent } = harness({ version: '0.87.1' });
    await assert.rejects(agent.start(), /Pi .* is required.*npm ci/);
    assert.equal(persistent.length, 0);
    assert.equal(agent.state.connected, false);
  });

  it('does not report ready when the Pi process starts without MCP tools, or does not answer its first command', async () => {
    for (const pi of [() => new FakePi({ mcpStatus: null }), () => new FakePi({ answers: { set_steering_mode: false } })]) {
      const { agent, persistent, store } = harness({ pi, agentOptions: { startTimeoutMs: 25 } });
      const keepAlive = setTimeout(() => {}, 1_000);
      await assert.rejects(agent.start(), /pi start timed out; check that built-in MCP is enabled/);
      clearTimeout(keepAlive);
      assert.equal(agent.state.connected, false);
      assert.equal(store.global().sessionReady, false);
      assert.notEqual(persistent[0].exitCode, null);
    }
  });

  it('fails the start when an extension opens a dialog before Pi reads commands', async () => {
    const { agent, persistent, store } = harness({ pi: () => {
      const child = new FakePi({ answers: { set_steering_mode: false } });
      const { write } = child.stdin;
      child.stdin.write = (value) => {
        if (JSON.parse(value).type === 'set_steering_mode') {
          queueMicrotask(() => child.feed({ type: 'extension_ui_request', id: 'startup-dialog', method: 'confirm', title: 'Trust?' }));
        }
        return write(value);
      };
      return child;
    } });
    await assert.rejects(agent.start(), /interactive dialog during startup/);
    assert.equal(agent.state.connected, false);
    assert.equal(store.global().sessionReady, false);
    assert.notEqual(persistent[0].exitCode, null);
    assert.equal(persistent[0].ofType('extension_ui_response').length, 0, 'Pi cannot read a dialog answer before session_start returns');
  });

  it('rejects failed MCP initialization without publishing the session', async () => {
    const { agent, store } = harness({ pi: () => new FakePi({ mcpStatus: 'failed' }) });
    await assert.rejects(agent.start(), /could not load the Core MCP tools/);
    assert.equal(store.global().sessionReady, false);
  });

  it('resumes the stored session under its id, and owes the catch-up again when Pi made a new one of it', async () => {
    const policyHash = harness().agent.sessionDescriptor.policyHash;
    const stored = () => makeStore({
      globalOverride: { sessionId: 'ses-stored', policyHash, runtime: 'pi', epoch: 1, syncedThroughSeq: 3, sessionReady: true },
    });
    const kept = harness({ store: stored(), pi: () => new FakePi({ state: { messageCount: 6 } }) });
    await kept.agent.start();
    assert.equal(argAfter(kept.calls.at(-1).args, '--session-id'), 'ses-stored');
    await deliver(kept.agent, 'live correction', 8);
    assert.deepEqual(kept.persistent[0].prompts, ['live correction']);
    await kept.agent.stop();

    // Pi found no session of that id and made an empty one.
    const lost = harness({ store: stored() });
    await lost.agent.start();
    assert.equal(lost.agent.threadId, 'ses-stored');
    assert.equal(lost.store.global().syncedThroughSeq, 0);
    await deliver(lost.agent, 'live correction', 8);
    assert.match(lost.persistent[0].prompts[0], /earlier question[^]*live correction$/);
    await lost.agent.stop();
  });
});

describe('Pi runtime: turns', () => {
  it('writes steer for a second input during an active turn, not a second unadorned prompt', async () => {
    const { agent, persistent, successes, store } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'first request', 7);
    await deliver(agent, 'live correction', 8);
    assert.equal(child.prompts.length, 1);
    assert.match(child.prompts[0], /first request$/);
    assert.deepEqual(child.steers, ['live correction']);
    assert.equal(agent.turnInProgress, true);
    // One low-level run ending is not the end: Pi goes on with what is queued.
    child.feed({ type: 'agent_end', messages: [], willRetry: true });
    assert.equal(agent.turnInProgress, true);
    child.settle();
    assert.equal(agent.turnInProgress, false);
    assert.deepEqual(successes, [{ inboundSeqs: [7, 8] }]);
    assert.equal(store.global().syncedThroughSeq, 4);
    await agent.stop();
  });

  it('ends a prompt an extension handled without waiting for a run, and fails one Pi refuses', async () => {
    const answers = [{ data: { disposition: 'handled' } }, { success: false, error: 'prompt rejected' }];
    const { agent, persistent, successes, failures } = harness({ pi: () => new FakePi({ answers: { prompt: () => answers.shift() } }) });
    await agent.start();
    await deliver(agent, '/extension-command', 7);
    assert.deepEqual(successes, [{ inboundSeqs: [7] }]);
    await deliver(agent, 'refused', 8);
    assert.deepEqual(failures, [{ inboundSeqs: [8], error: 'prompt rejected' }]);
    assert.equal(persistent[0].ofType('prompt').length, 2);
    await agent.stop();
  });

  it('gives a steer Pi answered only after the run had settled, and one it refused, a turn of their own', async () => {
    const { agent, persistent, successes } = harness({ pi: () => new FakePi({ answers: { steer: false } }) });
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'first request', 7);
    await deliver(agent, 'late steer', null, 'receipt-late');
    child.settle();
    await flush();
    assert.deepEqual(successes, [{ inboundSeqs: [7] }]);
    assert.deepEqual(child.prompts.slice(1), ['late steer']);
    // Pi queued it after all: it is taken out of Pi's queue, since the prompt
    // of the next turn carries it already.
    child.respond(child.ofType('steer')[0], { data: { disposition: 'queued' } });
    assert.equal(child.ofType('clear_queue').length, 1);

    await deliver(agent, 'refused steer', 8);
    child.refuse(child.ofType('steer')[1], 'Agent is not streaming');
    child.settle();
    await flush();
    assert.deepEqual(successes[1], { inboundSeqs: [], receiptIds: ['receipt-late'] });
    assert.deepEqual(child.prompts.slice(2), ['refused steer']);
    child.settle();
    assert.deepEqual(successes[2], { inboundSeqs: [8] });
    await agent.stop();
  });

  it('records a turn\'s rows: reasoning, the message, a tool, and the last message\'s usage', async () => {
    const { agent, persistent, store } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'request', 7);
    child.feed({ type: 'agent_start' });
    child.feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hm' } });
    child.feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', content: 'weighing it' } });
    child.feed({ type: 'message_update', assistantMessageEvent: { type: 'text_end', content: 'I will look.' } });
    child.feed({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'ls' } });
    assert.equal(agent.modelWorking, false);
    child.feed({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false });
    assert.equal(agent.modelWorking, true);
    child.feed({ type: 'message_end', message: { stopReason: 'stop', usage: { input: 100, cacheRead: 800, cacheWrite: 50, output: 20, cost: { total: 0.01 } } } });
    child.settle();
    const row = (kind) => store.activities.find((activity) => activity.kind === kind);
    assert.equal(row('agent.thinking').metadata.thinking, 'weighing it');
    assert.deepEqual([row('agent.note').summary, row('agent.note').metadata.delivery], ['I will look.', 'telemetry_only']);
    assert.deepEqual([row('agent.tool_called').summary, row('agent.tool_called').metadata.input], ['bash', '{"command":"ls"}']);
    assert.deepEqual([row('agent.tool_completed').status, row('agent.tool_completed').metadata.output], ['COMPLETED', 'a.txt']);
    const { durationMs, ...usage } = row('agent.turn_completed').metadata;
    assert.deepEqual(usage, { runtime: 'pi', inboundSeqs: [7], inputScope: 'lastCall', inputTokens: 950, cachedInputTokens: 800, outputTokens: 20, costUsd: 0.01 });
    await agent.stop();
  });

  it('records only completed compactions without copying the summary', async () => {
    let compactions = 0;
    const { agent, persistent, store } = harness({ agentOptions: { onContextCompacted: () => { compactions += 1; } } });
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'request', 7);
    child.feed({ type: 'compaction_end', aborted: true });
    child.feed({ type: 'compaction_end', errorMessage: 'failure' });
    assert.equal(compactions, 0);
    child.feed({ type: 'compaction_end', result: { summary: 'private text' }, aborted: false });
    assert.equal(compactions, 1);
    child.settle();
    const rows = store.activities.filter((a) => a.kind === 'agent.context_compacted');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].inboundSeq, 7);
    assert.deepEqual(rows[0].metadata, { runtime: 'pi' });
    child.feed({ type: 'compaction_end', result: { summary: 'private text' } });
    assert.equal(compactions, 2);
    const idle = store.activities.at(-1);
    assert.equal(idle.kind, 'agent.context_compacted');
    assert.equal(idle.inboundSeq, undefined);
    assert.deepEqual(idle.metadata, { runtime: 'pi' });
    await agent.stop();
  });

  it('skips an oversized tool result echo and finishes the turn, but still fails on an oversized line it needs', async () => {
    // A get_message_media result with a large image, echoed on one stdout line
    // and delivered in pipe-sized chunks.
    const emitLine = (child, value) => {
      const line = `${JSON.stringify(value)}\n`;
      for (let index = 0; index < line.length; index += 65_536) child.stdout.emit('data', line.slice(index, index + 65_536));
    };
    const image = { type: 'image', data: 'A'.repeat(5_000_001), mimeType: 'image/png' };

    const { agent, persistent, failures, store } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'what is in this picture?', 7);
    child.feed({ type: 'tool_execution_start', toolCallId: 'call_media', toolName: 'get_message_media', args: {} });
    emitLine(child, { type: 'tool_execution_end', toolCallId: 'call_media', toolName: 'get_message_media',
      result: { content: [image] }, isError: false });
    emitLine(child, { type: 'agent_end', messages: [{ role: 'toolResult', content: [image] }] });
    child.settle();

    assert.equal(agent.turnInProgress, false);
    assert.equal(child.exitCode, null);
    assert.deepEqual(failures, []);
    const completed = store.activities.find((activity) => activity.kind === 'agent.tool_completed');
    assert.equal(completed.metadata.toolId, 'call_media');
    assert.equal(completed.metadata.toolName, 'get_message_media');
    await agent.stop();

    const needed = harness();
    await needed.agent.start();
    await deliver(needed.agent, 'what is in this picture?', 7);
    emitLine(needed.persistent[0], { type: 'response', command: 'get_state', success: true, data: image.data });
    assert.equal(needed.persistent[0].exitCode, 137);
    await waitFor(() => needed.failures.length === 1);
    assert.match(needed.failures[0].error, /pi stdout line exceeded local limit/);
    await needed.agent.stop();
  });

  it('includes the redacted upstream error when Pi stops with error, with the status and type in front of it', async () => {
    const { agent, persistent, failures } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'request', 7);
    child.feed({ type: 'message_end', message: { stopReason: 'error', errorMessage: 'rate limited\nAuthorization: Bearer secret-token-value' } });
    child.settle();
    assert.deepEqual(failures.map((info) => info.error), ['pi stop: error: rate limited Authorization: [REDACTED] [REDACTED]']);

    await deliver(agent, 'request', 8);
    child.feed({ type: 'message_end', message: { stopReason: 'error', errorMessage: '429: {"type":"rate_limit_error","message":"request failed"}' } });
    child.settle();
    assert.deepEqual(failures[1].failure, { status: 429, code: 'RATE_LIMIT_ERROR' });
    assert.deepEqual(piRequestFailure('503 Service Unavailable'), { status: 503 });
    assert.equal(piRequestFailure('fetch failed'), null, 'no status in front: nothing structured to hand on');
    await agent.stop();
  });

  it('does not fail a turn that recovered after a truncated assistant message, but one whose last message was truncated', async () => {
    const { agent, persistent, failures } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'request', 7);
    child.feed({ type: 'message_end', message: { stopReason: 'length' } });
    child.feed({ type: 'message_update', assistantMessageEvent: { type: 'error', reason: 'stream broke' } });
    child.feed({ type: 'message_end', message: { stopReason: 'toolUse' } });
    child.feed({ type: 'message_end', message: { stopReason: 'stop' } });
    child.settle();
    assert.equal(agent.turnInProgress, false);
    assert.deepEqual(failures, []);

    await deliver(agent, 'request', 8);
    child.feed({ type: 'message_end', message: { stopReason: 'toolUse' } });
    child.feed({ type: 'message_end', message: { stopReason: 'length' } });
    child.settle();
    assert.deepEqual(failures.map((info) => info.error), ['pi stop: length']);
    await agent.stop();
  });

  it('cancels every dialog an extension opens, without waiting for an acknowledgement, and leaves notifications alone', async () => {
    const { agent, persistent, store } = harness();
    await agent.start();
    const child = persistent[0];
    const before = child.commands.length;
    for (const method of ['confirm', 'select', 'input', 'editor']) {
      child.feed({ type: 'extension_ui_request', id: `dialog-${method}`, method, title: 'secret prompt' });
      assert.deepEqual(child.commands.at(-1), { type: 'extension_ui_response', id: `dialog-${method}`, cancelled: true });
    }
    child.feed({ type: 'extension_ui_request', method: 'notify', message: `${PI_MCP_STATUS}:ready` });
    child.feed({ type: 'extension_ui_request', method: 'setStatus', id: 'status' });
    assert.equal(child.commands.length, before + 4);
    const declined = store.activities.filter((activity) => activity.kind === 'agent.interaction_declined');
    assert.deepEqual(declined.map((activity) => activity.summary), ['extension confirm', 'extension select', 'extension input', 'extension editor']);
    assert.doesNotMatch(JSON.stringify(store.activities), /secret prompt/);
    await agent.stop();
  });
});

describe('Pi runtime: model and effort', () => {
  it('changes models between turns and waits for model and effort acknowledgement in the same session', async () => {
    const { agent, persistent, failures } = harness({ pi: () => new FakePi({ answers: { set_model: false, set_thinking_level: false } }) });
    await agent.start();
    const child = persistent[0];
    const id = agent.threadId;
    await deliver(agent, 'active input', 7);
    agent.applySettings({ model: 'anthropic/claude-sonnet' });
    assert.equal(child.ofType('set_model').length, 0);
    child.settle();
    await deliver(agent, 'next input');
    const [model] = child.ofType('set_model');
    assert.deepEqual([model.provider, model.modelId], ['anthropic', 'claude-sonnet']);
    assert.equal(agent.turnInProgress, true, 'settings are being applied ahead of the turn');
    child.respond(model);
    await waitFor(() => child.ofType('set_thinking_level').length === 1);
    // Pi can change the thinking level when it selects a model.
    assert.equal(child.ofType('set_thinking_level')[0].level, 'medium');
    assert.equal(child.prompts.length, 1);
    child.respond(child.ofType('set_thinking_level')[0]);
    await waitFor(() => child.prompts.length === 2);
    assert.equal(agent.threadId, id);
    assert.equal(persistent.length, 1);
    assert.equal(agent.resolvedModel, 'anthropic/claude-sonnet');
    assert.deepEqual(failures, []);
    child.settle();
    await agent.stop();
  });

  it('gives the session a new process for a model named without its provider', async () => {
    const { agent, persistent, calls } = harness({ pi: () => new FakePi({ state: { messageCount: 2 } }) });
    await agent.start();
    const id = agent.threadId;
    await deliver(agent, 'active input', 7);
    persistent[0].settle();
    agent.applySettings({ model: 'claude-sonnet' });
    agent.submit([{ text: 'next input' }]);
    await waitFor(() => persistent.length === 2 && persistent[1].prompts.length === 1);
    assert.notEqual(persistent[0].exitCode, null);
    assert.equal(persistent[0].ofType('set_model').length, 0);
    const args = calls.at(-1).args;
    assert.deepEqual([argAfter(args, '--model'), argAfter(args, '--session-id')], ['claude-sonnet', id]);
    assert.equal(agent.threadId, id);
    assert.deepEqual(persistent[1].prompts, ['next input']);
    await agent.stop();
  });

  it('names the model Pi runs when none was asked for', async () => {
    const { agent, calls } = harness({
      model: '',
      pi: () => new FakePi({ state: { model: { provider: 'openai', id: 'gpt-test' } } }),
    });
    await agent.start();
    assert.equal(calls.at(-1).args.includes('--model'), false);
    assert.equal(agent.resolvedModel, 'openai/gpt-test');
    await agent.stop();
  });

  it('applies effort between turns through RPC and waits for acknowledgement before the next prompt', async () => {
    const { agent, persistent, store, failures } = harness({ pi: () => new FakePi({ answers: { set_thinking_level: false } }) });
    await agent.start();
    const child = persistent[0];
    const sessionId = agent.threadId;
    await deliver(agent, 'current request', 7);
    agent.applySettings({ effort: 'high' });
    await deliver(agent, 'live correction', 8);
    assert.equal(child.ofType('set_thinking_level').length, 0);
    child.settle();
    const before = store.global();
    agent.submit([{ text: 'next request' }]);
    agent.submit([{ text: 'next correction' }]);
    const [update] = child.ofType('set_thinking_level');
    assert.equal(update.level, 'high');
    assert.equal(child.prompts.length, 1);
    child.respond(update);
    await waitFor(() => child.prompts.length === 2);
    assert.equal(child.prompts[1], 'next request\nnext correction');
    assert.equal(agent.threadId, sessionId);
    assert.deepEqual(store.global(), before);
    assert.equal(persistent.length, 1);
    assert.equal(child.ofType('abort').length, 0);
    assert.equal(failures.length, 0);
    assert.equal(store.activities.filter((activity) => activity.kind === 'agent.turn_started').at(-1).metadata.effort, 'high');
    child.settle();
    await agent.stop();
  });

  it('reports a rejected effort update and can retry in the same session', async () => {
    const { agent, persistent, failures } = harness({ pi: () => new FakePi({ answers: { set_thinking_level: false } }) });
    await agent.start();
    const child = persistent[0];
    const sessionId = agent.threadId;
    agent.applySettings({ effort: 'high' });
    agent.submit([{ text: 'waiting input', seq: 7, receiptId: 'receipt-effort' }]);
    child.refuse(child.ofType('set_thinking_level')[0], 'effort rejected');
    await waitFor(() => failures.length === 1);
    assert.deepEqual(failures[0].receiptIds, ['receipt-effort']);
    assert.match(failures[0].error, /effort rejected/);
    assert.equal(child.prompts.length, 0);
    assert.equal(agent.effort, 'high');
    agent.submit([{ text: 'retry input', seq: 7 }]);
    child.respond(child.ofType('set_thinking_level')[1]);
    await waitFor(() => child.prompts.length === 1);
    assert.equal(agent.threadId, sessionId);
    assert.equal(persistent.length, 1);
    child.settle();
    await agent.stop();
  });

  it('coalesces effort changes during an RPC before releasing queued input', async () => {
    const { agent, persistent } = harness({ pi: () => new FakePi({ answers: { set_thinking_level: false } }) });
    await agent.start();
    const child = persistent[0];
    agent.applySettings({ effort: 'high' });
    agent.submit([{ text: 'waiting input', seq: 7 }]);
    agent.applySettings({ effort: 'xhigh' });
    child.respond(child.ofType('set_thinking_level')[0]);
    await waitFor(() => child.ofType('set_thinking_level').length === 2);
    assert.equal(child.ofType('set_thinking_level')[1].level, 'xhigh');
    assert.equal(child.prompts.length, 0);
    child.respond(child.ofType('set_thinking_level')[1]);
    await waitFor(() => child.prompts.length === 1);
    child.settle();
    await agent.stop();
  });

  it('cancels a pending effort RPC on stop without delivering or losing its queued receipt', async () => {
    const { agent, persistent, failures } = harness({ pi: () => new FakePi({ answers: { set_thinking_level: false } }) });
    await agent.start();
    const child = persistent[0];
    agent.applySettings({ effort: 'high' });
    agent.submit([{ text: 'waiting input', seq: 7, receiptId: 'receipt-stop' }]);
    await agent.stop();
    assert.equal(agent.state.connected, false);
    assert.equal(agent.turnInProgress, false);
    assert.equal(child.prompts.length, 0);
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].receiptIds, ['receipt-stop']);
  });

  it('maps get_available_models onto provider/id catalog entries', async () => {
    const { agent, persistent } = harness({ pi: () => new FakePi({ answers: { get_available_models: () => ({ data: { models: [
      { provider: 'openai', id: 'gpt-4o', reasoning: true },
      { provider: 'google', id: 'gemini-flash', reasoning: false },
    ] } }) } }) });
    await agent.start();
    assert.deepEqual(await agent.listModels(), [
      { id: 'openai/gpt-4o', effortsKnown: true, efforts: [...PI_EFFORTS] },
      { id: 'google/gemini-flash', effortsKnown: true, efforts: ['off'] },
    ]);
    assert.equal(persistent[0].ofType('get_available_models').length, 1);
    await agent.stop();
  });
});

describe('Pi runtime: cancel, interrupt, exit and stop', () => {
  it('cancels a looping run in place: what Pi still held queued is taken back, the run is aborted, and the same process goes on', async () => {
    const { agent, persistent, failures, successes } = harness({
      pi: () => new FakePi({ answers: { clear_queue: () => ({ data: { steering: ['live correction'], followUp: [] } }) } }),
    });
    await agent.start();
    const child = persistent[0];
    assert.equal(agent.cancelTurn(), false, 'nothing to cancel while idle');
    await deliver(agent, 'stuck request', 7);
    await deliver(agent, 'live correction', 8);

    assert.equal(agent.cancelTurn(), true);
    assert.deepEqual(child.commands.slice(-2).map((command) => command.type), ['clear_queue', 'abort']);
    assert.equal(agent.turnInProgress, true, 'live until the aborted run settles');
    assert.equal(child.exitCode, null);
    await flush();
    child.feed({ type: 'message_end', message: { stopReason: 'aborted' } });
    child.settle();
    // AgentRuntime turns this report of the stopped turn into a normal end.
    assert.deepEqual(failures.map((info) => [info.inboundSeqs, info.error]), [[[7], 'pi turn ended: cancelled']]);
    // The correction Pi never read opens the next turn, in the same process.
    await flush();
    assert.deepEqual(child.prompts.slice(1), ['live correction']);
    child.settle();
    assert.deepEqual(successes, [{ inboundSeqs: [8] }]);
    assert.equal(persistent.length, 1, 'same process');
    await agent.stop();
  });

  // Reports the inputs an interrupt let go of, steered ones included, with their seq (contract.mjs:
  // interruptTurn ends them in onTurnAbandoned, each once). No integration test covers it; keep it
  // unless replaced by an equivalent.
  it('[contract] an interrupt abandons the turn without failing it, aborts the run, and the session takes input again once it has settled', async () => {
    const { agent, persistent, failures, abandoned, successes } = harness();
    await agent.start();
    const child = persistent[0];
    await deliver(agent, 'stuck request', 7, 'receipt-7');
    assert.equal(agent.turnInProgress, true);

    await agent.interruptTurn();
    assert.equal(agent.turnInProgress, false);
    assert.equal(failures.length, 0);
    assert.deepEqual(abandoned, [{ inboundSeqs: [7], receiptIds: ['receipt-7'] }]);
    assert.equal(child.ofType('abort').length, 1);
    agent.submit([{ text: 'next request', seq: 8 }]);
    assert.equal(child.prompts.length, 1);
    child.settle();
    await waitFor(() => child.prompts.length === 2);
    child.settle();
    assert.deepEqual(successes, [{ inboundSeqs: [8] }]);
    assert.equal(persistent.length, 1);
    await agent.stop();
  });

  it('keeps queued work across disconnect and writes it after respawn, into the same session', async () => {
    const { agent, persistent, failures, calls } = harness({ pi: () => new FakePi({ state: { messageCount: 2 } }) });
    await agent.start();
    const sessionId = agent.threadId;
    persistent[0].finish(1);
    agent.submit([{ text: 'queued after disconnect', seq: 8 }]);
    await waitFor(() => persistent.length === 2 && persistent[1].prompts.length === 1);
    assert.match(persistent[1].prompts[0], /queued after disconnect$/);
    assert.equal(argAfter(calls.at(-1).args, '--session-id'), sessionId);
    assert.equal(failures.length, 0);
    await agent.stop();
  });

  it('fails the inputs of a turn Pi died in the middle of, and reads the journal into a session of a new id', async () => {
    const { agent, persistent, failures, calls } = harness();
    await agent.start();
    const sessionId = agent.threadId;
    await deliver(agent, 'possibly accepted', 7);
    persistent[0].finish(1);
    assert.deepEqual(failures.map((info) => info.inboundSeqs), [[7]]);
    await waitFor(() => persistent.length === 2 && agent.state.connected);
    assert.notEqual(argAfter(calls.at(-1).args, '--session-id'), sessionId);
    await deliver(agent, 'live correction', 8);
    assert.match(persistent[1].prompts[0], /earlier question/);
    await agent.stop();
  });

  it('demotes the stored session when stopped mid-turn, keeps it after a clean stop', async () => {
    const clean = harness();
    await clean.agent.start();
    await deliver(clean.agent, 'quick request', 7);
    clean.persistent[0].settle();
    await clean.agent.stop();
    assert.equal(clean.store.global().sessionReady, true);

    const killed = harness();
    await killed.agent.start();
    await deliver(killed.agent, 'long request', 7);
    await killed.agent.stop();
    assert.equal(killed.store.global().sessionReady, false);
    assert.deepEqual(killed.failures.map((info) => info.error), ['pi stopped during an active turn']);
  });
});

it('strips Lark secrets but preserves the configured Pi model credential', () => {
  const environment = sanitizePiEnv({
    PATH: '/bin',
    OPENAI_API_KEY: 'keep-for-pi',
    LARK_APP_SECRET: 'remove',
    FEISHU_TOKEN: 'remove',
    LARKSUITE_CLI_PROFILE: 'wrong-profile',
    ARK_API_KEY: 'keep-for-pi',
    SESSION_ID: 'remove',
  }, 'fixed-profile');
  assert.equal(environment.OPENAI_API_KEY, 'keep-for-pi');
  assert.equal(environment.LARK_APP_SECRET, undefined);
  assert.equal(environment.FEISHU_TOKEN, undefined);
  assert.equal(environment.ARK_API_KEY, 'keep-for-pi');
  assert.equal(environment.SESSION_ID, undefined);
  assert.equal(environment.LARKSUITE_CLI_PROFILE, 'fixed-profile');
});

it('Pi uses the platform shell: PowerShell on Windows, bash elsewhere', () => {
  assert.deepEqual(piToolArgs('powershell'), ['--tools', '+powershell,-bash']);
  assert.deepEqual(piToolArgs('bash'), []);
});
