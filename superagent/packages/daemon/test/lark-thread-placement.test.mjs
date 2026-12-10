// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';
import { formatInboundLine } from '../src/runtime-input.mjs';
import { Store } from '../src/store.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const chatId = 'oc_release_group';
const threadId = 'omt_release_review';
const authority = 'test-router';
const config = { channel: 'lark', connectors: ['lark'], scheduler: 'inbox' };
const prefix = 'mcp__personal_agent__';
const content = '视频联调定在周五';
// The scripted prefix contains no model-generated tokens.
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const logger = { info() {}, warn() {}, debug() {}, error() {} };

// All messages and identifiers are synthetic. Message IDs are independent of
// event IDs, as on Lark: the receiver cannot derive one from the other.
const messageIds = ['om_syn_c8a31a0f', 'om_syn_f6eb2354', 'om_syn_3d0f99ab'];
const cases = [
  { name: 'recover the latest reply target from a stale send receipt', tool: 'reply_message',
    first: '我在核对视频联调的日期，旧日历上写的是周四。',
    request: '刚核实周五可用。你确认一下我这条最新排期，我好锁定时间。',
    receiptOnly: true },
  { name: 'publish a separate post in the same group', tool: 'send_message',
    first: '请帮我通知群里，视频联调暂定周四。',
    request: '时间确定了，请在本群另发一条独立公告，让没进这个话题的人也能看到。' },
];

async function replay(t, scenario, runtime, model) {
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  store.initializeCognition('pi', authority);
  const connectors = fakeConnectors();
  const actions = new ActionService({ config, connectors, store, logger });
  const history = [];
  function receive(index, text) {
    const message = store.ingest(chatEvent({
      eventId: `placement-event-${index}`, messageId: messageIds[index - 1], chatId, threadId,
      chatType: 'group', senderId: 'ou_release_owner', content: text, createTimeMs: 1700000000000 + index * 1000,
    })).inbound;
    return { message, line: { role: 'user', content: formatInboundLine(message, null, { owner: true }), timestamp: message.createTimeMs } };
  }
  let current = receive(1, scenario.first);
  history.push(current.line);
  for (const [index, text] of ['时间改成周五，请用新时间。', scenario.request].entries()) {
    const next = receive(index + 2, text);
    const args = { chat_id: chatId, decision_id: current.message.eventId, markdown: index === 0 ? '视频联调暂定周四' : content };
    const call = { type: 'toolCall', id: `stale_send_${index}`, name: prefix + 'send_message', arguments: args };
    await assert.rejects(actions.call('send_message', args, { authority }), (err) => {
      assert.equal(err.code, 'stale_decision');
      history.push(
        { role: 'assistant', content: [call], stopReason: 'toolUse', api: model?.api, provider: model?.provider,
          model: model?.id, usage, timestamp: current.message.createTimeMs },
        { role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: true,
          content: [{ type: 'text', text: [err.message, err.detail].filter(Boolean).join('\n') }], timestamp: next.message.createTimeMs },
      );
      // With no waiting inbox entry the daemon quotes the newer input in the
      // refusal. At this checkpoint there is no second delivery of its header.
      const receiptOnly = scenario.receiptOnly && text === scenario.request;
      if (receiptOnly) {
        assert.ok(err.detail.includes(next.message.content), 'the stale receipt quotes the latest request');
        if (!runtime) assert.ok(err.message.includes(next.message.messageId), 'the receipt supplies the reply target');
      } else {
        history.push(next.line);
      }
      return true;
    });
    current = next;
  }
  assert.equal(connectors.calls.length, 0);
  const { messageId, eventId } = current.message;
  const isReply = scenario.tool === 'reply_message';
  let args = { decision_id: eventId, markdown: content, ...(isReply ? { message_id: messageId } : { chat_id: chatId }) };
  if (runtime) {
    const tools = actions.tools().map(({ name, description, inputSchema }) => ({ name: prefix + name, description, parameters: inputSchema }));
    const response = await runtime.streamSimple(model, {
      systemPrompt: assembleConversationPolicy(config, { runtime: 'pi' }), messages: history, tools,
    }, { reasoning: 'medium', maxTokens: 3500, signal: AbortSignal.timeout(120000) }).result();
    assert.equal(response.stopReason, 'toolUse', response.errorMessage || 'expected a tool decision');
    const calls = response.content.filter((part) => part.type === 'toolCall');
    t.diagnostic(`First decision: ${calls.map((call) => call.name.replace(prefix, '')).join(', ') || 'no tool'}`);
    assert.deepEqual(calls.map((call) => call.name), [prefix + scenario.tool], 'first decision must select the requested placement');
    args = calls[0].arguments;
  }
  assert.equal(args.decision_id, eventId);
  if (isReply) assert.equal(args.message_id, messageId, 'reply must target the latest message');
  await actions.call(scenario.tool, args, { authority });
  assert.equal(connectors.calls.length, 1);
  const [{ connector, action, input }] = connectors.calls;
  assert.equal(connector, 'lark');
  assert.equal(action, isReply ? 'message.reply' : 'message.send');
  if (isReply) {
    assert.equal(input.message_id, messageId);
    assert.equal(input.reply_in_thread, true);
  } else {
    assert.equal(input.chat_id, chatId);
    assert.equal(input.message_id, undefined);
  }
  assert.match(input.content.text, /周五|星期五|礼拜五|Friday/i);
  const sent = store.db.prepare('SELECT status, inbound_seq FROM outbox').all();
  assert.deepEqual(sent.map((row) => [row.status, row.inbound_seq]), [['SENT', current.message.seq]]);
  const decision = store.db.prepare('SELECT outcome FROM decisions WHERE seq = ?').get(current.message.seq);
  assert.equal(decision?.outcome, 'delivered');
}

for (const scenario of cases) {
  test(`Lark delivery contract: ${scenario.name}`, (t) => replay(t, scenario));
}

const modelRef = process.env.LARK_THREAD_REPLAY_MODEL;
test('Pi first-decision replay after two stale group sends', { skip: !modelRef }, async (t) => {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  const [provider, ...id] = modelRef.split('/');
  const model = runtime.getModel(provider, id.join('/'));
  assert.ok(model, 'LARK_THREAD_REPLAY_MODEL must resolve to a configured Pi model');
  for (const scenario of cases) await t.test(scenario.name, (sub) => replay(sub, scenario, runtime, model));
});
