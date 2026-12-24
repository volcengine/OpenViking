// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// S1 wire layer against a real dsh 0.3.0-rc.3 child: hello subscription,
// OVSA event/status notifications on a real prompt turn, native notification
// filtering, and the rc.3 tool turn's tool/call + tool/result payloads.
//
// This drives the bridge + sessions plugin directly over stdio with a raw
// framer; the daemon-side continuity reducer is task-43's suite.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import {
  DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, DSH_OVSA_EVENT_TYPES, DSH_OVSA_NOTIFICATIONS, DSH_PROTOCOL,
} from '../src/dsh-contract.mjs';
import { retryDshNotReady } from '../src/dsh-runtime.mjs';
import {
  cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability, startLiveDsh,
} from './real-dsh.mjs';
import { startFakeProvider } from './fake-provider.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const TOOL = 'mcp__personal_agent__task_report';
const OWNER = 'task:wire-live';
const AUTHORITY = 'wire-authority';
const NATIVE_REPLACED = ['session.event', 'session.status', 'subagent.started', 'subagent.finished'];

const availability = await realDshAvailability();
const liveSkip = availability.ok ? false : availability.reason;

// Script the tool call only for the tool prompt, once per turn: DSH includes
// our MCP tool in the request's tool list, and the second request carries its
// tool_result as the last message.
function toolCall(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!JSON.stringify(messages).includes('call the tool')) return null;
  const last = messages.at(-1);
  if (Array.isArray(last?.content) && last.content.some(part => part?.type === 'tool_result')) return null;
  if (!Array.isArray(body?.tools) || !body.tools.some(tool => tool?.name === TOOL)) return null;
  return { id: 'call-wire-1', name: TOOL, input: {} };
}

describe('live rc.3 OVSA wire', { skip: liveSkip, timeout: 300_000 }, () => {
  let root;
  let dsh;
  let provider;
  let api;
  let socketPath;
  let spec;
  const textSession = randomUUID();
  const toolSession = randomUUID();

  before(async () => {
    root = prepareLiveDshRoot({ prefix: 'ovsa-dsh-s1-wire-' });
    socketPath = localSocketPath(root.dataDir);
    api = await startActionApi({
      socketPath,
      logger,
      service: {
        tools: () => [{
          name: 'task_report', description: 'report',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        }],
        async call(tool, input, { authority }) {
          return { text: `tool ${tool} ok (authority=${authority})` };
        },
      },
    });
    provider = await startFakeProvider({ reply: 'wire live reply', toolCall });
    dsh = await startLiveDsh({
      root,
      env: hermeticDshEnv({ root, apiKey: 'wire-live-key', baseURL: provider.baseURL }),
      policy: 'OVSA S1 WIRE LIVE POLICY marker',
      overlay: true,
    });
    spec = {
      role: 'worker', owner: OWNER, policy: 'OVSA S1 WIRE LIVE POLICY marker',
      cwd: root.workspace, skillDirs: [], socketPath, authority: AUTHORITY,
    };
  });

  after(async () => {
    const stderr = dsh?.stderr?.() ?? '';
    await Promise.allSettled([dsh?.stop(), stopActionApi(api), provider?.close()]);
    cleanupLiveDshRoot(root?.root);
    assert.doesNotMatch(stderr, /did not activate|unmatched|not matched/i, `dsh stderr: ${stderr}`);
  });

  test('hello subscribes and a prompt turn streams OVSA events/status instead of native notifications', async () => {
    const hello = await dsh.rpc('superagent/hello', { capabilities: { events: true } });
    assert.equal(hello.bridge, DSH_BRIDGE_ID);
    assert.equal(hello.version, DSH_BRIDGE_VERSION);
    assert.deepEqual(hello.protocol, DSH_PROTOCOL);
    assert.deepEqual(hello.capabilities, { events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false });
    await dsh.rpc('initialize', {
      cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash', approvalRequests: false,
    });
    await retryDshNotReady(
      () => dsh.rpc('ovsa/session/bind', { sessionId: textSession, spec }),
      { ceilingMs: 30_000 },
    );
    await dsh.rpc('session/prompt', {
      sessionId: textSession, contentBlocks: [{ type: 'text', text: 'say hi' }],
    });
    assert.deepEqual(await dsh.rpc('session/wait', { sessionId: textSession }), { idle: true });

    const notifications = dsh.events
      .filter(entry => entry.kind === 'notification')
      .map(entry => entry.message);
    assert.deepEqual(
      notifications.filter(message => NATIVE_REPLACED.includes(message.method)),
      [],
      'subscribed connections must not receive the replaced stock notifications',
    );
    const events = notifications
      .filter(message => message.method === DSH_OVSA_NOTIFICATIONS.event && message.params.sessionId === textSession)
      .map(message => message.params);
    assert.ok(events.length >= 3, JSON.stringify(events));
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
    events.forEach((event, index) => {
      if (index > 0) assert.ok(event.sourceSeq > events[index - 1].sourceSeq, 'sourceSeq follows the DSH log order');
    });
    const types = events.map(event => event.type);
    assert.ok(types.includes('user/message'), JSON.stringify(types));
    assert.ok(types.includes('assistant/message'), JSON.stringify(types));
    assert.equal(types.at(-1), 'turn/end');
    assert.deepEqual(events.at(-1).payload, { reason: { kind: 'completed' } });
    assert.equal(events.at(-1).turnId, 1);

    const users = events.filter(event => event.type === 'user/message');
    assert.ok(users.length >= 1);
    for (const user of users) {
      assert.equal(typeof user.payload.id, 'string');
      assert.equal(user.turnId, null);
      assert.deepEqual(Object.keys(user.payload), ['id']);
    }
    const assistants = events.filter(event => event.type === 'assistant/message');
    assert.equal(assistants.length, 1, JSON.stringify(assistants));
    const assistant = assistants[0];
    assert.equal(assistant.payload.text, 'wire live reply');
    assert.equal(assistant.payload.reasoning, '');
    assert.equal(typeof assistant.payload.usage.inputTokens, 'number');
    assert.equal(typeof assistant.payload.usage.outputTokens, 'number');
    assert.equal('cacheReadTokens' in assistant.payload.usage, false);
    assert.equal(assistant.turnId, 1);

    assert.deepEqual(
      notifications.filter(message => message.method === DSH_OVSA_NOTIFICATIONS.gap),
      [],
      'a normal live turn must not emit a gap',
    );
    const statuses = notifications
      .filter(message => message.method === DSH_OVSA_NOTIFICATIONS.status && message.params.sessionId === textSession)
      .map(message => message.params);
    assert.ok(statuses.length >= 1, 'agent/status must reach the bound root as ovsa/session/status');
    for (const status of statuses) {
      assert.equal('seq' in status, false);
      assert.deepEqual(Object.keys(status).sort(), ['sessionId', 'status']);
      assert.ok(['idle', 'running'].includes(status.status));
    }
    assert.ok(statuses.some(status => status.status === 'running'), JSON.stringify(statuses));
    assert.ok(statuses.some(status => status.status === 'idle'), JSON.stringify(statuses));
  });

  test('the tool turn delivers tool/call and tool/result OVSA payloads with the MCP name intact', async () => {
    // A second hello with the flag is idempotent on the same connection.
    const hello = await dsh.rpc('superagent/hello', { capabilities: { events: true } });
    assert.deepEqual(hello.capabilities, { events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false });
    await retryDshNotReady(
      () => dsh.rpc('ovsa/session/bind', { sessionId: toolSession, spec }),
      { ceilingMs: 30_000 },
    );
    await dsh.rpc('session/prompt', {
      sessionId: toolSession, contentBlocks: [{ type: 'text', text: 'call the tool, then answer done' }],
    });
    assert.deepEqual(await dsh.rpc('session/wait', { sessionId: toolSession }), { idle: true });

    const notifications = dsh.events
      .filter(entry => entry.kind === 'notification')
      .map(entry => entry.message);
    assert.deepEqual(
      notifications.filter(message => NATIVE_REPLACED.includes(message.method)),
      [],
      'tool turn native notifications must also stay filtered',
    );
    const events = notifications
      .filter(message => message.method === DSH_OVSA_NOTIFICATIONS.event && message.params.sessionId === toolSession)
      .map(message => message.params);
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
    const types = events.map(event => event.type);
    const call = events.find(event => event.type === 'tool/call');
    const result = events.find(event => event.type === 'tool/result');
    assert.ok(call, `missing tool/call in ${JSON.stringify(types)}`);
    assert.ok(result, `missing tool/result in ${JSON.stringify(types)}`);
    assert.deepEqual(call.payload, { id: 'call-wire-1', name: TOOL, input: {} });
    assert.equal(call.payload.name.startsWith('mcp__'), true, 'the daemon receives the full MCP name and splits it');
    assert.deepEqual(result.payload, {
      id: 'call-wire-1', failed: false, output: `tool task_report ok (authority=${AUTHORITY})`,
    });
    assert.deepEqual(Object.keys(result.payload).sort(), ['failed', 'id', 'output']);
    assert.equal([...events].reverse().find(event => event.type === 'assistant/message').payload.text, 'wire live reply');
    assert.deepEqual(events.at(-1).payload, { reason: { kind: 'completed' } });
    assert.deepEqual(
      notifications.filter(message => message.method === DSH_OVSA_NOTIFICATIONS.gap),
      [],
      'a normal tool turn must not emit a gap',
    );
    // The tool session's own seq counter starts at 1 independently of the first session.
    assert.equal(events[0].seq, 1);
  });
});
