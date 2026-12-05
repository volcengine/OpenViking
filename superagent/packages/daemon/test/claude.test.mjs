// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { ovFixture } from './ov-fixture.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { sanitizeClaudeEnv } from '../src/claude-runtime.mjs';
import { classifyModelError } from '../src/runtime-catalog.mjs';
import { createClaudeDriver } from '../src/runtime/drivers/claude.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';

// The Claude runtime as the factory builds it: the engine over the Claude
// driver, against a scripted `claude` child. What the driver does with each
// stream-json line is claude-driver.test.mjs's business, and each engine
// mechanism runtime-engine.test.mjs's; here they run together.

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

const baseConfig = {
  claudeBin: 'claude',
  claudeModel: 'sonnet',
  claudeEffort: 'medium',
  workspace: '/tmp/superagent-workspace',
  projectDir: '/release',
  databasePath: '/tmp/superagent-test.sqlite3',
  profile: 'test-profile',
  larkCliBin: '/fake/lark-cli',
  slackCliBin: '/fake-slack/slack',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
  actionSocketPath: '/data/actions.sock',
  sendTimeoutMs: 5_000,
  maxReplyChars: 1_000,
  dryRun: true,
};

const CATALOGUE = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] },
];

// A `claude` that never runs. It answers the `initialize` control request by
// itself, as the CLI does once it has its session; everything else a test
// feeds it.
class FakeChild extends EventEmitter {
  constructor({ initialize = true } = {}) {
    super();
    this.pid = 987_654_321;
    this.exitCode = null;
    this.writes = [];
    this.stdin = new EventEmitter();
    this.stdin.writable = true;
    this.stdin.write = (value) => {
      const frame = JSON.parse(value);
      this.writes.push(frame);
      if (initialize && frame.type === 'control_request' && frame.request.subtype === 'initialize') {
        queueMicrotask(() => this.answer(frame, { models: CATALOGUE }));
      }
      return true;
    };
    this.stdout = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter();
    this.stderr.setEncoding = () => {};
  }

  feed(value) { this.stdout.emit('data', `${JSON.stringify(value)}\n`); }
  answer(request, response) {
    this.feed({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } });
  }
  init(sessionId, fields = {}) { this.feed({ type: 'system', subtype: 'init', session_id: sessionId, ...fields }); }
  result(fields = {}) { this.feed({ type: 'result', subtype: 'success', ...fields }); }
  // The `user` messages written so far, as their text.
  get prompts() { return this.writes.filter((frame) => frame.type === 'user').map((frame) => frame.message.content[0].text); }
  controls(subtype) { return this.writes.filter((frame) => frame.type === 'control_request' && frame.request.subtype === subtype); }
  finish(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

const helpFlags = [
  '--input-format', '--output-format', '--resume', '--session-id', '--mcp-config',
  '--dangerously-skip-permissions', '--disallowed-tools', '--effort',
  '--append-system-prompt', '--no-chrome', '--model', '--print', '--permission-prompts', '--settings',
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
    getOVContext: () => ovFixture(rows),
    getGlobalSession: () => global,
    publishOwnedSession({ runtime, sessionId, policyHash, epoch, acceptedThroughSeq, sessionReady }) {
      const same = global.sessionId === sessionId;
      global = {
        sessionId,
        policyHash,
        runtime,
        epoch,
        syncedThroughSeq: same ? Math.max(global.syncedThroughSeq, acceptedThroughSeq) : acceptedThroughSeq,
        sessionReady: same ? global.sessionReady || sessionReady : sessionReady,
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

// `persistent` are the long-lived children, in launch order; `calls` every
// spawn, the preflight's runs included. `child(args)` may replace how one
// behaves.
function harness({
  config = baseConfig, loggedIn = true, store = makeStore(), agentOptions = {}, help = helpFlags, child: makeChild = () => new FakeChild(),
} = {}) {
  const calls = [];
  const persistent = [];
  const spawn = (_bin, args, options) => {
    const probe = args.includes('--version') || args.includes('--help') || args[0] === 'auth';
    const child = probe ? new FakeChild() : makeChild(args, persistent.length);
    calls.push({ args, child, options });
    if (!probe) {
      persistent.push(child);
      return child;
    }
    queueMicrotask(() => {
      if (args.includes('--version')) child.stdout.emit('data', '2.1.300 (Claude Code)\n');
      else if (args.includes('--help')) child.stdout.emit('data', help);
      else child.stdout.emit('data', JSON.stringify({ loggedIn }));
      child.finish();
    });
    return child;
  };
  const failures = [];
  const successes = [];
  const abandoned = [];
  const agent = new SessionRuntime(config, store, quietLogger, {
    authorityToken: 'token-claude',
    cognitionEpoch: 1,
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
  }, createClaudeDriver);
  const launches = () => calls.filter((call) => call.args.includes('--print')).map((call) => call.args);
  return { agent, calls, persistent, store, failures, successes, abandoned, launches };
}

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
const submit = (agent, text, seq = null, receiptId = undefined) => agent.submit([{ text, seq, receiptId }]);

describe('Claude runtime: start', () => {
  it('preflights, starts persistent stream-json, and prefixes the first real turn', async () => {
    const { agent, calls, persistent, store } = harness();
    await agent.start();

    assert.equal(calls.length, 4);
    const args = calls.at(-1).args;
    assert.equal(argAfter(args, '--permission-prompts'), 'none');
    for (const value of ['--print', '--input-format', 'stream-json', '--output-format', '--mcp-config']) {
      assert.ok(args.includes(value));
    }
    const mcpConfig = JSON.parse(fs.readFileSync(argAfter(args, '--mcp-config'), 'utf8'));
    assert.deepEqual(mcpConfig.mcpServers.personal_agent.args, [
      '/release/packages/daemon/src/actions/mcp.mjs', '--socket', '/data/actions.sock', '--authority', 'token-claude',
    ]);
    assert.equal(calls.at(-1).options.env.PERSONAL_AGENT_SOCKET, '/data/actions.sock');
    assert.equal(calls.at(-1).options.cwd, '/tmp/superagent-workspace');
    assert.equal(argAfter(args, '--model'), 'sonnet');
    assert.equal(argAfter(args, '--effort'), 'medium');
    assert.ok(args.includes('--session-id'));
    assert.ok(!args.includes('--resume'));
    assert.equal(agent.threadId, argAfter(args, '--session-id'));
    assert.deepEqual(agent.state, { connected: true, activeTurn: 0, queued: 0 });
    // The catalogue came with the session, without a prompt.
    assert.equal(agent.resolvedModel, 'claude-sonnet-5-5');
    assert.deepEqual((await agent.listModels()).map((entry) => entry.id), ['default', 'sonnet', 'opus']);
    assert.deepEqual(persistent[0].prompts, []);
    // The preassigned UUID is not a transcript yet.
    assert.deepEqual([store.global().sessionId, store.global().sessionReady], [agent.threadId, false]);
    assert.equal(agent.sessionDescriptor.sessionReady, false);

    submit(agent, '[chat=oc_now12345678 msg=om_now12345678] current request', 7);
    const body = persistent[0].prompts[0];
    assert.match(body, /daemon OpenViking context/);
    assert.match(body, /earlier question/);
    assert.match(body, /earlier answer/);
    assert.match(body, /history above, new messages below/);
    assert.match(body, /current request$/);
    assert.doesNotMatch(body, /catch-up complete/);
    assert.equal(agent.turnInProgress, true);

    persistent[0].init(agent.threadId, { model: 'claude-sonnet-5-5-20260101' });
    assert.equal(store.global().sessionReady, true);
    assert.equal(store.global().syncedThroughSeq, 0);
    assert.equal(agent.resolvedModel, 'claude-sonnet-5-5-20260101');
    persistent[0].feed({ type: 'assistant', message: { content: [{ type: 'text', text: 'telemetry, not a Lark delivery' }] } });
    persistent[0].result({ result: 'telemetry only' });
    assert.equal(agent.turnInProgress, false);
    assert.equal(store.global().syncedThroughSeq, 3);
    assert.ok(store.activities.some((activity) => activity.metadata?.delivery === 'telemetry_only'));
    const started = store.activities.find((activity) => activity.kind === 'agent.turn_started');
    // The id that was asked for, not the version the catalogue has behind it.
    assert.deepEqual([started.metadata.model, started.metadata.effort], ['sonnet', 'medium']);
    const mcpDir = argAfter(args, '--mcp-config');
    await agent.stop();
    assert.equal(fs.existsSync(mcpDir), false, 'its files go with the process');
  });

  it('refuses a CLI without unattended permission handling before starting a session', async () => {
    const { agent, persistent } = harness({ help: helpFlags.replace('--permission-prompts', '') });
    await assert.rejects(agent.start(), /missing required flag --permission-prompts/);
    assert.equal(persistent.length, 0);
  });

  it('fails closed when Claude auth is unavailable', async () => {
    const { agent, calls } = harness({ loggedIn: false });
    await assert.rejects(() => agent.start(), /not logged in/);
    assert.equal(calls.length, 3);
  });

  it('fails a start whose process exits, with the CLI\'s reason, so that only a model it does not know reads as one', async () => {
    for (const [detail, modelError] of [['Invalid model: claude-retired\n', true],
      ['Authentication failed: invalid API key\n', false], ['Unsupported model reasoning effort: minimal\n', false],
      ['Model claude-sonnet is unavailable due to a network error\n', false]]) {
      const { agent } = harness({
        child: () => {
          const child = new FakeChild({ initialize: false });
          queueMicrotask(() => {
            child.stderr.emit('data', detail);
            child.finish(1);
          });
          return child;
        },
      });
      await assert.rejects(agent.start(), (error) => {
        assert.match(error.message, /claude exited during startup \(code 1, signal null\)/);
        assert.equal(classifyModelError(error).kind === 'unknown-model', modelError, detail);
        return true;
      });
      await agent.stop();
    }
  });

  it('does not resume a preassigned session that never created a Claude transcript', async () => {
    const probe = harness();
    const store = makeStore({
      globalOverride: {
        sessionId: '00000000-0000-4000-8000-000000000001',
        policyHash: probe.agent.sessionDescriptor.policyHash,
        runtime: 'claude',
        epoch: 1,
        syncedThroughSeq: 0,
        sessionReady: false,
      },
    });
    const { agent, launches } = harness({ store });
    await agent.start();
    const [args] = launches();
    assert.ok(args.includes('--session-id'));
    assert.ok(!args.includes('--resume'));
    assert.notEqual(agent.threadId, '00000000-0000-4000-8000-000000000001');
    await agent.stop();
  });

  it('resumes the stored session, and starts a fresh one behind the catch-up when Claude has no conversation for it', async () => {
    const stored = (policyHash) => makeStore({
      globalOverride: { sessionId: 'ses-stored', policyHash, runtime: 'claude', epoch: 1, syncedThroughSeq: 3, sessionReady: true },
    });
    const policyHash = harness().agent.sessionDescriptor.policyHash;
    const kept = harness({ store: stored(policyHash) });
    await kept.agent.start();
    assert.equal(argAfter(kept.launches()[0], '--resume'), 'ses-stored');
    assert.equal(kept.agent.threadId, 'ses-stored');
    submit(kept.agent, 'live correction', 8);
    assert.deepEqual(kept.persistent[0].prompts, ['live correction']);
    assert.equal(kept.persistent[0].writes.at(-1).session_id, 'ses-stored');
    await kept.agent.stop();

    const gone = harness({
      store: stored(policyHash),
      child: (args) => {
        const child = new FakeChild({ initialize: !args.includes('--resume') });
        if (args.includes('--resume')) {
          queueMicrotask(() => child.feed({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0 }));
        }
        return child;
      },
    });
    await gone.agent.start();
    const [first, second] = gone.launches();
    assert.equal(argAfter(first, '--resume'), 'ses-stored');
    assert.ok(second.includes('--session-id') && !second.includes('--resume'));
    assert.notEqual(gone.persistent[0].exitCode, null);
    assert.equal(gone.store.global().sessionId, gone.agent.threadId);
    assert.notEqual(gone.agent.threadId, 'ses-stored');
    submit(gone.agent, 'live correction', 8);
    assert.match(gone.persistent[1].prompts[0], /earlier question[^]*live correction$/);
    await gone.agent.stop();
  });
});

describe('Claude runtime: turns', () => {
  it('writes a live correction into the active Claude turn and commits one cursor', async () => {
    const { agent, persistent, store, successes } = harness();
    await agent.start();
    const child = persistent[0];
    submit(agent, 'first request', 7);
    child.init(agent.threadId);
    submit(agent, 'live correction', 8);

    assert.deepEqual(child.prompts.map((text) => text.split('\n').at(-1)), ['first request', 'live correction']);
    assert.equal(agent.turnInProgress, true);
    child.result({ result: 'corrected' });
    assert.equal(agent.turnInProgress, false);
    assert.equal(store.global().syncedThroughSeq, 4);
    assert.deepEqual(successes, [{ inboundSeqs: [7, 8] }]);
    await agent.stop();
  });

  it('keeps the turn until Claude has run a correction it read only after the first result', async () => {
    const { agent, persistent, successes, store } = harness();
    await agent.start();
    const child = persistent[0];
    const lifecycle = (index, state) => child.feed({
      type: 'command_lifecycle', command_uuid: child.writes.filter((frame) => frame.type === 'user')[index].uuid, state,
    });
    submit(agent, 'first request', 7);
    lifecycle(0, 'queued');
    lifecycle(0, 'started');
    child.init(agent.threadId);
    submit(agent, 'late correction', 8);
    lifecycle(1, 'queued');
    child.result({ result: 'first answer' });
    lifecycle(0, 'completed');
    assert.equal(agent.turnInProgress, true, 'Claude runs the queued message next');
    assert.deepEqual(successes, []);
    // Input arriving now joins the same turn instead of racing that run.
    submit(agent, 'one more', null, 'receipt-1');
    lifecycle(1, 'started');
    child.init(agent.threadId);
    lifecycle(2, 'started');
    child.result({ result: 'late answer' });
    assert.equal(agent.turnInProgress, false);
    assert.deepEqual(successes, [{ inboundSeqs: [7, 8], receiptIds: ['receipt-1'] }]);
    assert.equal(store.activities.filter((activity) => activity.kind === 'agent.turn_completed').length, 1);
    assert.equal(store.activities.filter((activity) => activity.kind === 'agent.steered').length, 2);
    await agent.stop();
  });

  it('returns active receipt-only items and preserves the success shape otherwise', async () => {
    const { agent, persistent, successes } = harness();
    await agent.start();
    const child = persistent[0];

    submit(agent, 'first audio segment', null, 'receipt-1');
    agent.submit([{ text: 'second audio segment', receiptId: 'receipt-2' }]);
    child.init(agent.threadId);
    child.result({ result: 'handled' });

    submit(agent, 'normal inbound', 7);
    child.result({ result: 'handled' });
    assert.deepEqual(successes, [
      { inboundSeqs: [], receiptIds: ['receipt-1', 'receipt-2'] },
      { inboundSeqs: [7] },
    ]);
    await agent.stop();
  });

  it('surfaces a receipt when prompt preparation fails before Claude owns the turn', async () => {
    const store = makeStore();
    store.cognitionJournalBeforeInbound = () => 1;
    store.getOVContext = () => undefined;
    const { agent, persistent, failures } = harness({ store });
    await agent.start();

    submit(agent, 'will not be written', null, 'receipt-terminal');
    assert.deepEqual(persistent[0].prompts, []);
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].inboundSeqs, []);
    assert.deepEqual(failures[0].receiptIds, ['receipt-terminal']);
    assert.match(failures[0].error, /OpenViking context is not prepared/);
    await agent.stop();
  });

  it('reports an is_error result as a turn failure and does not replay accepted cognition after it', async () => {
    const { agent, persistent, failures } = harness();
    await agent.start();
    const child = persistent[0];
    submit(agent, 'first', 7);
    assert.match(child.prompts[0], /earlier question/);
    child.init(agent.threadId);
    child.result({ is_error: true, result: "You've hit your session limit · resets 5:30pm (UTC)" });
    assert.equal(agent.turnInProgress, false);
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].inboundSeqs, [7]);
    assert.match(failures[0].error, /session limit/);

    submit(agent, 'second', 8);
    assert.equal(child.prompts[1], 'second');
    child.result({ is_error: false, result: 'done' });
    assert.equal(failures.length, 1);
    await agent.stop();
  });

  it('hands on the status and the error type the CLI names for a failed API request', async () => {
    const { agent, persistent, failures } = harness();
    await agent.start();
    const child = persistent[0];
    submit(agent, 'please answer', 7);
    child.init(agent.threadId);
    child.result({
      is_error: true, terminal_reason: 'api_error', api_error_status: 429, api_error_type: 'rate_limit_error',
      result: 'API Error: Request rejected (429) · request failed',
    });
    assert.deepEqual(failures, [{
      inboundSeqs: [7], error: 'API Error: Request rejected (429) · request failed',
      failure: { status: 429, code: 'RATE_LIMIT_ERROR' },
    }]);
    await agent.stop();
  });

  it('skips an oversized tool result echo, closes its tool row, and still completes the turn', async () => {
    const { agent, persistent, failures, store } = harness();
    await agent.start();
    const child = persistent[0];
    submit(agent, 'what is in this picture?', 7);
    child.init(agent.threadId);
    child.feed({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'toolu_media', name: 'mcp__personal_agent__get_message_media', input: {} },
    ] } });
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_media',
      type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5_000_001) } }] }] } })}\n`;
    for (let index = 0; index < line.length; index += 65_536) child.stdout.emit('data', line.slice(index, index + 65_536));
    child.result({ result: 'a cat' });

    assert.equal(agent.turnInProgress, false);
    assert.equal(child.exitCode, null);
    assert.deepEqual(failures, []);
    const completed = store.activities.find((activity) => activity.kind === 'agent.tool_completed');
    assert.equal(completed.metadata.toolId, 'toolu_media');
    assert.equal(completed.metadata.toolName, 'mcp__personal_agent__get_message_media');
    await agent.stop();
  });
});

describe('Claude runtime: model and effort', () => {
  it('defers a model change until the next input and resumes the same initialized session', async () => {
    const { agent, launches, persistent, store } = harness();
    await agent.start();
    const child = persistent[0];
    const id = agent.threadId;
    submit(agent, 'active input', 7);
    child.init(id, { model: 'claude-sonnet-5-5' });
    agent.applySettings({ model: 'opus' });
    submit(agent, 'correction', 8);
    assert.equal(child.exitCode, null);
    assert.equal(persistent.length, 1);
    child.result();
    const before = store.global();
    submit(agent, 'next input');
    assert.equal(agent.turnInProgress, true, 'settings are being applied ahead of the turn');
    await waitFor(() => persistent.length === 2 && persistent[1].prompts.length === 1);
    assert.notEqual(child.exitCode, null);
    const args = launches().at(-1);
    assert.equal(argAfter(args, '--model'), 'opus');
    assert.equal(argAfter(args, '--resume'), id);
    assert.equal(agent.threadId, id);
    assert.deepEqual(store.global(), before);
    assert.deepEqual(persistent[1].prompts, ['next input']);
    persistent[1].result();
    await agent.stop();
  });

  it('applies effort after the active turn by resuming the same session, with the input that waited in its order', async () => {
    const { agent, launches, persistent, store, failures } = harness();
    await agent.start();
    const oldChild = persistent[0];
    const sessionId = agent.threadId;
    submit(agent, 'current request', 7);
    oldChild.init(sessionId);
    agent.applySettings({ effort: 'high' });
    submit(agent, 'live correction', 8);
    assert.equal(persistent.length, 1);
    assert.equal(oldChild.exitCode, null);
    oldChild.result();
    const before = store.global();

    submit(agent, 'next request');
    submit(agent, 'next correction');
    await waitFor(() => persistent.length === 2 && persistent[1].prompts.length === 1);
    const args = launches().at(-1);
    assert.equal(argAfter(args, '--resume'), sessionId);
    assert.equal(argAfter(args, '--effort'), 'high');
    assert.equal(agent.threadId, sessionId);
    assert.deepEqual(store.global(), before);
    assert.deepEqual(persistent[1].prompts, ['next request\nnext correction']);
    assert.equal(failures.length, 0);
    persistent[1].result();
    assert.equal(store.activities.filter((activity) => activity.kind === 'agent.turn_started').at(-1).metadata.effort, 'high');
    await agent.stop();
  });

  it('omits the effort override when none is requested', async () => {
    const { agent, launches } = harness({ agentOptions: { effort: '' } });
    await agent.start();
    assert.equal(launches()[0].includes('--effort'), false);
    await agent.stop();
  });

  it('changes effort before the first prompt without resuming a nonexistent transcript', async () => {
    const { agent, launches, persistent } = harness();
    await agent.start();
    agent.applySettings({ effort: 'high' });
    agent.applySettings({ effort: 'xhigh' });
    submit(agent, 'first input', 7);
    await waitFor(() => persistent.length === 2 && persistent[1].prompts.length === 1);
    const args = launches().at(-1);
    assert.equal(args.includes('--resume'), false);
    assert.equal(argAfter(args, '--session-id'), agent.threadId);
    assert.equal(argAfter(args, '--effort'), 'xhigh');
    assert.match(persistent[1].prompts[0], /earlier question/);
    persistent[1].result();
    await agent.stop();
  });

  it('reports queued input when effort reconfiguration fails without retiring the session', async () => {
    const { agent, failures, store } = harness({
      agentOptions: { sessionPersistence: false },
      child: (_args, index) => {
        if (index > 0) throw new Error('effort process startup failed');
        return new FakeChild();
      },
    });
    await agent.start();
    const sessionId = agent.threadId;
    agent.applySettings({ effort: 'high' });
    submit(agent, 'waiting input', 7, 'receipt-effort');
    await waitFor(() => failures.length === 1);
    assert.equal(agent.threadId, sessionId);
    assert.equal(agent.effort, 'high');
    assert.deepEqual(failures[0].receiptIds, ['receipt-effort']);
    assert.match(failures[0].error, /effort process startup failed/);
    assert.equal(agent.turnInProgress, false);
    assert.equal(store.activities.some((event) => event.kind === 'agent.session_rotated'), false);
    await agent.stop();
  });

  it('stops an effort respawn before queued input can start', async () => {
    const { agent, persistent } = harness();
    await agent.start();
    agent.applySettings({ effort: 'high' });
    submit(agent, 'waiting input', 7, 'receipt-stop');
    await waitFor(() => persistent.length === 2);
    await agent.stop();
    assert.equal(agent.state.connected, false);
    assert.equal(persistent.length, 2);
    assert.ok(persistent.every((child) => child.exitCode !== null && child.prompts.length === 0));
  });
});

describe('Claude runtime: cancel, interrupt, exit and stop', () => {
  it('cancels a looping turn in place with an interrupt control request and keeps the process for the next prompt', async () => {
    const { agent, persistent, failures } = harness();
    await agent.start();
    const child = persistent[0];
    assert.equal(agent.cancelTurn(), false, 'nothing to cancel while idle');
    submit(agent, 'stuck request', 7);
    child.init(agent.threadId);

    assert.equal(agent.cancelTurn(), true);
    const [request] = child.controls('interrupt');
    child.answer(request, {});
    assert.equal(agent.turnInProgress, true, 'live until Claude reports the result');
    child.result({ subtype: 'error_during_execution', is_error: true });
    assert.equal(agent.turnInProgress, false);
    // AgentRuntime turns this report of the stopped turn into a normal end.
    assert.deepEqual(failures.map((info) => [info.inboundSeqs, info.error]), [[[7], 'claude turn ended: cancelled']]);

    submit(agent, 'next request', 8);
    assert.equal(child.prompts.at(-1), 'next request');
    assert.equal(persistent.length, 1, 'same process');
    assert.equal(child.exitCode, null);
    await agent.stop();
  });

  // Reports the inputs an interrupt let go of, steered ones included, with their seq (contract.mjs:
  // interruptTurn ends them in onTurnAbandoned, each once). No integration test covers it; keep it
  // unless replaced by an equivalent.
  it('[contract] an interrupt lets go of the turn with what was steered into it and of what no turn had started, each once, and the session takes input again', async () => {
    const { agent, persistent, failures, successes, abandoned } = harness();
    await agent.start();
    const child = persistent[0];
    submit(agent, 'stuck request', 7);
    child.init(agent.threadId);
    submit(agent, 'live correction', 8);
    // Held for a later turn, as while a settings change is being applied.
    agent.queue.push({ text: 'not started', seq: 9 }, { text: 'a task report', seq: null, receiptId: 'receipt-9' });
    const sessionId = agent.threadId;

    await agent.interruptTurn();
    assert.equal(agent.turnInProgress, false);
    assert.equal(failures.length, 0); // intentional abandonment is not a failure
    assert.deepEqual(abandoned, [
      { inboundSeqs: [7, 8] },
      { inboundSeqs: [9], unstarted: true, receiptIds: ['receipt-9'],
        items: [{ text: 'not started', seq: 9 }, { text: 'a task report', seq: null, receiptId: 'receipt-9' }] },
    ]);
    assert.deepEqual(agent.state, { connected: true, activeTurn: 0, queued: 0 });
    assert.equal(child.controls('interrupt').length, 1);

    // Handed back (a switch that failed): it waits until Claude has let go of
    // the interrupted run, then goes to the same process and session.
    submit(agent, 'stuck request, again', 7);
    assert.equal(child.prompts.length, 2);
    child.answer(child.controls('interrupt')[0], {});
    child.result({ subtype: 'error_during_execution', is_error: true });
    await waitFor(() => child.prompts.length === 3);
    assert.match(child.prompts[2], /stuck request, again$/);
    assert.equal(child.writes.at(-1).session_id, sessionId);
    child.result({ result: 'handled' });
    assert.deepEqual(successes, [{ inboundSeqs: [7] }]);
    assert.equal(abandoned.length, 2);
    assert.equal(failures.length, 0);
    assert.equal(persistent.length, 1);
    await agent.stop();
  });

  it('kills a Claude that does not let go of an interrupted turn and resumes the session on a new process', async () => {
    const { agent, persistent, launches, abandoned } = harness({ agentOptions: { controlTimeoutMs: 15 } });
    await agent.start();
    submit(agent, 'stuck audio segment', null, 'receipt-abandoned');
    persistent[0].init(agent.threadId);
    const sessionId = agent.threadId;

    await agent.interruptTurn();
    assert.deepEqual(abandoned, [{ inboundSeqs: [], receiptIds: ['receipt-abandoned'] }]);
    await waitFor(() => persistent.length === 2 && agent.state.connected);
    assert.notEqual(persistent[0].exitCode, null);
    assert.equal(argAfter(launches().at(-1), '--resume'), sessionId);
    assert.equal(agent.threadId, sessionId);
    await agent.stop();
  });

  it('uses a fresh preassigned UUID after a pre-init process crash', async () => {
    const { agent, launches, persistent } = harness();
    await agent.start();
    const firstSessionId = argAfter(launches()[0], '--session-id');

    persistent[0].finish(1);
    await waitFor(() => persistent.length === 2 && agent.state.connected);
    const reconnectArgs = launches().at(-1);
    assert.ok(reconnectArgs.includes('--session-id'));
    assert.ok(!reconnectArgs.includes('--resume'));
    assert.notEqual(argAfter(reconnectArgs, '--session-id'), firstSessionId);
    await agent.stop();
  });

  it('uses a fresh session when an active result becomes ambiguous on disconnect', async () => {
    const { agent, launches, persistent, failures, store } = harness();
    await agent.start();
    const first = persistent[0];
    const oldSessionId = agent.threadId;
    submit(agent, 'possibly accepted', 7);
    first.init(oldSessionId);
    first.finish(1);
    assert.deepEqual(failures.map((info) => info.inboundSeqs), [[7]]);
    assert.match(failures[0].error, /claude connection lost \(code 1, signal null\)/);
    // Demoted at once: a daemon that dies before the fresh session is
    // published must not resume the transcript either.
    assert.deepEqual([store.global().sessionId, store.global().sessionReady], [oldSessionId, false]);

    await waitFor(() => persistent.length === 2 && agent.state.connected);
    const reconnectArgs = launches().at(-1);
    assert.ok(reconnectArgs.includes('--session-id'));
    assert.ok(!reconnectArgs.includes('--resume'));
    assert.notEqual(agent.threadId, oldSessionId);
    submit(agent, 'live correction', 8);
    assert.match(persistent[1].prompts[0], /earlier question/);
    await agent.stop();
  });

  it('resumes the session after an exit between turns', async () => {
    const { agent, launches, persistent } = harness();
    await agent.start();
    const sessionId = agent.threadId;
    submit(agent, 'quick request', 7);
    persistent[0].init(sessionId);
    persistent[0].result({ result: 'done' });
    persistent[0].finish(1);
    await waitFor(() => persistent.length === 2 && agent.state.connected);
    assert.equal(argAfter(launches().at(-1), '--resume'), sessionId);
    submit(agent, 'live correction', 8);
    assert.deepEqual(persistent[1].prompts, ['live correction']);
    await agent.stop();
  });

  it('demotes the stored session when stopped mid-turn, keeps it after a clean stop', async () => {
    const clean = harness();
    await clean.agent.start();
    submit(clean.agent, 'quick request', 7);
    clean.persistent[0].init(clean.agent.threadId);
    clean.persistent[0].result({ result: 'done' });
    await clean.agent.stop();
    // Turn completed before shutdown: the transcript is intact and resumable.
    assert.equal(clean.store.global().sessionReady, true);

    const killed = harness();
    await killed.agent.start();
    submit(killed.agent, 'long request', 7);
    killed.persistent[0].init(killed.agent.threadId);
    await killed.agent.stop();
    // Killed with the turn still active: resuming would patch the interrupted
    // tool call and rewrite the whole cached prefix — never resume it.
    assert.equal(killed.store.global().sessionReady, false);
    assert.deepEqual(killed.failures.map((info) => [info.inboundSeqs, info.error]), [[[7], 'claude stopped during an active turn']]);
    assert.notEqual(killed.persistent[0].exitCode, null);
  });
});

it('strips Lark secrets and the nested Claude marker from the child env', () => {
  const environment = sanitizeClaudeEnv({
    PATH: '/bin',
    ANTHROPIC_API_KEY: 'keep-for-claude',
    LARK_APP_SECRET: 'remove',
    FEISHU_TOKEN: 'remove',
    LARKSUITE_CLI_PROFILE: 'wrong-profile',
    CLAUDECODE: 'remove',
    ARK_API_KEY: 'remove',
    ARK_SESSION_ID: 'remove',
    SESSION_ID: 'remove',
  }, 'fixed-profile');
  assert.equal(environment.ANTHROPIC_API_KEY, 'keep-for-claude');
  assert.equal(environment.LARK_APP_SECRET, undefined);
  assert.equal(environment.FEISHU_TOKEN, undefined);
  assert.equal(environment.CLAUDECODE, undefined);
  assert.equal(environment.ARK_API_KEY, undefined);
  assert.equal(environment.ARK_SESSION_ID, undefined);
  assert.equal(environment.SESSION_ID, undefined);
  assert.equal(environment.LARKSUITE_CLI_PROFILE, 'fixed-profile');
});
