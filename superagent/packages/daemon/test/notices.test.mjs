// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AgentRuntime } from '../src/agent-runtime.mjs';
import { createLogger } from '../src/logger.mjs';
import { FailurePolicy, classifyRuntimeFailure } from '../src/notices.mjs';
import { classifyModelError } from '../src/runtime-catalog.mjs';
import { mentionTarget as mentionTargetOf } from '../src/runtime-input.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeRuntime } from './helpers/fake-runtime.mjs';

describe('automatic claude fallback', () => {
  function makeFallbackPolicy({ runtime = 'claude', setModelError = null, fallbackModel, appliedModel, ownerNoticeFails = 0 } = {}) {
    const calls = [];
    const requests = [];
    const delivered = [];
    const replies = [];
    const ownerNotices = [];
    const activities = [];
    const agentRuntime = {
      runtime,
      async transition(request) {
        assert.equal(request.kind, 'select-runtime');
        assert.equal(request.runtime, 'codex');
        calls.push(['setModel', request.model]);
        requests.push(request);
        if (setModelError) throw setModelError;
        this.runtime = 'codex';
        // As AgentRuntime reports a switch: '' is the backup's own default.
        return { ok: true, runtimeChanged: true, runtime: 'codex', model: appliedModel ?? request.model ?? '' };
      },
      submit(items) { delivered.push(items); return { accepted: true }; },
    };
    const inboundRows = {
      1: {
        seq: 1,
        messageId: 'om_failed_123456',
        chatId: 'oc_chat123456',
        threadId: null,
        conversationKey: 'profile:tenant:oc_chat123456:main',
        senderId: 'ou_sender123456',
        content: '帮我看下这个',
        createTimeMs: Date.UTC(2026, 7, 7, 10, 0),
        mentions: [],
      },
      2: {
        seq: 2,
        messageId: 'om_failed_234567',
        chatId: 'oc_other123456',
        threadId: 'omt_thread123456',
        conversationKey: 'profile:tenant:oc_other123456:omt_thread123456',
        senderId: 'ou_sender234567',
        content: '在吗',
        createTimeMs: Date.UTC(2026, 7, 7, 10, 1),
        mentions: [],
      },
      3: {
        seq: 3,
        messageId: 'om_failed_345678',
        chatId: 'oc_chat123456',
        threadId: null,
        conversationKey: 'profile:tenant:oc_chat123456:main',
        senderId: 'ou_sender123456',
        content: '还有这个',
        createTimeMs: Date.UTC(2026, 7, 7, 10, 2),
        mentions: [],
      },
    };
    let noticesToFail = ownerNoticeFails;
    const policy = new FailurePolicy({
      config: { fallbackRuntime: 'codex', fallbackModel: fallbackModel === undefined ? 'gpt-5.6-sol' : fallbackModel },
      store: {
        getCognitionState: () => ({ runtime: agentRuntime.runtime }),
        inboundBySeq: (seq) => inboundRows[seq] ? chatEvent(inboundRows[seq]) : null,
      },
      actions: {
        async replyToEvent(event, text) { replies.push({ messageId: event.messageId, text }); return { ok: true }; },
        async notifyOwnerForEvent(event, text) {
          if (noticesToFail > 0) { noticesToFail -= 1; return { ok: false, error: new Error('send failed') }; }
          ownerNotices.push({ messageId: event.messageId, text });
          return { ok: true };
        },
      },
      logger: createLogger('error', { test: 'claude-fallback' }),
      runtime: agentRuntime,
      recordActivity(kind, fields) { activities.push({ kind, ...fields }); return true; },
    });
    return { policy, agentRuntime, calls, requests, delivered, replies, ownerNotices, activities };
  }

  it('hard-switches to the fallback model, notifies only the owner, and retries the failed turn', async () => {
    const { policy, calls, delivered, replies, ownerNotices, activities } = makeFallbackPolicy();
    assert.equal(
      await policy.onTurnFailed({ inboundSeqs: [1], error: 'Claude API exploded' }),
      true,
    );

    assert.deepEqual(calls, [['setModel', 'gpt-5.6-sol']]);
    assert.equal(replies.length, 0);
    assert.equal(ownerNotices.length, 1);
    assert.equal(ownerNotices[0].messageId, 'om_failed_123456');
    assert.match(ownerNotices[0].text, /已自动切换到 gpt-5\.6-sol 重试/);
    assert.match(ownerNotices[0].text, /受影响消息/);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0][0].seq, 1);
    assert.match(delivered[0][0].text, /^\[chat=oc_chat123456 source=lark chat_type=p2p message_id=om_failed_123456 .*\] 帮我看下这个$/);
    const fallback = activities.find((entry) => entry.kind === 'agent.fallback');
    assert.equal(fallback.status, 'SWITCHED');
    assert.equal(fallback.metadata.model, 'gpt-5.6-sol');
  });

  it('honours FALLBACK_MODEL from config as a preference the live catalogue may overrule', async () => {
    const { policy, calls, requests } = makeFallbackPolicy({ fallbackModel: 'gpt-6-luna' });
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'boom' });
    assert.deepEqual(calls, [['setModel', 'gpt-6-luna']]);
    assert.equal(requests[0].allowModelFallback, true);
  });

  it('names no backup model without FALLBACK_MODEL and reports what the backup started on', async () => {
    const limit = "You've hit your weekly limit · resets 6pm (UTC)";
    // The backup's own default: Codex reports no model, so the runtime is named.
    const own = makeFallbackPolicy({ fallbackModel: '' });
    assert.equal(await own.policy.onTurnFailed({ inboundSeqs: [1], error: limit }), true);
    assert.equal(own.requests[0].model, undefined);
    assert.equal(own.requests[0].allowModelFallback, true);
    assert.match(own.ownerNotices[0].text, /^claude 运行异常，已自动切换到 codex 重试。claude 恢复前/);
    // A model the backup saved earlier is the one it reports.
    const saved = makeFallbackPolicy({ fallbackModel: '', appliedModel: 'gpt-6.2-sol' });
    assert.equal(await saved.policy.onTurnFailed({ inboundSeqs: [1], error: limit }), true);
    assert.match(saved.ownerNotices[0].text, /已自动切换到 gpt-6\.2-sol 重试/);
    assert.equal(saved.activities.find((entry) => entry.kind === 'agent.fallback').metadata.model, 'gpt-6.2-sol');
  });

  it('names what the backup started on, not a FALLBACK_MODEL its catalogue turned down', async (t) => {
    // The real coordinator: Codex no longer lists the configured model, so the
    // switch starts Codex again on its own default, which reports no model.
    const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
    const store = new Store(':memory:', silent);
    store.initializeCognition('claude', 'old-authority');
    const stages = [];
    const runtime = new AgentRuntime({ workspace: '/tmp/superagent-test' }, store, silent, {
      codexFactory: (options) => {
        const agent = Object.assign(fakeRuntime('codex', options), {
          async listModels() { return [{ id: 'gpt-6.2-sol', isDefault: true, efforts: ['medium'] }]; },
        });
        stages.push(agent);
        return agent;
      },
    });
    runtime.runtime = 'claude';
    runtime.backend = Object.assign(fakeRuntime('claude'), { state: { connected: true, activeTurn: 0, queued: 0 } });
    t.after(async () => { await runtime.stop(); store.close(); });
    const failed = chatEvent({ seq: 1, messageId: 'om_failed_123456', chatId: 'oc_chat123456' });
    const ownerNotices = [];
    const activities = [];
    const policy = new FailurePolicy({
      config: { initialModel: 'claude:', fallbackRuntime: 'codex', fallbackModel: 'gpt-5.6-sol' },
      store: { getCognitionState: () => store.getCognitionState(), inboundBySeq: (seq) => (seq === 1 ? failed : null) },
      actions: { async notifyOwnerForEvent(event, text) { ownerNotices.push(text); return { ok: true }; } },
      logger: silent,
      runtime,
      recordActivity(kind, fields) { activities.push({ kind, ...fields }); return true; },
    });
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: "You've hit your 5-hour limit · resets 3pm" }), true);
    assert.equal(runtime.runtime, 'codex');
    assert.deepEqual(stages.map((agent) => agent.model), ['gpt-5.6-sol', '']);
    assert.match(ownerNotices[0], /^claude 运行异常，已自动切换到 codex 重试（gpt-5\.6-sol 不可用）。/);
    const fallback = activities.find((entry) => entry.kind === 'agent.fallback');
    assert.equal(fallback.metadata.model, '');
    assert.deepEqual(fallback.metadata.modelFallback, { from: 'gpt-5.6-sol', to: '' });
  });

  it('never falls back from the codex runtime and sends recoverable faults only to the owner', async () => {
    const { policy, calls, replies, ownerNotices } = makeFallbackPolicy({ runtime: 'codex' });
    assert.equal(
      await policy.onTurnFailed({ inboundSeqs: [1], error: 'quota exceeded' }),
      false,
    );
    assert.equal(calls.length, 0);
    assert.equal(replies.length, 0);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /quota exceeded/);
  });

  it('falls back on what the runtime reported of the model request, whatever the CLI made of it in words', async () => {
    // A primary the owner chose: only a recoverable failure is retried elsewhere.
    const onPi = () => { const made = makeFallbackPolicy({ runtime: 'pi' }); made.policy.onRuntimeSelected('pi'); return made; };
    for (const error of ['API Error: Request rejected (429)', 'pi stop: error: 429: {"type":"rate_limit_error"}']) {
      const unread = onPi();
      await unread.policy.onTurnFailed({ inboundSeqs: [1], error });
      assert.equal(unread.calls.length, 0, 'the words alone are not an outage the daemon knows');
      const { policy, calls } = onPi();
      assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error, modelError: classifyModelError({ message: error, status: 429 }) }), true);
      assert.equal(calls.length, 1);
    }
    const denied = onPi();
    await denied.policy.onTurnFailed({ inboundSeqs: [1], error: 'request failed', modelError: classifyModelError({ message: 'request failed', status: 401 }) });
    assert.equal(denied.calls.length, 0, 'a refused key is not retried on another runtime');
  });

  it('attempts only one automatic fallback per cooldown window', async () => {
    const { policy, agentRuntime, calls, replies, ownerNotices } = makeFallbackPolicy();
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'boom' });
    assert.equal(calls.length, 1);
    // The user switched back to claude, which fails again inside the cooldown.
    agentRuntime.runtime = 'claude';
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'boom again' });
    assert.equal(calls.length, 1); // no second automatic switch
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /处理异常/);
    // After the cooldown expires the fallback becomes available again.
    policy.lastFallbackAtMs = Date.now() - 6 * 60 * 1_000;
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'boom again' });
    assert.equal(calls.length, 2);
    assert.equal(ownerNotices.length, 1, 'the owner was already told claude is down');
  });

  it('tells the owner about switches away from a primary once, until that primary serves a turn', async () => {
    const { policy, agentRuntime, calls, ownerNotices, activities } = makeFallbackPolicy();
    const limit = "You've hit your weekly limit · resets 6pm (UTC)";
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: limit }), true);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /claude 恢复前，再次切换不另行通知/);
    // The backup serving turns says nothing about claude.
    policy.onTurnSucceeded();
    // Each timed return finds claude still out of quota and switches again.
    for (const seq of [2, 3]) {
      agentRuntime.runtime = 'claude';
      policy.lastFallbackAtMs = 0;
      assert.equal(await policy.onTurnFailed({ inboundSeqs: [seq], error: limit }), true);
    }
    assert.equal(calls.length, 3);
    assert.equal(ownerNotices.length, 1);
    assert.equal(activities.filter((entry) => entry.kind === 'agent.fallback').at(-1).metadata.noticeMuted, true);
    // claude serves a turn again: its next outage is news.
    agentRuntime.runtime = 'claude';
    policy.onTurnSucceeded();
    policy.lastFallbackAtMs = 0;
    await policy.onTurnFailed({ inboundSeqs: [1], error: limit });
    assert.equal(ownerNotices.length, 2);
  });

  it('falls through to the normal failure notice when the switch itself fails', async () => {
    const { policy, calls, delivered, replies, activities } = makeFallbackPolicy({
      setModelError: new Error('codex is unavailable'),
    });
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'boom' });
    assert.equal(calls.length, 1);
    assert.equal(delivered.length, 0);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /处理异常/);
    const fallback = activities.find((entry) => entry.kind === 'agent.fallback');
    assert.equal(fallback.status, 'FAILED');
  });

  it('keeps a recoverable fault private when the runtime switch fails', async () => {
    const { policy, replies, ownerNotices } = makeFallbackPolicy({
      setModelError: new Error('codex is unavailable'),
    });
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: "You've hit your 5-hour limit" }), false);
    assert.equal(replies.length, 0);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /5-hour limit/);
  });

  it('tells the owner once per runtime while every input fails there, until a turn succeeds there', async () => {
    const { policy, agentRuntime, ownerNotices, activities, replies } = makeFallbackPolicy({ runtime: 'codex' });
    const limit = "You've hit your weekly limit · resets 6pm (UTC)";
    // Two chats, one of them twice: the limit is the runtime's, not a chat's.
    for (const seq of [1, 2, 3]) assert.equal(await policy.onTurnFailed({ inboundSeqs: [seq], error: limit }), false);
    assert.equal(replies.length, 0);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /^Runtime 处理失败，未向原用户暴露异常。codex 恢复前，后续失败不再逐条通知。\n异常：You've hit your weekly limit/);
    const statuses = () => activities.filter((entry) => entry.kind === 'agent.failure_notice').map((entry) => entry.status);
    assert.deepEqual(statuses(), ['NOTIFYING_OWNER', 'MUTED', 'MUTED']);
    // Another runtime failing is news to the owner.
    agentRuntime.runtime = 'pi';
    await policy.onTurnFailed({ inboundSeqs: [1], error: limit });
    assert.equal(ownerNotices.length, 2);
    // pi serving a turn says nothing about codex.
    policy.onTurnSucceeded();
    agentRuntime.runtime = 'codex';
    await policy.onTurnFailed({ inboundSeqs: [2], error: limit });
    assert.equal(ownerNotices.length, 2);
    // codex serving one ends its mute.
    policy.onTurnSucceeded();
    await policy.onTurnFailed({ inboundSeqs: [3], error: limit });
    assert.equal(ownerNotices.length, 3);
    // So does an operator's runtime choice.
    policy.onRuntimeSelected('codex');
    await policy.onTurnFailed({ inboundSeqs: [1], error: limit });
    assert.equal(ownerNotices.length, 4);
  });

  it('keeps the primary muted while the backup serves turns between returns inside the cooldown', async () => {
    // A return interval under the five-minute cooldown: each return finds claude
    // still out of quota, and inside the cooldown no switch is attempted.
    const { policy, agentRuntime, calls, ownerNotices, activities } = makeFallbackPolicy();
    const limit = "You've hit your 5-hour limit · resets 3pm";
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: limit }), true);
    policy.onTurnSucceeded();
    agentRuntime.runtime = 'claude';
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [2], error: limit }), false);
    assert.equal(ownerNotices.length, 2);
    assert.match(ownerNotices[1].text, /^Runtime 处理失败，未向原用户暴露异常。claude 恢复前/);
    // Past the cooldown claude fails over again, quietly, and codex serves turns.
    policy.lastFallbackAtMs = 0;
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [3], error: limit }), true);
    policy.onTurnSucceeded();
    // The next early return: codex's turns said nothing about claude.
    agentRuntime.runtime = 'claude';
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: limit }), false);
    assert.equal(calls.length, 2);
    assert.equal(ownerNotices.length, 2);
    assert.deepEqual(activities.filter((entry) => entry.kind === 'agent.failure_notice').map((entry) => entry.status),
      ['NOTIFYING_OWNER', 'MUTED']);
    // claude serving a turn ends its mute.
    policy.onTurnSucceeded();
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [2], error: limit }), false);
    assert.equal(ownerNotices.length, 3);
  });

  it('reports a backup failing along with the primary once per outage of the primary', async () => {
    const { policy, agentRuntime, ownerNotices } = makeFallbackPolicy();
    const limit = "You've hit your weekly limit · resets 6pm (UTC)";
    // claude runs out, and the retry fails on codex as well.
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: limit }), true);
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: limit }), false);
    assert.equal(ownerNotices.length, 2);
    assert.match(ownerNotices[1].text, /^Runtime 处理失败，未向原用户暴露异常。codex 恢复前/);
    // A timed return in the same outage switches again: codex stays muted.
    agentRuntime.runtime = 'claude';
    policy.lastFallbackAtMs = 0;
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [2], error: limit }), true);
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [2], error: limit }), false);
    assert.equal(ownerNotices.length, 2);
    // claude recovers and serves a turn; codex, only a backup, serves none.
    agentRuntime.runtime = 'claude';
    policy.onTurnSucceeded();
    // claude's next outage is news, and so is codex failing along with it.
    policy.lastFallbackAtMs = 0;
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [3], error: limit }), true);
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [3], error: limit }), false);
    assert.equal(ownerNotices.length, 4);
  });

  it('keeps the owner notice eligible while its delivery fails', async () => {
    const { policy, ownerNotices, activities } = makeFallbackPolicy({ runtime: 'codex', ownerNoticeFails: 1 });
    await policy.onTurnFailed({ inboundSeqs: [1], error: 'quota exceeded' });
    await policy.onTurnFailed({ inboundSeqs: [2], error: 'quota exceeded' });
    await policy.onTurnFailed({ inboundSeqs: [3], error: 'quota exceeded' });
    assert.equal(ownerNotices.length, 1);
    assert.equal(ownerNotices[0].messageId, 'om_failed_234567');
    assert.deepEqual(activities.filter((entry) => entry.kind === 'agent.failure_notice').map((entry) => entry.status),
      ['NOTIFYING_OWNER', 'FAILED', 'NOTIFYING_OWNER', 'MUTED']);
  });

  it('does not fallback legacy Claude for explicitly non-retryable failures', async () => {
    const failures = [
      { error: Object.assign(new Error('Unauthorized'), { status: 401 }) },
      { error: 'cancelled' },
      { error: 'tool failed' },
      { error: 'business error' },
      { error: Object.assign(new Error('bad request'), { status: 400 }) },
      { error: 'unsupported effort', modelError: { kind: 'effort', status: 0, retryable: false } },
    ];
    for (const failure of failures) {
      const { policy, calls } = makeFallbackPolicy();
      assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], ...failure }), false);
      assert.equal(calls.length, 0);
    }
  });
});

describe('failure after a terminal decision', () => {
  const emptyStream = 'Trae API error (code 3003): llm response empty stream';

  function fixture({ outcomes = new Map(), runtimeName = 'codex', configurableFallback = false } = {}) {
    const activities = [];
    const ownerNotices = [];
    const transitions = [];
    const delivered = [];
    const rows = new Map([1, 2].map((seq) => [seq, chatEvent({
      seq,
      messageId: `om_decided_${seq}`,
      chatId: `oc_decided_${seq}`,
      conversationKey: `profile:tenant:oc_decided_${seq}:main`,
    })]));
    const runtime = {
      runtime: runtimeName,
      model: 'main-model',
      revision: 1,
      snapshot() { return { revision: this.revision }; },
      async transition(request) {
        transitions.push(request);
        this.runtime = request.runtime;
        this.revision += 1;
        return { ok: true };
      },
      submit(items) { delivered.push(items); return { accepted: true }; },
    };
    const policy = new FailurePolicy({
      config: configurableFallback
        ? { initialModel: 'traex', fallbackRuntime: 'pi', fallbackReturnAfterMs: 0 }
        : { primaryRuntime: runtimeName },
      store: {
        getCognitionState: () => ({ runtime: runtime.runtime }),
        inboundBySeq: (seq) => rows.get(seq) ?? null,
        decisionOutcome: (seq) => outcomes.get(seq) ?? null,
      },
      actions: {
        async replyToEvent() { return { ok: true }; },
        async notifyOwnerForEvent(event, text) {
          ownerNotices.push({ event, text });
          return { ok: true };
        },
      },
      logger: createLogger('error', { test: 'failure-after-decision' }),
      runtime,
      recordActivity(kind, fields) { activities.push({ kind, ...fields }); return true; },
    });
    return { policy, activities, ownerNotices, transitions, delivered };
  }

  it('records only a warning when delivery completed before error 3003', async () => {
    const f = fixture({ outcomes: new Map([[1, 'delivered']]) });
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: emptyStream }), false);
    assert.equal(f.ownerNotices.length, 0);
    assert.equal(f.transitions.length, 0);
    assert.deepEqual(f.activities.map(({ kind, status, inboundSeq }) => ({ kind, status, inboundSeq })), [
      { kind: 'agent.failure_after_decision', status: 'IGNORED', inboundSeq: 1 },
    ]);
  });

  it('accepts stay_silent and future terminal decision outcomes without hard-coding them', async () => {
    for (const outcome of ['silent', 'reacted', 'retracted']) {
      const f = fixture({ outcomes: new Map([[1, outcome]]) });
      await f.policy.onTurnFailed({ inboundSeqs: [1], error: emptyStream });
      assert.equal(f.ownerNotices.length, 0, outcome);
      assert.equal(f.activities[0].kind, 'agent.failure_after_decision', outcome);
      assert.deepEqual(f.activities[0].metadata.outcomes, [outcome]);
    }
  });

  it('keeps notifying when any input in a multi-input turn is undecided', async () => {
    const f = fixture({ outcomes: new Map([[1, 'delivered']]) });
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1, 2], error: emptyStream }), false);
    assert.equal(f.ownerNotices.length, 1);
    assert.match(f.ownerNotices[0].text, /empty stream/);
    assert.equal(f.activities.some((entry) => entry.kind === 'agent.failure_after_decision'), false);
  });

  it('preserves recoverable fallback before any decision', async () => {
    const f = fixture({ runtimeName: 'traex', configurableFallback: true });
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: emptyStream }), true);
    assert.equal(f.transitions.length, 1);
    assert.equal(f.transitions[0].runtime, 'pi');
    assert.equal(f.delivered.length, 1);
    assert.equal(f.ownerNotices.length, 1);
  });
});

describe('configurable runtime fallback', () => {
  function fixture(t, overrides = {}) {
    let now = 1_000_000;
    let timer = null;
    let finish;
    const calls = [];
    const delivered = [];
    const replies = [];
    const ownerNotices = [];
    const runtime = {
      runtime: 'traex', model: 'main-model', revision: 1, held: false,
      snapshot() { return { revision: this.revision }; },
      holdAdmission() { this.held = true; return () => { this.held = false; }; },
      async transition(request) {
        calls.push(request);
        if (request.whenIdle) await new Promise(resolve => { finish = resolve; });
        if (request.whenIdle && overrides.returnFails) throw new Error('primary unavailable');
        this.runtime = request.runtime;
        this.revision += 1;
        return { ok: true };
      },
      submit(items) { delivered.push(items); return { accepted: true }; },
    };
    const row = chatEvent({ seq: 1, messageId: 'message', chatId: 'chat',
      conversationKey: 'conversation', senderId: 'sender', content: 'task', mentions: [] });
    const policy = new FailurePolicy({
      config: { initialModel: 'traex', fallbackRuntime: 'pi', ...overrides },
      store: { getCognitionState: () => ({ runtime: runtime.runtime }), inboundBySeq: () => row },
      actions: {
        async replyToEvent(event, text) { replies.push(text); return { ok: true }; },
        async notifyOwnerForEvent(event, text) {
          ownerNotices.push(text);
          if (overrides.noticeFails) throw new Error('notice delivery failed');
          return { ok: true };
        },
      },
      logger: createLogger('error'), runtime, recordActivity() {},
      clock: () => now,
      setTimer: (callback, ms) => { timer = { callback, ms }; return timer; },
      clearTimer: () => { timer = null; },
    });
    t.after(() => policy.stop());
    return { policy, runtime, calls, delivered, replies, ownerNotices,
      timer: () => timer, advance: ms => { now += ms; }, finish: () => finish() };
  }

  it('keeps saved backup model settings and returns after a fixed ten-minute window', async t => {
    const f = fixture(t);
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'empty stream (3083)' }), true);
    assert.equal(f.calls[0].runtime, 'pi');
    assert.equal(f.calls[0].model, undefined);
    assert.equal(f.calls[0].persistPreference, false);
    assert.equal(f.timer().ms, 600_000);
    f.advance(100_000);
    f.policy.onTurnSucceeded();
    assert.equal(f.timer().ms, 600_000);
    const returning = f.policy.returnToPrimary(f.policy.backupWindow);
    assert.equal(f.runtime.held, true);
    assert.equal(f.runtime.runtime, 'pi');
    assert.equal(f.calls[1].whenIdle, true);
    assert.equal(f.calls[1].model, 'main-model');
    f.finish();
    await returning;
    assert.equal(f.runtime.runtime, 'traex');
    assert.equal(f.runtime.held, false);
  });

  it('recognizes provider usage-window errors without exposing them to the chat', async t => {
    const f = fixture(t);
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1],
      error: "You've hit your 5-hour limit · resets 10pm (Asia/Shanghai)" }), true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.replies.length, 0);
    assert.equal(f.ownerNotices.length, 1);
  });

  it('recognizes Trae code 3003 errors as recoverable without exposing them to the chat', async t => {
    const f = fixture(t);
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1],
      error: 'Model Request failed. Please try again later. (3003)' }), true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.replies.length, 0);
    assert.equal(f.ownerNotices.length, 1);
  });

  it('keeps admission held if the primary cannot restart', async t => {
    const f = fixture(t, { returnFails: true });
    await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' });
    const returning = f.policy.returnToPrimary(f.policy.backupWindow);
    f.finish(); await returning;
    assert.equal(f.runtime.held, true);
    assert.equal(f.replies.length, 0);
    assert.match(f.ownerNotices.at(-1), /恢复失败/);
    f.policy.onRuntimeSelected('pi');
    assert.equal(f.runtime.held, false);
    assert.equal(f.policy.backupWindow, null);
  });

  it('does not enqueue a second return while accepted work is draining', async t => {
    const f = fixture(t);
    await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' });
    const window = f.policy.backupWindow;
    const returning = f.policy.returnToPrimary(window);
    await f.policy.returnToPrimary(window);
    assert.equal(f.calls.length, 2);
    f.finish(); await returning;
    assert.equal(f.runtime.held, false);
  });

  it('rejects non-retryable HTTP errors even when their message mentions an upstream timeout', async t => {
    const f = fixture(t);
    for (const status of [400, 401, 403, 404, 422]) {
      assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1],
        error: Object.assign(new Error('upstream request timeout'), { status }) }), false);
    }
    assert.equal(f.calls.length, 0);
  });

  it('does not override a manual runtime or model change', async t => {
    const f = fixture(t);
    await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' });
    f.runtime.revision += 1;
    await f.policy.returnToPrimary(f.policy.backupWindow);
    assert.equal(f.calls.length, 1);
    assert.equal(f.policy.backupWindow, null);
  });

  it('allows a zero return interval for legacy sticky fallback', async t => {
    const f = fixture(t, { fallbackReturnAfterMs: 0 });
    await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' });
    assert.equal(f.timer(), null);
  });

  it('does not recursively fallback or retry tool errors, denied credentials, cancellation or business failures', async t => {
    const f = fixture(t);
    for (const error of ['tool failed', 'permission denied', 'cancelled', 'business error', 'invalid parameters']) {
      assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error }), false);
    }
    assert.equal(f.calls.length, 0);
    await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' });
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' }), false);
    assert.equal(f.calls.length, 1);
  });

  it('retries the failed input even when fallback notice delivery fails', async t => {
    const f = fixture(t, { noticeFails: true, fallbackReturnAfterMs: 250 });
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'timeout' }), true);
    assert.equal(f.delivered.length, 1);
    assert.equal(f.timer().ms, 250);
  });

  it('keeps a recoverable backup failure out of the user conversation', async t => {
    const f = fixture(t);
    f.runtime.runtime = 'pi';
    assert.equal(await f.policy.onTurnFailed({ inboundSeqs: [1], error: 'quota exceeded' }), false);
    assert.equal(f.replies.length, 0);
    assert.equal(f.ownerNotices.length, 1);
    assert.match(f.ownerNotices[0], /quota exceeded/);
  });
});

describe('owner choice without a backup', () => {
  function makePolicy({ config = { initialModel: 'claude:' }, options = ['claude', 'codex', 'pi'], switchCard = null } = {}) {
    const transitions = [];
    const ownerNotices = [];
    const replies = [];
    const agentRuntime = {
      runtime: 'claude',
      async transition(request) {
        transitions.push(request);
        this.runtime = request.runtime;
        return { ok: true, runtimeChanged: true, runtime: request.runtime, model: '' };
      },
      submit() { return { accepted: true }; },
    };
    const policy = new FailurePolicy({
      config,
      store: {
        getCognitionState: () => ({ runtime: agentRuntime.runtime }),
        inboundBySeq: (seq) => chatEvent({ seq, messageId: `om_failed_${seq}23456`, chatId: 'oc_chat123456',
          conversationKey: 'profile:tenant:oc_chat123456:main', mentions: [] }),
      },
      actions: {
        async replyToEvent(event, text) { replies.push(text); return { ok: true }; },
        async notifyOwnerForEvent(event, text, purpose, options) { ownerNotices.push({ text, purpose, options }); return { ok: true }; },
      },
      logger: createLogger('error', { test: 'owner-choice' }),
      runtime: agentRuntime,
      recordActivity() { return true; },
      switchOptions: () => options,
      switchCard,
    });
    return { policy, agentRuntime, transitions, ownerNotices, replies };
  }
  const LIMIT = "You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM.";

  it('switches nowhere unless a backup is configured, and tells the owner how to switch, once', async () => {
    const switchCard = async () => ({ header: { title: { tag: 'plain_text', content: 'Runtime 与模型' } } });
    const { policy, transitions, ownerNotices, replies } = makePolicy({ switchCard });
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: LIMIT }), false);
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [2], error: LIMIT }), false);
    assert.deepEqual(transitions, [], 'no automatic switch, to codex or anywhere');
    assert.deepEqual(replies, [], 'the sender is not told');
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /^Runtime 处理失败，未向原用户暴露异常。claude 恢复前，后续失败不再逐条通知。\n/);
    assert.match(ownerNotices[0].text, /\n要换用其他 Runtime，发 \/runtime <名称>（可选：codex、pi）；只换模型发 \/model <名称>。$/);
    assert.equal(ownerNotices[0].options.card, switchCard, 'the Runtime and model card follows where it can');
  });

  it('leaves an unconfigured claude, which used to go to codex on any failure, where it is', async () => {
    const { policy, transitions, replies, ownerNotices } = makePolicy({ config: {} });
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: 'Claude API exploded' }), false);
    assert.deepEqual(transitions, []);
    assert.equal(replies.length, 1, 'the failure notice any runtime sends');
    assert.deepEqual(ownerNotices, []);
  });

  it('names as choices only the runtimes not known to be down', async () => {
    // The configured backup failing too: neither it nor the primary it
    // stands in for is a choice.
    const backed = makePolicy({ config: { initialModel: 'claude:', fallbackRuntime: 'codex', fallbackReturnAfterMs: 0 } });
    assert.equal(await backed.policy.onTurnFailed({ inboundSeqs: [1], error: LIMIT }), true);
    assert.equal(backed.agentRuntime.runtime, 'codex');
    assert.equal(await backed.policy.onTurnFailed({ inboundSeqs: [2], error: 'quota exceeded' }), false);
    assert.match(backed.ownerNotices.at(-1).text, /^Runtime 处理失败，未向原用户暴露异常。codex 恢复前/);
    assert.match(backed.ownerNotices.at(-1).text, /（可选：pi）/);
    assert.equal(backed.ownerNotices.at(-1).options, undefined, 'no card without a builder');
    // One the owner was told about.
    const told = makePolicy();
    told.policy.runtimeFailureMutes.set('pi', { summary: 'quota exceeded', atMs: 0 });
    await told.policy.onTurnFailed({ inboundSeqs: [1], error: LIMIT });
    assert.match(told.ownerNotices[0].text, /（可选：codex）/);
    // Nothing else installed, or no list: only the model can change.
    for (const options of [['claude'], () => { throw new Error('probe failed'); }]) {
      const alone = makePolicy({ options });
      alone.policy.switchOptions = typeof options === 'function' ? options : () => options;
      await alone.policy.onTurnFailed({ inboundSeqs: [1], error: LIMIT });
      assert.match(alone.ownerNotices[0].text, /\n要换模型，发 \/model <名称>。$/);
    }
  });
});

describe('failure notice mute', () => {
  function makePolicy(inboundRows, { mentionTarget } = {}) {
    const replies = [];
    const activities = [];
    const policy = new FailurePolicy({
      config: {},
      mentionTarget,
      store: {
        getCognitionState: () => ({ runtime: 'codex' }),
        inboundBySeq: (seq) => inboundRows[seq] ?? null,
      },
      actions: {
        async replyToEvent(event, text) { replies.push({ messageId: event.messageId, text }); return { ok: true }; },
      },
      logger: createLogger('error', { test: 'failure-mute' }),
      runtime: {},
      recordActivity(kind, fields) { activities.push({ kind, ...fields }); return true; },
    });
    return { policy, replies, activities };
  }

  const inbound = (seq, overrides = {}) => chatEvent({
    seq,
    messageId: `om_failed_${seq}`,
    chatId: 'oc_chat123456',
    threadId: null,
    conversationKey: 'profile:tenant:oc_chat123456:main',
    mentions: [],
    ...overrides,
  });

  it('notifies a conversation once and mutes every later failure there', async () => {
    const { policy, replies, activities } = makePolicy({ 1: inbound(1), 2: inbound(2), 3: inbound(3) });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    await policy.notifyTurnFailure({ inboundSeqs: [2], error: 'model exploded' });
    await policy.notifyTurnFailure({ inboundSeqs: [3], error: 'quota exceeded' });
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /处理异常/);
    const notices = activities.filter((entry) => entry.kind === 'agent.failure_notice');
    assert.deepEqual(notices.map((entry) => entry.status), ['NOTIFYING', 'MUTED', 'MUTED']);
  });

  it('stays muted however long the failure lasts', async () => {
    const { policy, replies } = makePolicy({ 1: inbound(1), 2: inbound(2) });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    const key = inbound(1).chatId;
    const mute = policy.failureNoticeMutes.get(key);
    policy.failureNoticeMutes.set(key, { ...mute, atMs: mute.atMs - 24 * 60 * 60 * 1_000 });
    await policy.notifyTurnFailure({ inboundSeqs: [2], error: 'model exploded' });
    assert.equal(replies.length, 1);
  });

  it('always notifies when a later failed message mentions the bot', async () => {
    const rows = {
      1: inbound(1),
      2: inbound(2, { mentions: [{ key: '@_user_1', name: 'Alpha', id: 'ou_bot123456' }] }),
    };
    const mentionTarget = (row) => mentionTargetOf(row.mentions, 'ou_bot123456');
    const { policy, replies } = makePolicy(rows, { mentionTarget });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    await policy.notifyTurnFailure({ inboundSeqs: [2], error: 'model exploded' });
    assert.equal(replies.length, 2);
  });

  it('treats threads of the same group as one chat', async () => {
    const threaded = inbound(2, { threadId: 'omt_thread1234', conversationKey: 'profile:tenant:oc_chat123456:omt_thread1234' });
    const { policy, replies } = makePolicy({ 1: inbound(1), 2: threaded });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    await policy.notifyTurnFailure({ inboundSeqs: [2], error: 'model exploded' });
    assert.equal(replies.length, 1);
  });

  it('still notifies a different conversation once', async () => {
    const other = inbound(2, { chatId: 'oc_other', conversationKey: 'profile:tenant:oc_other:main' });
    const { policy, replies } = makePolicy({ 1: inbound(1), 2: other });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    await policy.notifyTurnFailure({ inboundSeqs: [2], error: 'model exploded' });
    assert.equal(replies.length, 2);
  });

  it('clears every mute when any turn succeeds', async () => {
    const other = inbound(2, { chatId: 'oc_other', conversationKey: 'profile:tenant:oc_other:main' });
    const { policy, replies } = makePolicy({ 1: inbound(1), 2: other, 3: inbound(3) });
    await policy.notifyTurnFailure({ inboundSeqs: [1], error: 'model exploded' });
    // Recovery seen in another conversation: the runtime works again.
    policy.onTurnSucceeded({ inboundSeqs: [2] });
    assert.equal(policy.failureNoticeMutes.size, 0);
    await policy.notifyTurnFailure({ inboundSeqs: [3], error: 'model exploded' });
    assert.equal(replies.length, 2);
  });
});
describe('a provider failure that arrives as text', () => {
  // pi wraps the provider message into `new Error('pi stop: error: ' + text)`,
  // so the status survives only inside the string. This is the 429 from the
  // report: TPM rate limit, provider request id, JSON envelope.
  const RATE_LIMIT = 'pi stop: error: 429: {"code":"<provider-code>","message":"TPM (Tokens Per Minute) limit of the model <model-id> is exceeded. Please try again later Request id: <request-id>","param":"","type":"TooManyRequests"}';

  function makePolicy() {
    const replies = [];
    const ownerNotices = [];
    const activities = [];
    const inboundRows = {
      1: {
        seq: 1,
        messageId: 'om_failed_123456',
        chatId: 'oc_chat123456',
        threadId: null,
        conversationKey: 'profile:tenant:oc_chat123456:main',
        senderId: 'ou_sender123456',
        content: '帮我看下这个',
        createTimeMs: Date.UTC(2026, 7, 7, 10, 0),
        mentions: [],
      },
    };
    const policy = new FailurePolicy({
      config: {},
      store: {
        getCognitionState: () => ({ runtime: 'codex' }),
        inboundBySeq: (seq) => inboundRows[seq] ? chatEvent(inboundRows[seq]) : null,
      },
      actions: {
        async replyToEvent(event, text) { replies.push({ messageId: event.messageId, text }); return { ok: true }; },
        async notifyOwnerForEvent(event, text) { ownerNotices.push({ messageId: event.messageId, text }); return { ok: true }; },
      },
      logger: createLogger('error', { test: 'text-carried-status' }),
      runtime: { runtime: 'codex' },
      recordActivity(kind, fields) { activities.push({ kind, ...fields }); return true; },
    });
    return { policy, replies, ownerNotices, activities };
  }

  it('classifies the wrapped 429 as recoverable', () => {
    assert.deepEqual(classifyRuntimeFailure(new Error(RATE_LIMIT)), { blocked: false, recoverable: true });
    assert.deepEqual(classifyRuntimeFailure({ message: RATE_LIMIT }), { blocked: false, recoverable: true });
  });

  it('reads the status out of the text when the wording gives nothing away', () => {
    // No "rate limit", no "too many requests": only the status can classify this.
    const bare = 'pi stop: error: 429: {"message":"slow down"}';
    assert.deepEqual(classifyRuntimeFailure(new Error(bare)), { blocked: false, recoverable: true });
  });

  it('keeps the Trae 3003 wording recoverable alongside the rate-limit terms', () => {
    // #8793 taught the same alternation `3003`; extending it must not drop that.
    assert.deepEqual(classifyRuntimeFailure(new Error('Model Request failed. Please try again later. (3003)')),
      { blocked: false, recoverable: true });
    assert.deepEqual(classifyRuntimeFailure(new Error('upstream returned 429 TooManyRequests')),
      { blocked: false, recoverable: true });
    assert.deepEqual(classifyRuntimeFailure(new Error('TPM limit reached for this model')),
      { blocked: false, recoverable: true });
  });

  it('reports it to the owner without replying to the conversation', async () => {
    const { policy, replies, ownerNotices } = makePolicy();
    assert.equal(await policy.onTurnFailed({ inboundSeqs: [1], error: new Error(RATE_LIMIT) }), false);
    assert.equal(replies.length, 0);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].text, /TPM/);
  });

  it('keeps provider text out of the notice a conversation receives', async () => {
    const { policy, replies } = makePolicy();
    await policy.onTurnFailed({
      inboundSeqs: [1],
      error: new Error('business error: model <model-id> failed, request <request-id>'),
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /处理异常/);
    assert.doesNotMatch(replies[0].text, /<model-id>|<request-id>|business error/);
  });
});
