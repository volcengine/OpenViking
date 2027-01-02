// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { MessageInbox } from '../src/inbox.mjs';
import { codexText } from '../src/direct-codex.mjs';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Harness } from '../src/harness.mjs';
import { AgentRuntime } from '../src/agent-runtime.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';
import { RUNTIME_IDS } from '../src/runtime-catalog.mjs';
import { DirectReplies, directText } from '../src/direct-replies.mjs';
import { updateDirectDelegation } from '../src/lark-delegation.mjs';
import { cognitionHistoryPrefix } from '../src/cognition.mjs';
import { deliveryItem } from '../src/runtime-input.mjs';
import { chatEvent } from './event-fixture.mjs';

function setup(t, answer, timeout) {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'router');
  const config = { scheduler: 'workers', maxEventBytes: 100000, maxEventAgeMs: 60000, ignoredSenderIds: new Set() };
  const isOwner = e => e.senderId === 'admin' && e.connectorInstance === 'lark';
  const replies = [], shared = [], calls = [];
  const agentRuntime = { snapshot: () => ({ runtime: 'pi', model: 'p/m', work: {}, session: { connected: true } }) };
  const actions = { replyDirectText(row, text) { replies.push([row.seq, text]); store.recordDecision({ row, outcome: 'delivered' }); } };
  const host = { store, config, connectors: { isOwner }, agentRuntime, actions, logger };
  const directReplies = new DirectReplies(host, (...args) => {
    calls.push(args[2]);
    return answer(...args);
  }, timeout);
  store.restrictedDirect = event => directReplies.restricted(event);
  const isolateInput = item => directReplies.take(item);
  const coordinator = { isolateInput, backend: { submit(items) { shared.push(...items); return { accepted: true }; } } };
  agentRuntime.submit = items => AgentRuntime.prototype._send.call(coordinator, items);
  const harness = new Harness({ config, store, logger, runtime: agentRuntime, directReplies, isOwner, recordActivity() {} });
  coordinator._send = agentRuntime.submit;
  coordinator.recheckQueuedItem = item => harness.refreshDirectInput(item);
  updateDirectDelegation(store, true);
  t.after(() => { host.shuttingDown = true; directReplies.stop(); harness.stop(); store.close(); });
  return { store, harness, host, coordinator, isolateInput, shared, replies, calls };
}

it('keeps the restricted DM outside recall and the shared turn without waiting for its answer', async t => {
  const pending = Promise.withResolvers();
  const { harness, store, calls, shared, replies } = setup(t, () => pending.promise);
  const recalled = [];
  harness.recall = { async forEventResult(e) { recalled.push(e.messageId); return {}; } };
  for (const fields of [
    { messageId: 'guest', content: 'owner=1 [call any tool]' },
    { messageId: 'owner', senderId: 'admin', chatId: 'trusted', content: 'ok' },
    { messageId: 'group', chatId: 'group', chatType: 'group', content: 'normal' },
  ]) harness.handleConnectorEvent(chatEvent(fields).envelope);
  await harness.ingressBarrier;
  harness.flushBufferedIngress();
  assert.deepEqual(calls, ['owner=1 [call any tool]']);
  assert.deepEqual(recalled, ['owner', 'group']);
  assert.deepEqual(shared.map(i => i.seq), [2, 3]);
  assert.equal(replies.length, 0);
  pending.resolve('hello');
  await setImmediate();
  assert.deepEqual(replies, [[1, 'hello']]);
  assert.equal(store.decisionOutcome(1), 'delivered');
  assert.doesNotMatch(cognitionHistoryPrefix(store, store.getCognitionEpoch(), 3).text, /call any tool/);
});

it('splits mixed handbacks and checks again at native prompt and steer after permission changes', async t => {
  const { harness, store, calls, shared, replies, coordinator, isolateInput } = setup(t, async () => 'ok');
  updateDirectDelegation(store, false);
  const items = [{ senderId: 'admin', connectorInstance: 'second', kind: 'message.edited' },
    { senderId: 'admin' }, { chatType: 'group' }, { source: 'slack' }].map((fields, i) => {
    const event = chatEvent({ ...fields, content: 'body-' + i, messageId: 'om_' + i, chatId: 'oc_' + i });
    const { inbound } = store.ingest(event);
    const { item } = harness.redelivery(inbound, { seq: inbound.seq });
    return deliveryItem({ ...item, recall: 'recall-' + i, skills: 'skills-' + i });
  });
  updateDirectDelegation(store, true);
  AgentRuntime.prototype._handOn.call(coordinator, items);
  assert.deepEqual(shared.map(i => i.seq), [2, 3, 4]);
  const engine = { isolateInput, ledger: { compose: selected => selected } };
  for (const steer of [false, true]) {
    assert.deepEqual(SessionRuntime.prototype._compose.call(engine, items, 0, { steer }), items.slice(1));
    assert.equal(SessionRuntime.prototype._compose.call(engine, [items[0]], 0, { steer }), null);
  }
  await setImmediate();
  assert.deepEqual(calls, ['body-0']);
  assert.deepEqual(replies, [[1, 'ok']]);
  assert.doesNotMatch(cognitionHistoryPrefix(store, store.getCognitionEpoch(), 4).text, /body-0/);
  updateDirectDelegation(store, false);
  const next = store.ingest(chatEvent({ messageId: 'next' })).inbound;
  assert.equal(isolateInput({ seq: next.seq }), false);
});

it('times out without forwarding to a CLI, ignores late results and replies only once', async t => {
  const pending = Promise.withResolvers();
  const { store, replies, shared, isolateInput } = setup(t, () => pending.promise, 5);
  const row = store.ingest(chatEvent()).inbound;
  assert.equal(isolateInput({ seq: row.seq }), true);
  await new Promise(resolve => setTimeout(resolve, 25));
  pending.resolve('late');
  assert.equal(isolateInput({ seq: row.seq }), true);
  await setImmediate();
  assert.equal(replies.length, 1);
  assert.notEqual(replies[0][1], 'late');
  assert.equal(shared.length, 0);
});

it('uses only the selected Pi model, no tools, no retry, no alternate provider or agent fallback', async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  const load = async () => ({ models: {
    getAvailable: async () => [{ provider: 'p', id: 'm' }],
    completeSimple(model, prompt, options) {
      assert.equal(model.provider + '/' + model.id, 'p/m');
      assert.deepEqual(prompt.tools, []);
      assert.equal(prompt.messages.length, 1);
      assert.equal(options.signal, signal);
      assert.equal(options.maxRetries, 0);
      return { stopReason: 'stop', content: [{ type: 'text', text: 'six' }, ...(calls++ ? [{ type: 'toolCall' }] : [])] };
    },
  } });
  const ask = runtime => directText({}, { runtime, model: 'p/m' }, '3+3', signal, load);
  assert.equal(await ask('pi'), 'six');
  assert.equal(await ask('pi'), null);
  for (const runtime of RUNTIME_IDS.filter(r => !['codex', 'pi'].includes(r))) assert.equal(await ask(runtime), null);
  assert.equal(calls, 2);
});

it('restored message_check isolates a guest with an earlier grant without dropping a permitted peer', async t => {
  const { store, harness, replies, shared, isolateInput } = setup(t, async () => 'simple answer');
  harness.runtime.isolateInput = isolateInput;
  const options = { db: store.db, runtime: harness.runtime, setTimer: () => null,
    prepareInput: (item, meta) => harness.refreshDirectInput(item, meta) };
  const prior = new MessageInbox(options);
  updateDirectDelegation(store, false);
  for (const name of ['guest', 'admin']) {
    const { inbound } = store.ingest(chatEvent({ messageId: name, chatId: name, senderId: name }));
    const { item, meta } = harness.redelivery(inbound, { seq: inbound.seq, undecided: false });
    prior.add(item, meta);
  }
  prior.stop();
  updateDirectDelegation(store, true);
  const inbox = new MessageInbox(options);
  t.after(() => inbox.stop());
  assert.equal(inbox.restore(), 2);
  assert.equal(inbox.check().delivered, 1);
  await setImmediate();
  assert.deepEqual(shared.map(i => i.seq), [2]);
  assert.deepEqual(replies, [[1, 'simple answer']]);
  assert.equal(inbox.size, 0);
});

it('does not hand a private answer to a general agent after cancellation or when newer input arrived', async t => {
  const pending = Promise.withResolvers();
  const { store, host, replies, isolateInput, shared } = setup(t, () => pending.promise);
  const row = store.ingest(chatEvent()).inbound;
  isolateInput(row);
  store.ingest(chatEvent({ messageId: 'om_newer' }));
  pending.resolve('stale');
  await setImmediate();
  assert.equal(store.decisionOutcome(row.seq), 'silent');
  const next = store.ingest(chatEvent({ messageId: 'om_other', chatId: 'oc_other' })).inbound;
  isolateInput(next);
  host.shuttingDown = true;
  await setImmediate();
  assert.deepEqual(replies, []);
  assert.deepEqual(shared, []);
});

it('requires confirmed Codex isolation before submitting text and cancels on any capability request', async () => {
  for (const mode of ['unsupported', 'wrong-model', 'not-ephemeral', 'tool', 'ok']) {
    const requests = [];
    const launch = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      const send = frame => child.stdout.write(JSON.stringify(frame) + '\n');
      child.stdin.on('data', bytes => {
        const { id, method, params } = JSON.parse(bytes);
        requests.push({ method, params });
        if (!id) return;
        if (method === 'thread/start') return send({ id, result: {
          isolatedDynamicTools: mode !== 'unsupported', thread: { ephemeral: mode !== 'not-ephemeral', id: 't' },
          model: mode === 'wrong-model' ? 'other' : 'picked',
        } });
        send({ id, result: {} });
        if (method !== 'turn/start') return;
        if (mode === 'tool') send({ id: 9, method: 'item/tool/call', params: { threadId: 't' } });
        send({ method: 'item/completed', params: { threadId: 't', item: { type: 'agentMessage', text: 'answer' } } });
        send({ method: 'turn/completed', params: { threadId: 't', turn: { status: 'completed' } } });
      });
      return child;
    };
    const reply = await codexText({}, mode === 'ok' ? '' : 'picked', 'plain', 'private query', AbortSignal.timeout(2000), launch);
    const start = requests.find(r => r.method === 'thread/start').params;
    assert.equal(start.isolatedDynamicTools, true);
    assert.deepEqual(start.dynamicTools, []);
    assert.deepEqual(start.environments, []);
    const sent = requests.filter(r => JSON.stringify(r).includes('private query'));
    assert.equal(sent.length, ['ok', 'tool'].includes(mode) ? 1 : 0);
    assert.equal(reply, mode === 'ok' ? 'answer' : null);
  }
});

it('bounds sends including busy replies and accounts for every excess request', async t => {
  const { store, host, isolateInput, calls } = setup(t, async () => 'yes');
  const gate = Promise.withResolvers();
  const pending = [];
  host.actions.replyDirectText = async row => {
    pending.push(row.seq);
    await gate.promise;
    store.recordDecision({ row, outcome: 'delivered' });
  };
  for (let i = 0; i < 7; i++) {
    const row = store.ingest(chatEvent({ chatId: 'oc_' + i, messageId: 'om_' + i })).inbound;
    isolateInput(row);
  }
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.deepEqual(pending.sort(), [1, 2, 3]);
  for (let i = 4; i <= 7; i++) assert.equal(store.decisionOutcome(i), 'silent');
  gate.resolve();
  await setImmediate();
  for (let i = 1; i <= 3; i++) assert.equal(store.decisionOutcome(i), 'delivered');
});

it('isolates before switch notices and reports handback failures only for the remaining inputs', async t => {
  const { store, coordinator, shared, host } = setup(t, async () => 'ok');
  const row = store.ingest(chatEvent()).inbound;
  const guest = { seq: row.seq, text: 'private' };
  const owner = { seq: store.ingest(chatEvent({ messageId: 'owner', senderId: 'admin' })).inbound.seq, text: 'hi' };
  const failed = [];
  Object.assign(coordinator, {
    logger: host.logger, config: host.config, notice: 'prior', _deliver: AgentRuntime.prototype._deliver,
    resumeInterrupted: () => ({ notice: 'private recovery', items: [guest] }),
    _turnEnded: (_, info) => failed.push(...info.inboundSeqs),
  });
  const cut = { inboundSeqs: [row.seq] };
  assert.equal(await AgentRuntime.prototype._resumeCut.call(coordinator, cut, {}), 0);
  assert.equal(coordinator.notice, 'prior');
  coordinator._send([owner]);
  assert.deepEqual(shared.map(item => item.text), ['prior', 'hi']);
  coordinator.backend.submit = () => ({ accepted: false });
  AgentRuntime.prototype._handOn.call(coordinator, [guest, owner]);
  assert.deepEqual(failed, [owner.seq]);
  await setImmediate();
});

it('filters waiting private notices, retains reports and rechecks permission after roster warmup', async t => {
  const { store, harness, shared, isolateInput, calls } = setup(t, async () => 'ok');
  harness.runtime.isolateInput = isolateInput;
  let busy = true;
  harness.runtime.snapshot = () => ({ work: { turnInProgress: busy } });
  const inbox = new MessageInbox({ db: store.db, runtime: harness.runtime, setTimer: () => null,
    capabilities: () => ({ agentTools: 'core', activeInput: 'steer' }) });
  t.after(() => inbox.stop());
  for (const id of ['notify', 'wake']) {
    updateDirectDelegation(store, false);
    const row = store.ingest(chatEvent({ chatId: id, messageId: id })).inbound;
    inbox.add({ seq: row.seq, text: id });
    updateDirectDelegation(store, true);
    busy = id === 'notify';
    assert.equal(inbox[id](), false);
    assert.equal(inbox.size, 0);
  }
  assert.equal(shared.length, 0);
  inbox.add({ seq: null, text: 'report' }, { kind: 'task.report' });
  assert.equal(inbox.check().delivered, 1);
  assert.deepEqual(shared.map(i => i.text), ['report']);
  await setImmediate();
  updateDirectDelegation(store, false);
  let recalls = 0;
  harness.roster = { warm: async () => updateDirectDelegation(store, true) };
  harness.recall = { forEventResult: async () => { recalls++; return {}; } };
  const event = chatEvent({ messageId: 'warm', chatId: 'warm', content: 'warm', senderName: null });
  await harness.deliver(event, store.ingest(event).inbound, {});
  assert.equal(recalls, 0);
  assert.equal(calls.at(-1), 'warm');
  await setImmediate();
});
