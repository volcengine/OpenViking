// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// S1 wire layer: the five translate payloads, OVSA seq/gap allocation, the
// bridge event hub (hello subscription, ordered writes, native notification
// filtering, bounded output and disconnect) against the real bridge transport.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from './dsh-node-gate.mjs';
import {
  MAX_FRAME_BYTES, MAX_PENDING_OUTPUT_BYTES, createBridgeEvents, createBridgeHandlers, wireDshBridge,
} from '../src/dsh-bridge/protocol.mjs';
import {
  DSH_ERROR_CODES, DSH_METHODS, DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS,
  DSH_PROTOCOL,
} from '../src/dsh-contract.mjs';
import {
  OvsTranslateError, createOvsEventStream, isOvsEventType, translateDshEvent,
} from '../src/dsh-plugin/events.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const rc1Fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'dsh-0.3.0-rc.1-turn.json'), 'utf8'));
const rc1Events = rc1Fixture.frames
  .filter(entry => entry.method === 'session.event' && entry.frame?.params?.event)
  .map(entry => entry.frame.params.event);
const rc3Fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'dsh-0.3.0-rc.3-tool-turn.json'), 'utf8'));
const rc3Events = rc3Fixture.events;
const createUserMessage = ({ content, source } = {}) => ({ id: 'message-1', role: 'user', content, source });
const frameText = frame => `${JSON.stringify(frame)}\n`;
const request = (method, params, id) => frameText({ jsonrpc: '2.0', id, method, params });

async function until(predicate, label = 'condition', timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function quietConsoleError(t) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });
  return lines;
}

function hubStub({ subscribed = true, onNotify = null } = {}) {
  let on = subscribed;
  const calls = [];
  return {
    calls,
    subscribe() { on = true; return on; },
    setSubscribed(value) { on = value === true; return on; },
    isSubscribed() { return on; },
    notify(method, params) {
      calls.push({ method, params });
      if (onNotify) return onNotify(method, params);
      if (!on) return { ok: false, reason: 'not_subscribed' };
      return { ok: true };
    },
  };
}

function translateEvents(inputEvents, { subscribed = true, isEligible = () => true } = {}) {
  const hub = hubStub({ subscribed });
  const stream = createOvsEventStream({ events: hub, isEligible });
  const session = { id: 's1', header: { origin: 'root' } };
  for (const event of inputEvents) stream.onSessionEvent(session, event);
  return {
    hub,
    events: hub.calls.filter(call => call.method === DSH_OVSA_NOTIFICATIONS.event).map(call => call.params),
    gaps: hub.calls.filter(call => call.method === DSH_OVSA_NOTIFICATIONS.gap).map(call => call.params),
  };
}

// --- translate table ---------------------------------------------------------

test('rc.1 first prompt turn translates to OVSA seq 1..6 with sourceSeq 9,10,11,12,16,18', () => {
  const first = translateEvents(rc1Events.filter(event => event.seq <= 18));
  assert.deepEqual(first.gaps, []);
  assert.deepEqual(first.events.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(first.events.map(event => event.sourceSeq), [9, 10, 11, 12, 16, 18]);
  assert.deepEqual(first.events.map(event => event.type), [
    'user/message', 'user/message', 'user/message', 'user/message', 'assistant/message', 'turn/end',
  ]);
  assert.deepEqual(first.events.map(event => event.turnId), [null, null, null, null, 1, 1]);
  // All user/message events are sent, including the injected context and reminders.
  const rawUsers = rc1Events.filter(event => event.seq <= 18 && event.type === 'user/message');
  assert.equal(rawUsers.length, 4);
  assert.deepEqual(
    first.events.filter(event => event.type === 'user/message').map(event => event.payload),
    rawUsers.map(event => ({ id: event.data.id })),
  );
  assert.equal(new Set(first.events.filter(event => event.type === 'user/message').map(event => event.payload.id)).size, 4);
  assert.deepEqual(first.events[4].payload, {
    text: 'Hello! Nice to meet you.', reasoning: '',
    usage: { inputTokens: 128, outputTokens: 9 },
  });
  assert.deepEqual(first.events[5].payload, { reason: { kind: 'completed' } });
});

test('the whole rc.1 capture keeps seq 1..9 across both turns and drops every other type', () => {
  const all = translateEvents(rc1Events);
  assert.deepEqual(all.gaps, []);
  assert.deepEqual(all.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(all.events.map(event => event.sourceSeq), [9, 10, 11, 12, 16, 18, 23, 24, 26]);
  assert.deepEqual(all.events.map(event => event.type), [
    'user/message', 'user/message', 'user/message', 'user/message', 'assistant/message', 'turn/end',
    'user/message', 'assistant/message', 'turn/end',
  ]);
  assert.deepEqual(all.events[7].payload, {
    text: 'Goodbye! See you next time.', reasoning: '',
    usage: { inputTokens: 128, outputTokens: 9 },
  });
  assert.equal(all.events.some(event => ['model/selection', 'turn/start', 'permission/preset'].includes(event.type)), false);
  assert.equal(rc1Events.length, 27);
  assert.equal(new Set(rc1Events.map(event => event.type)).size, 15);
});

test('the rc.3 tool capture translates 10 events, including tool/call and tool/result payloads', () => {
  const tool = translateEvents(rc3Events);
  assert.deepEqual(tool.gaps, []);
  assert.deepEqual(tool.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(tool.events.map(event => event.sourceSeq), [11, 12, 13, 14, 15, 19, 20, 21, 24, 26]);
  assert.deepEqual(tool.events.map(event => event.type), [
    'user/message', 'user/message', 'user/message', 'user/message', 'user/message',
    'assistant/message', 'tool/call', 'tool/result', 'assistant/message', 'turn/end',
  ]);
  const call = tool.events.find(event => event.type === 'tool/call');
  assert.equal(call.sourceSeq, 20);
  assert.equal(call.turnId, 1);
  assert.deepEqual(call.payload, {
    id: 'call-1', name: 'mcp__personal_agent__task_report', input: {},
  });
  const result = tool.events.find(event => event.type === 'tool/result');
  assert.equal(result.sourceSeq, 21);
  assert.deepEqual(result.payload, {
    id: 'call-1', failed: false, output: 'tool task_report ok (authority=capture-authority-1)',
  });
  // `sourceEventSeqs`/`surfaceOp` are top-level on the DSH event and must not
  // leak into the OVSA payload.
  assert.deepEqual(Object.keys(result.payload).sort(), ['failed', 'id', 'output']);
  assert.equal('sourceEventSeqs' in result.payload, false);
  assert.equal('surfaceOp' in result.payload, false);
  const assistants = tool.events.filter(event => event.type === 'assistant/message');
  assert.deepEqual(assistants.map(event => event.sourceSeq), [19, 24]);
  assert.deepEqual(assistants[0].payload, { text: '', reasoning: '', usage: { inputTokens: 7, outputTokens: 5 } });
  assert.deepEqual(assistants[1].payload, { text: 'done', reasoning: '', usage: { inputTokens: 7, outputTokens: 5 } });
  assert.deepEqual(tool.events.find(event => event.type === 'turn/end').payload, { reason: { kind: 'completed' } });
  // rc.3 drop types (including the new workspace-root/change) never take a seq or a sourceSeq slot.
  assert.equal(tool.events.some(event => event.sourceSeq === 3 || event.sourceSeq === 6), false);
  assert.equal(tool.events.some(event => ['workspace-root/change', 'turn/start', 'model/selection'].includes(event.type)), false);
  assert.equal(rc3Events.length, 27);
  assert.equal(new Set(rc3Events.map(event => event.type)).size, 17);
});

test('the translate table joins blocks and copies only present usage/error fields', () => {
  // Drop types and unknown plugin records return null, not an error.
  for (const event of [
    { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'workspace-root/change', seq: 0, data: { cwd: '/x' } },
    { type: 'plugin:custom', data: {} },
  ]) assert.equal(translateDshEvent(event), null);
  assert.equal(isOvsEventType('user/message'), true);
  assert.equal(isOvsEventType('turn/start'), false);
  assert.equal(isOvsEventType('plugin:custom'), false);

  const assistant = translateDshEvent({
    type: 'assistant/message', seq: 1,
    data: {
      message: {
        content: [
          { type: 'text', text: 'a' }, { type: 'reasoning', text: 'r1' },
          { type: 'tool-call', id: 'x' }, { type: 'text', text: 'b' }, { type: 'reasoning', text: 'r2' },
        ],
      },
      usage: { inputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 9, reasoningTokens: 1, totalTokens: 17 },
    },
  });
  assert.deepEqual(assistant, {
    type: 'assistant/message',
    payload: {
      text: 'a\nb', reasoning: 'r1\nr2',
      usage: { inputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 9, reasoningTokens: 1 },
    },
  });
  const noUsage = translateDshEvent({ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'only' }] } } });
  assert.deepEqual(noUsage.payload, { text: 'only', reasoning: '' });
  assert.equal('usage' in noUsage.payload, false);
  const missingCache = translateDshEvent({
    type: 'assistant/message', seq: 1,
    data: { message: { content: [] }, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
  });
  assert.deepEqual(missingCache.payload.usage, { inputTokens: 1, outputTokens: 2 });
  assert.equal('cacheReadTokens' in missingCache.payload.usage, false);
  assert.equal('cacheWriteTokens' in missingCache.payload.usage, false);

  // tool/call keeps the full MCP name; non-JSON arguments fall back to the raw string.
  assert.deepEqual(translateDshEvent({
    type: 'tool/call', seq: 2,
    data: { turn: 1, step: 1, callId: 'c1', name: 'mcp__personal_agent__task_report', arguments: '{"a":1}' },
  }).payload, { id: 'c1', name: 'mcp__personal_agent__task_report', input: { a: 1 } });
  assert.deepEqual(translateDshEvent({
    type: 'tool/call', seq: 2,
    data: { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: 'not json' },
  }).payload, { id: 'c2', name: 'bash', input: 'not json' });

  // tool/result failed = isError === true || Boolean(data.error); text blocks only.
  const result = (message, extra = {}) => translateDshEvent({
    type: 'tool/result', seq: 3,
    data: { turn: 1, step: 1, message, sourceEventSeqs: [20], surfaceOp: 'append', ...extra },
  }).payload;
  assert.deepEqual(result({
    toolCallId: 'c1', isError: false,
    content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'x' }, { type: 'text', text: 'two' }],
  }), { id: 'c1', failed: false, output: 'one\ntwo' });
  assert.deepEqual(result({ toolCallId: 'c1', isError: true, content: [] }), { id: 'c1', failed: true, output: '' });
  assert.deepEqual(result({ toolCallId: 'c1', isError: false, content: [] }, { error: { message: 'bad' } }), {
    id: 'c1', failed: true, output: '',
  });

  // user/message payload is the id alone; content (including injected context) is not copied.
  assert.deepEqual(translateDshEvent({
    type: 'user/message', seq: 4,
    data: { content: [{ type: 'text', text: 'ctx' }], source: { kind: 'time-context' }, role: 'user', id: 'u-1' },
  }).payload, { id: 'u-1' });

  const end = reason => translateDshEvent({ type: 'turn/end', seq: 5, data: { turn: 1, reason } }).payload;
  assert.deepEqual(end({ kind: 'completed' }), { reason: { kind: 'completed' } });
  assert.deepEqual(end({ kind: 'max-tokens' }), { reason: { kind: 'max-tokens' } });
  assert.deepEqual(end({ kind: 'forked' }), { reason: { kind: 'forked' } });
  assert.deepEqual(end({ kind: 'aborted', reason: { kind: 'user' } }), { reason: { kind: 'cancelled' } });
  assert.deepEqual(end({
    kind: 'error',
    error: { message: 'boom', code: 'PROVIDER_ERROR', status: 500, providerRetryAfterMs: 1, requestId: 'req' },
  }), { reason: { kind: 'error', error: { message: 'boom', code: 'PROVIDER_ERROR', status: 500 } } });
  assert.deepEqual(end({ kind: 'blocked' }), { reason: { kind: 'error', error: { message: 'dsh turn ended: blocked' } } });
  assert.deepEqual(end({ kind: 'interrupted' }), { reason: { kind: 'error', error: { message: 'dsh turn ended: interrupted' } } });
  assert.deepEqual(end({ kind: 'future-kind' }), { reason: { kind: 'error', error: { message: 'dsh turn ended: future-kind' } } });
});

test('a whitelisted event with an invalid payload throws a translate error', () => {
  const invalid = [
    null,
    { type: 'user/message', seq: 0, data: {} },
    { type: 'user/message', seq: 0, data: { id: '' } },
    { type: 'user/message', seq: 0, data: [] },
    { type: 'assistant/message', seq: 0, data: {} },
    { type: 'assistant/message', seq: 0, data: { message: { content: 'x' } } },
    { type: 'assistant/message', seq: 0, data: { message: { content: [] }, usage: { inputTokens: '1' } } },
    { type: 'tool/call', seq: 0, data: { callId: 'c', name: 'n', arguments: {} } },
    { type: 'tool/call', seq: 0, data: { callId: '', name: 'n', arguments: '{}' } },
    { type: 'tool/result', seq: 0, data: { message: { content: [] } } },
    { type: 'tool/result', seq: 0, data: { message: { toolCallId: 'c' } } },
    { type: 'turn/end', seq: 0, data: { reason: {} } },
    { type: 'turn/end', seq: 0, data: { reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 0, data: { reason: { kind: 'error', error: { status: '500' } } } },
  ];
  for (const event of invalid) assert.throws(() => translateDshEvent(event), OvsTranslateError, JSON.stringify(event));
});

// --- seq / gap stream --------------------------------------------------------

test('translate_failed allocates the seq, emits a one-seq gap, and keeps counting', () => {
  const hub = hubStub();
  const stream = createOvsEventStream({ events: hub, isEligible: () => true });
  const session = { id: 's1', header: { origin: 'root' } };
  stream.onSessionEvent(session, { type: 'user/message', seq: 1, data: {} }); // invalid payload
  stream.onSessionEvent(session, { type: 'turn/start', seq: 2, data: { turn: 1 } }); // drop, no seq
  stream.onSessionEvent(session, { type: 'user/message', data: { id: 'missing-seq' } }); // invalid sourceSeq
  stream.onSessionEvent(session, { type: 'user/message', seq: 4, data: { id: 'ok' } });
  assert.deepEqual(hub.calls.map(call => [call.method, call.params]), [
    [DSH_OVSA_NOTIFICATIONS.gap, { sessionId: 's1', fromSeq: 1, toSeq: 1, reason: 'translate_failed' }],
    [DSH_OVSA_NOTIFICATIONS.gap, { sessionId: 's1', fromSeq: 2, toSeq: 2, reason: 'translate_failed' }],
    [DSH_OVSA_NOTIFICATIONS.event, {
      sessionId: 's1', seq: 3, sourceSeq: 4, turnId: null, type: 'user/message', payload: { id: 'ok' },
    }],
  ]);
});

test('serialize_failed and oversized misses become gaps and the counter moves on', () => {
  let mode = DSH_OVSA_GAP_REASONS.serializeFailed;
  const calls = [];
  const events = {
    isSubscribed: () => true,
    notify(method, params) {
      calls.push({ method, params });
      if (method === DSH_OVSA_NOTIFICATIONS.event && mode) return { ok: false, reason: mode };
      if (method === DSH_OVSA_NOTIFICATIONS.event) return { ok: true };
      return { ok: true };
    },
  };
  const stream = createOvsEventStream({ events, isEligible: () => true });
  const session = { id: 's1', header: { origin: 'root' } };
  stream.onSessionEvent(session, { type: 'user/message', seq: 0, data: { id: 'a' } });
  mode = DSH_OVSA_GAP_REASONS.oversized;
  stream.onSessionEvent(session, { type: 'user/message', seq: 1, data: { id: 'b' } });
  mode = null;
  stream.onSessionEvent(session, { type: 'user/message', seq: 2, data: { id: 'c' } });
  assert.deepEqual(calls.map(call => [call.method, call.params.fromSeq ?? call.params.seq, call.params.reason ?? null]), [
    [DSH_OVSA_NOTIFICATIONS.event, 1, null],
    [DSH_OVSA_NOTIFICATIONS.gap, 1, 'serialize_failed'],
    [DSH_OVSA_NOTIFICATIONS.event, 2, null],
    [DSH_OVSA_NOTIFICATIONS.gap, 2, 'oversized'],
    [DSH_OVSA_NOTIFICATIONS.event, 3, null],
  ]);
});

test('only bound root sessions emit; subscription, drops, status and rebinds do not consume seq', () => {
  const hub = hubStub();
  const bound = new Set(['s1']);
  const stream = createOvsEventStream({ events: hub, isEligible: id => bound.has(id) });
  const session = { id: 's1', header: { origin: 'root' } };
  const child = { id: 's1', header: { origin: 'subagent' } };
  const unbound = { id: 'ghost', header: { origin: 'root' } };
  // Unbound and subagent events/statuses are ignored without consuming a seq.
  stream.onSessionEvent(unbound, { type: 'user/message', seq: 0, data: { id: 'u' } });
  stream.onSessionEvent(child, { type: 'user/message', seq: 0, data: { id: 'u' } });
  stream.onAgentStatus({ agent: { session: unbound }, status: 'running' });
  stream.onAgentStatus({ agent: { session: child }, status: 'running' });
  assert.deepEqual(hub.calls, []);

  stream.onAgentStatus({ agent: { session }, status: 'running' });
  stream.onAgentStatus({ agent: { session }, status: 'paused' }); // not an OVSA status value
  stream.onSessionEvent(session, { type: 'turn/start', seq: 0, data: { turn: 1 } });
  stream.onSessionEvent(session, { type: 'workspace-root/change', seq: 1, data: { cwd: '/x' } });
  stream.onSessionEvent(session, { type: 'plugin:custom', seq: 2, data: {} });
  stream.onSessionEvent(session, { type: 'user/message', seq: 3, data: { id: 'u1' } });
  stream.onAgentStatus({ agent: { session }, status: 'idle' });
  assert.deepEqual(hub.calls.map(call => call.method), [
    DSH_OVSA_NOTIFICATIONS.status, DSH_OVSA_NOTIFICATIONS.event, DSH_OVSA_NOTIFICATIONS.status,
  ]);
  assert.deepEqual(hub.calls[0].params, { sessionId: 's1', status: 'running' });
  assert.equal('seq' in hub.calls[0].params, false);
  assert.deepEqual(hub.calls[1].params, {
    sessionId: 's1', seq: 1, sourceSeq: 3, turnId: null, type: 'user/message', payload: { id: 'u1' },
  });
  assert.deepEqual(hub.calls[2].params, { sessionId: 's1', status: 'idle' });

  // Unsubscribed: neither event nor status is written and no seq is consumed.
  hub.setSubscribed(false);
  stream.onSessionEvent(session, { type: 'user/message', seq: 4, data: { id: 'u2' } });
  stream.onAgentStatus({ agent: { session }, status: 'running' });
  assert.equal(hub.calls.length, 3);
  hub.setSubscribed(true);
  stream.onSessionEvent(session, { type: 'user/message', seq: 5, data: { id: 'u3' } });
  assert.equal(hub.calls.at(-1).params.seq, 2);

  // A new bind resets the counter; the same bind across turns did not.
  stream.reset('s1');
  stream.onSessionEvent(session, { type: 'user/message', seq: 6, data: { id: 'u4' } });
  assert.equal(hub.calls.at(-1).params.seq, 1);
});

test('listener failures stay contained and never throw into the DSH observer', () => {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const events = {
      isSubscribed: () => true,
      notify() { throw new Error('writer exploded'); },
    };
    const stream = createOvsEventStream({ events, isEligible: () => true });
    const session = { id: 's1', header: { origin: 'root' } };
    assert.doesNotThrow(() => stream.onSessionEvent(session, { type: 'user/message', seq: 0, data: { id: 'u' } }));
    assert.doesNotThrow(() => stream.onAgentStatus({ agent: { session }, status: 'idle' }));
    assert.ok(lines.length >= 1);
  } finally {
    console.error = original;
  }
});

// --- bridge event hub --------------------------------------------------------

function bridgeHarness(t, { events = createBridgeEvents(), ...options } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let outputText = '';
  output.on('data', chunk => { outputText += chunk.toString('utf8'); });
  const ctx = { agents: new Map(), get: () => undefined };
  const forwardedLines = [];
  let applied = null;
  let inputBuffer = Buffer.alloc(0);
  const stock = {
    apply(gotCtx, config) {
      assert.equal(gotCtx, ctx);
      applied = config;
      config.input.on('data', chunk => {
        inputBuffer = Buffer.concat([inputBuffer, Buffer.from(chunk)]);
        for (;;) {
          const newline = inputBuffer.indexOf(0x0a);
          if (newline < 0) break;
          forwardedLines.push(inputBuffer.subarray(0, newline).toString('utf8'));
          inputBuffer = inputBuffer.subarray(newline + 1);
        }
      });
      return config;
    },
  };
  wireDshBridge({ ctx, stock, createUserMessage, config: {}, input, output, events, ...options });
  t.after(() => { input.destroy(); output.destroy(); });
  return {
    input, output, events,
    frames: () => outputText.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    outputText: () => outputText,
    forwardedLines: () => [...forwardedLines],
    forwardedRequests: method => forwardedLines.map(line => JSON.parse(line)).filter(frame => frame.method === method),
    stockWrite: frame => applied.output.write(frameText(frame)),
    stockNotify: (method, params) => applied.output.write(frameText({ jsonrpc: '2.0', method, params })),
  };
}

test('hello keeps events default-off until a client requests capabilities.events', async t => {
  const h = bridgeHarness(t);
  h.input.write(request(DSH_METHODS.hello, {}, 'h0'));
  await until(() => h.frames().length === 1, 'hello response');
  const hello = h.frames()[0].result;
  assert.equal(hello.version, 5);
  assert.deepEqual(hello.protocol, DSH_PROTOCOL);
  assert.deepEqual(hello.capabilities, { events: [], rawEvents: false });
  assert.equal(h.events.isSubscribed(), false);
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.event, { sessionId: 's', seq: 1 }), {
    ok: false, reason: 'not_subscribed',
  });
  // Unsubscribed: stock notifications keep flowing to the client as before.
  h.stockNotify('session.event', { sessionId: 's', event: { type: 'user/message', seq: 0, data: { id: 'u' } } });
  h.stockNotify('session.status', { sessionId: 's', status: 'idle' });
  await until(() => h.frames().length === 3, 'native notifications');
  assert.deepEqual(h.frames().slice(1).map(frame => frame.method), ['session.event', 'session.status']);
});

test('a subscribed hello advertises the five OVSA types and filters stock notifications', async t => {
  const h = bridgeHarness(t);
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true, rawEvents: true } }, 'h1'));
  await until(() => h.frames().length === 1, 'hello response');
  const hello = h.frames()[0].result;
  assert.deepEqual(hello.capabilities, { events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false });
  assert.equal(h.events.isSubscribed(), true);
  // The four OVSA-replaced notifications and other stock notifications are filtered.
  h.stockNotify('session.event', { sessionId: 's', event: { type: 'user/message', seq: 0, data: { id: 'u' } } });
  h.stockNotify('session.status', { sessionId: 's', status: 'idle' });
  h.stockNotify('subagent.started', { parentSessionId: 's', childSessionId: 'c' });
  h.stockNotify('subagent.finished', { parentSessionId: 's', childSessionId: 'c' });
  h.stockNotify('session.query.completed', { sessionId: 's' });
  // OVSA notifications flow through the hub on the same ordered output.
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.event, {
    sessionId: 's', seq: 1, sourceSeq: 1, turnId: null, type: 'user/message', payload: { id: 'u' },
  }), { ok: true });
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.status, { sessionId: 's', status: 'running' }), { ok: true });
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.gap, {
    sessionId: 's', fromSeq: 2, toSeq: 2, reason: 'translate_failed',
  }), { ok: true });
  // A server->client request has an id and is not a notification: it still passes.
  h.stockWrite({ jsonrpc: '2.0', id: 'srv-1', method: 'approval/request', params: { sessionId: 's', toolName: 'bash' } });
  await until(() => h.frames().length === 5, 'OVSA frames and the server request');
  assert.deepEqual(h.frames().slice(1).map(frame => frame.method ?? `id:${frame.id}`), [
    'ovsa/session/event', 'ovsa/session/status', 'ovsa/session/gap', 'approval/request',
  ]);
  assert.deepEqual(h.frames()[4], {
    jsonrpc: '2.0', id: 'srv-1', method: 'approval/request', params: { sessionId: 's', toolName: 'bash' },
  });
  assert.equal(h.outputText().includes('session.event'), false);
  assert.equal(h.outputText().includes('session.status'), false);
  assert.equal(h.outputText().includes('subagent.'), false);
  // A later hello without the flag cannot unsubscribe the latched connection.
  h.input.write(request(DSH_METHODS.hello, {}, 'h2'));
  await until(() => h.frames().some(frame => frame.id === 'h2'), 'second hello response');
  assert.deepEqual(h.frames().find(frame => frame.id === 'h2').result.capabilities.events, [...DSH_OVSA_EVENT_TYPES]);
});

test('the wait response is written after all preceding events and the turn/end notification', async t => {
  const h = bridgeHarness(t);
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'h'));
  await until(() => h.frames().length === 1, 'hello response');
  const stream = createOvsEventStream({ events: h.events, isEligible: id => id === 's1' });
  const session = { id: 's1', header: { origin: 'root' } };
  h.input.write(request(DSH_METHODS.wait, { sessionId: 's1' }, 'w1'));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === 1, 'wait forwarded');
  const proxy = h.forwardedRequests(DSH_METHODS.wait)[0];
  stream.onSessionEvent(session, { type: 'user/message', seq: 0, data: { id: 'u1' } });
  stream.onSessionEvent(session, { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'hi' }] } } });
  stream.onSessionEvent(session, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => h.frames().length === 4, 'events before the wait answer');
  assert.deepEqual(h.frames().map(frame => frame.method ?? `id:${frame.id}`), [
    'id:h', 'ovsa/session/event', 'ovsa/session/event', 'ovsa/session/event',
  ]);
  h.stockWrite({ jsonrpc: '2.0', id: proxy.id, result: {} });
  await until(() => h.frames().some(frame => frame.id === 'w1'), 'wait response');
  assert.deepEqual(h.frames().map(frame => frame.method ?? `id:${frame.id}`), [
    'id:h', 'ovsa/session/event', 'ovsa/session/event', 'ovsa/session/event', 'id:w1',
  ]);
  assert.deepEqual(h.frames()[4], { jsonrpc: '2.0', id: 'w1', result: { idle: true } });
  assert.deepEqual(h.frames().slice(1, 4).map(frame => frame.params.seq), [1, 2, 3]);
  assert.deepEqual(h.frames().slice(1, 4).map(frame => frame.params.sourceSeq), [0, 1, 2]);
  assert.deepEqual(h.frames()[1].params.turnId, null);
  assert.equal(h.frames()[3].params.turnId, 1);
});

test('oversized events and unserializable notifications never reach stdout; gaps cover them', async t => {
  const logs = quietConsoleError(t);
  const h = bridgeHarness(t, { eventFrameLimitBytes: 260 });
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'h'));
  await until(() => h.frames().length === 1, 'hello response');
  const stream = createOvsEventStream({ events: h.events, isEligible: id => id === 's1' });
  const session = { id: 's1', header: { origin: 'root' } };
  const bigId = 'u'.repeat(400);
  stream.onSessionEvent(session, { type: 'user/message', seq: 1, data: { id: bigId } }); // oversized
  stream.onSessionEvent(session, { type: 'user/message', seq: 2, data: { id: 'u2' } });
  await until(() => h.frames().length === 3, 'oversized gap and the next event');
  const frames = h.frames();
  assert.equal(frames[1].method, DSH_OVSA_NOTIFICATIONS.gap);
  assert.deepEqual(frames[1].params, { sessionId: 's1', fromSeq: 1, toSeq: 1, reason: 'oversized' });
  assert.equal(frames[2].method, DSH_OVSA_NOTIFICATIONS.event);
  assert.equal(frames[2].params.seq, 2);
  assert.equal(frames[2].params.sourceSeq, 2);
  assert.equal(h.outputText().includes(bigId), false, 'the oversized frame was never written');

  // An unserializable notification is a typed miss; a gap covers it.
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.event, { payload: { n: 1n } }), {
    ok: false, reason: 'serialize_failed',
  });
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.gap, {
    sessionId: 's1', fromSeq: 3, toSeq: 3, reason: 'serialize_failed',
  }), { ok: true });
  await until(() => h.frames().length === 4, 'gap for the serialization miss');
  assert.equal(h.frames()[3].method, DSH_OVSA_NOTIFICATIONS.gap);
  assert.deepEqual(h.frames()[3].params, { sessionId: 's1', fromSeq: 3, toSeq: 3, reason: 'serialize_failed' });

  // A gap that itself cannot be written disconnects instead of leaving a silent hole.
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.gap, { bad: 1n }), { ok: false, reason: 'disconnected' });
  await until(() => h.output.destroyed === true, 'disconnect on an undeliverable gap');
  assert.deepEqual(h.events.notify(DSH_OVSA_NOTIFICATIONS.event, {
    sessionId: 's1', seq: 4, sourceSeq: 4, turnId: null, type: 'user/message', payload: { id: 'u4' },
  }), { ok: false, reason: 'disconnected' });
  assert.equal(h.frames().length, 4);
  assert.ok(logs.some(line => /gap serialization failed/.test(line)));
});

test('a stdout write failure disconnects and never emits a gap', async t => {
  const logs = quietConsoleError(t);
  const input = new PassThrough();
  let writes = 0;
  const output = {
    destroyed: false, writableEnded: false, writableLength: 0,
    write() { writes += 1; throw new Error('EPIPE'); },
    once() {},
    destroy() { this.destroyed = true; },
  };
  const events = createBridgeEvents();
  const ctx = { agents: new Map(), get: () => undefined };
  wireDshBridge({ ctx, stock: { apply(_ctx, config) { return config; } }, createUserMessage, config: {}, input, output, events });
  t.after(() => input.destroy());
  input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'h'));
  await until(() => events.isSubscribed() === true, 'hello subscription');
  await until(() => output.destroyed === true, 'disconnect after the write failure');
  assert.equal(writes, 1, 'the hello response was the only attempted write');
  assert.deepEqual(events.notify(DSH_OVSA_NOTIFICATIONS.event, {
    sessionId: 's', seq: 1, sourceSeq: 0, turnId: null, type: 'user/message', payload: { id: 'u' },
  }), { ok: false, reason: 'disconnected' });
  assert.deepEqual(events.notify(DSH_OVSA_NOTIFICATIONS.gap, {
    sessionId: 's', fromSeq: 1, toSeq: 1, reason: 'translate_failed',
  }), { ok: false, reason: 'disconnected' });
  assert.equal(writes, 1, 'no gap was written after the failure');
  assert.ok(logs.some(line => /disconnecting: write failed/.test(line)));
});

test('an output error disconnects and stops further OVSA writes', async t => {
  quietConsoleError(t);
  const h = bridgeHarness(t);
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'h'));
  await until(() => h.frames().length === 1, 'hello response');
  h.output.destroy(new Error('broken pipe'));
  await until(() => h.events.notify(DSH_OVSA_NOTIFICATIONS.event, {
    sessionId: 's', seq: 1, sourceSeq: 1, turnId: null, type: 'user/message', payload: { id: 'u' },
  }).reason === 'disconnected', 'disconnected state');
  assert.equal(h.outputText().includes('ovsa/session/event'), false);
});

test('the outbound backlog is bounded; overflow disconnects instead of dropping or growing', async t => {
  quietConsoleError(t);
  const input = new PassThrough();
  const written = [];
  let queued = 0;
  const output = {
    destroyed: false, writableEnded: false,
    get writableLength() { return queued; },
    write(data) {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      written.push(text);
      queued += Buffer.byteLength(text, 'utf8');
      return false; // a stalled peer never drains
    },
    once() {},
    destroy() { this.destroyed = true; },
  };
  const events = createBridgeEvents();
  const ctx = { agents: new Map(), get: () => undefined };
  wireDshBridge({
    ctx, stock: { apply(_ctx, config) { return config; } }, createUserMessage, config: {},
    input, output, events, maxPendingOutputBytes: 2_000,
  });
  t.after(() => input.destroy());
  input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'h'));
  await until(() => events.isSubscribed() === true, 'hello subscription');
  await until(() => written.length >= 1, 'hello response queued');
  let sent = 0;
  let result = { ok: true };
  for (let index = 0; index < 100 && result.ok; index += 1) {
    result = events.notify(DSH_OVSA_NOTIFICATIONS.event, {
      sessionId: 's', seq: index + 1, sourceSeq: index, turnId: null, type: 'user/message', payload: { id: `u-${index}` },
    });
    if (result.ok) sent += 1;
  }
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'disconnected');
  assert.ok(sent > 0 && sent < 100, `expected the bound to stop the stream early, wrote ${sent}`);
  assert.ok(queued <= 2_000, `queued ${queued} stayed within the bound`);
  await until(() => output.destroyed === true, 'output destroyed on overflow');
  assert.deepEqual(events.notify(DSH_OVSA_NOTIFICATIONS.gap, {
    sessionId: 's', fromSeq: 1, toSeq: 1, reason: 'translate_failed',
  }), { ok: false, reason: 'disconnected' });
  assert.doesNotMatch(written.join(''), /ovsa\/session\/gap/);
  assert.equal(MAX_PENDING_OUTPUT_BYTES, 2 * MAX_FRAME_BYTES);
});

test('input EOF releases a pending wait response and clears pending work', async t => {
  const h = bridgeHarness(t);
  h.input.write(request(DSH_METHODS.wait, { sessionId: 's1' }, 'w1'));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === 1, 'wait forwarded');
  h.input.end();
  await until(() => h.frames().some(frame => frame.id === 'w1'), 'wait error response');
  const frame = h.frames().find(entry => entry.id === 'w1');
  assert.equal(frame.error.code, -32603);
  assert.equal(frame.error.data.code, DSH_ERROR_CODES.connectionLost);
  assert.match(frame.error.message, /input closed/);
});

test('createBridgeHandlers only advertises OVSA events when given the bridge event hub', () => {
  const base = { ctx: { get() {} }, agents: new Map(), createUserMessage };
  const withoutHub = createBridgeHandlers(base);
  assert.deepEqual(withoutHub[DSH_METHODS.hello]({ capabilities: { events: true } }).capabilities, {
    events: [], rawEvents: false,
  });
  const events = createBridgeEvents();
  const withHub = createBridgeHandlers({ ...base, events });
  assert.deepEqual(withHub[DSH_METHODS.hello]({ capabilities: { events: true } }).capabilities, {
    events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false,
  });
  assert.equal(events.isSubscribed(), true);
  assert.deepEqual(withHub[DSH_METHODS.hello]({}).capabilities, { events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false });
});
