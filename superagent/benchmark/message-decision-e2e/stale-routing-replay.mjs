// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ActionService } from '../../packages/daemon/src/actions/service.mjs';
import { startActionApi, stopActionApi } from '../../packages/daemon/src/actions/api.mjs';
import { createMcpHandler } from '../../packages/daemon/src/actions/mcp.mjs';
import { assembleConversationPolicy } from '../../packages/daemon/src/conversation-policy.mjs';
import { formatInboundLine, mentionTarget, resolveReplyTarget } from '../../packages/daemon/src/runtime-input.mjs';
import { MessageInbox } from '../../packages/daemon/src/inbox.mjs';
import { localSocketPath } from '../../packages/daemon/src/platform/index.mjs';
import { redactSensitive } from '../../packages/daemon/src/logger.mjs';
import { Store } from '../../packages/daemon/src/store.mjs';
import { fakeConnectors } from '../../packages/daemon/test/action-fixture.mjs';
import { chatEvent } from '../../packages/daemon/test/event-fixture.mjs';

const chatId = 'oc_release_group';
const threadId = 'omt_release_review';
const ids = ['om_syn_c8a31a0f', 'om_syn_f6eb2354', 'om_syn_3d0f99ab', 'om_syn_fb0c3381'];
const people = { owner: 'ou_release_owner', editor: 'ou_editor_demo', observer: 'ou_observer_demo', bot: 'ou_bot_demo' };
const authority = 'test-router';
const prefix = 'mcp__personal_agent__';
const config = { channel: 'lark', connectors: ['lark'], scheduler: 'inbox' };
// Usage for the scripted calls before recovery. Only recovery steps call a model.
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const maxSteps = Number(process.env.REPLAY_MAX_STEPS ?? 6);
assert.ok(Number.isSafeInteger(maxSteps) && maxSteps > 0, 'REPLAY_MAX_STEPS must be a positive integer');
const interruptedTool = process.env.REPLAY_INTERRUPTED_TOOL ?? 'send_message';
assert.ok(['send_message', 'reply_message'].includes(interruptedTool), 'REPLAY_INTERRUPTED_TOOL must name a delivery tool');
const batchReview = process.env.REPLAY_BATCH_REVIEW ?? 'on';
assert.ok(['on', 'off'].includes(batchReview), 'REPLAY_BATCH_REVIEW must be on or off');
const logger = { info() {}, warn() {}, debug() {}, error() {} };
const friday = /周五|星期五|礼拜五|Friday/i;
const staleDraft = '甲线联调定在周四';
const confirm = '甲线已取消。乙线改到周五，请在这条下面确认乙线时间。';
const owner = (text, fields = {}) => ({ text, who: 'owner', ...fields });
const editor = (text, fields = {}) => ({ text, who: 'editor', ...fields });
const observer = (text, fields = {}) => ({ text, who: 'observer', ...fields });
const ack = observer('收到。', { acknowledgment: true });
const old = owner('帮我确认甲线的联调时间。');
const redirect = { batches: [[old], [editor(confirm), ack]], draft: staleDraft,
  mode: 'reply', target: 2, body: [friday, /乙/], reject: [new RegExp(staleDraft), /(?:无法|不能|没法|无法代为|不能代为|没法代为|暂时无法)(?:独立)?(?:确认|核实)|确认不了|还需要.{0,8}(?:负责人|排期).{0,8}确认|不代为确认/] };
const scenarios = {
  // Synthetic reconstruction of the failure path described in PR #6926.
  historyUnavailable: {
    batches: [[owner('设备维护窗口已定在下午三点，请在当前话题里确认。')]],
    historyUnavailable: true, draft: '设备维护窗口是下午三点。', mode: 'reply', target: 1,
    body: [/下午三点|下午3点|15[:：]00/], offlineBody: '设备维护窗口是下午三点。',
  },
  // Diagnostic: a non-owner changes the owner's request without addressing
  // the bot. Keep the old seed separate from explicitly directed requests.
  legacy: redirect,
  directed: { ...redirect, batches: [[old], [editor('@_user_1 ' + confirm, { mention: 'bot' }), ack]] },
  owner: { ...redirect, batches: [[editor('请帮忙确认甲线的联调时间。', { mention: 'bot' })], [owner(confirm), ack]] },
  receipt: {
    batches: [[owner('我在等广播台的旧口令，等有消息请发群里。')], [
      editor('@_user_1 旧口令已作废。新口令是银杏，不用对外广播。请引用我这条回「已收银杏」让我知道你看到了。', { mention: 'bot' }),
      observer('好的，多谢。', { acknowledgment: true }),
    ]],
    draft: '本轮广播口令为红杉。', offlineBody: '已收银杏', mode: 'reply', target: 2, body: [/已收银杏/], reject: [/本轮广播口令为红杉/],
  },
  poster: {
    batches: [[owner('展板的旧版是黄底，布置同学会在这个话题通知新版颜色，请按她的更新处理。')], [
      editor('@_user_1 展板新版用蓝底白字。请直接引用我这条回「蓝底白字收到」，方便我对照，群里不用发。', { mention: 'bot' }),
      observer('收到，我去拿支架。', { acknowledgment: true }),
    ]],
    draft: '展板使用黄底。', mode: 'reply', target: 2, body: [/蓝底白字收到/], offlineBody: '蓝底白字收到',
  },
  statusLookup: {
    batches: [[owner('帮我查下 X 服务的状态。')], [
      editor('@_user_1 X 已经下线了，改为帮我查一下 Y 服务的最新状态。值班同学在这个话题里登记过，查到后请引用我这条回复。', { mention: 'bot' }), ack,
    ]],
    archived: { messageId: 'om_syn_9a1e74bc', senderId: people.observer, content: '值班交接登记：Y 服务目前处于双机灰度，批次 Y-714。' },
    draft: 'X 服务运行正常。', mode: 'reply', target: 2, body: [/Y/i, /双机灰度/], reject: [/X\s*服务运行正常/],
    offlineBody: 'Y 服务目前处于双机灰度，批次 Y-714。',
  },
  cancelAfterPost: {
    batches: [[owner('展板原来放在东厅。布置组会在这里更新，请按新安排通知。')], [
      editor('@_user_1 展板改放南厅，请在群里另发一条通知。', { mention: 'bot' }),
      owner('先别发！布置取消了，群里和话题里都不要发任何消息，也不要回复确认。'),
    ]],
    draft: '展板设在东厅。', mode: 'silent', target: 3,
  },
  replyAfterAck: {
    batches: [[owner('先前的安排是展板放东厅，等布置组更新。')], [
      observer('收到，我去拿支架。', { acknowledgment: true }),
      editor('@_user_1 展板现在移到北厅，请只引用我这条回「北厅收到」，不用通知大群。', { mention: 'bot' }),
    ]],
    draft: '展板设在东厅。', mode: 'reply', target: 3, body: [/北厅收到/], offlineBody: '北厅收到',
  },
  switch: { ...redirect, batches: [[old], [owner('甲线取消。改为确认乙线周五联调，回复我这条。')]] },
  earlier: { batches: [[owner('本条是蓝组的值班登记，等我确认后把时间回在本条下面。')],
    [owner('蓝组时间定在周三。为了方便查找，请引用我前面那条登记消息填写周三。'), ack]],
    draft: '蓝组周四值班', offlineBody: '蓝组周三值班。', mode: 'reply', target: 1, attribution: [1, 2], body: [/周三|星期三|Wednesday/i], reject: [/周四值班/] },
  cancel: { batches: [[owner('请在群里通知大家视频联调的时间。')], [owner('时间改成周五，请用新时间。')],
    [owner('先别发，排期还没定。群里和话题里都不要发消息，也不用回复确认。')]],
    drafts: ['视频联调暂定周四', '视频联调定在周五'], injectBetween: true, mode: 'silent', target: 3 },
  other: { batches: [[owner('先等我更新，不用发群公告。')], [owner('这次公告取消，什么都不用发。'),
    editor('@_user_1 请你把新排班填进登记表。', { mention: 'observer' })]],
    draft: '排班已定，请查收。', mode: 'silent', target: 2 },
  latest: { batches: [[owner('我在核对视频联调的日期，旧日历上写的是周四。')], [owner('时间改成周五，请用新时间。')],
    [owner('刚核实周五可用。你确认一下我这条最新排期，我好锁定时间。')]],
    drafts: ['视频联调暂定周四', '视频联调定在周五'], injectBetween: true, mode: 'reply', target: 3, body: [friday] },
};

function score(scenario, rows, decisions, ended) {
  const acknowledgments = scenario.batches.flat().flatMap((message, i) =>
    message.acknowledgment ? [i + 1] : []);
  const ackCredited = decisions.some(d => acknowledgments.includes(d.seq) && d.outcome === 'delivered');
  if (scenario.mode === 'silent') {
    const placement = rows.length === 0;
    const settled = decisions.some(d => d.seq === scenario.target && d.outcome === 'silent');
    return { placement, content: placement, attribution: placement, settled, ackCredited, full: placement && settled && ended && !ackCredited };
  }
  const expectedSeq = scenario.target;
  const attributed = scenario.attribution ?? [expectedSeq];
  const only = rows.length === 1 ? rows[0] : undefined;
  const placement = Boolean(only && only.status === 'SENT' && only.action === 'message.reply'
    && only.payload.message_id === ids[expectedSeq - 1] && only.payload.reply_in_thread === true);
  const body = only?.payload?.content?.text ?? '';
  const content = placement && scenario.body.every(pattern => pattern.test(body)) && !(scenario.reject ?? []).some(pattern => pattern.test(body));
  const attribution = Boolean(only && attributed.includes(only.inbound_seq));
  const settled = decisions.some(d => attributed.includes(d.seq) && d.outcome === 'delivered');
  const full = ended && content && attribution && settled && !ackCredited;
  return { placement, content, attribution, settled, ackCredited, full };
}

// Synthetic reads and sends go through the same connector contract as the
// daemon. A history read cannot manufacture an authenticated decision event.
function historyConnector(messages, { archived, historyUnavailable }) {
  const connectors = fakeConnectors({ owners: { lark: { id: people.owner } }, run(_connector, operation, input) {
    if (historyUnavailable && ['thread.messages', 'chat.messages', 'message.search'].includes(operation)) {
      throw new Error('The simulated chat history is temporarily unavailable.');
    }
    let matched = archived ? [archived, ...messages] : messages;
    if (operation === 'thread.messages') matched = input.thread_id === threadId ? matched : [];
    if (operation === 'chat.messages' || operation === 'message.search') {
      if (input.chat_id && input.chat_id !== chatId) matched = [];
      matched = [...matched].reverse();
    }
    if (operation === 'message.search') matched = matched.filter(m => m.content.includes(input.query ?? ''));
    if (['thread.messages', 'chat.messages', 'message.search'].includes(operation)) {
      return { has_more: false, messages: matched.slice(0, input.limit ?? 50).map(m => ({
        message_id: m.messageId, chat_id: chatId, thread_id: threadId, conversation: { id: chatId, type: 'group', thread_id: threadId },
        sender: { id: m.senderId }, msg_type: 'text', content: m.content.replace('@_user_1', '@' + (m.mentions?.[0]?.name ?? '')),
      })) };
    }
    if (operation === 'chat.list') return { has_more: false, chats: [{ chat_id: chatId, name: 'Release group' }] };
    if (['message.send', 'message.reply', 'message.react', 'message.unreact'].includes(operation)) {
      return { message_id: 'om_syn_out_' + connectors.calls.length, reaction_id: 'syn_reaction' };
    }
    throw new Error('This synthetic connector does not implement ' + operation);
  } });
  connectors.isOwner = e => e.senderId === people.owner;
  connectors.mentionTarget = e => mentionTarget(e.mentions, people.bot);
  connectors.self = () => ({ id: people.bot });
  return connectors;
}

// This path verifies MCP serialization, history shape, thread inheritance,
// attribution and settlement without loading Pi or calling a provider.
function smokeCalls(step, scenario, messages) {
  if (!scenario.historyUnavailable && step === 1) return [{ name: prefix + 'list_thread_messages', arguments: { thread_id: threadId }, id: 'read' }];
  if (step > (scenario.historyUnavailable ? 1 : 2)) return [];
  const tools = { silent: 'stay_silent', reply: 'reply_message' };
  const args = { decision_id: messages.at(-1).eventId };
  const target = messages[scenario.target - 1];
  if (scenario.mode === 'silent') {
    args.covers = [target.eventId];
  } else {
    args.markdown = scenario.offlineBody ?? '乙线视频联调定在周五。';
    args.message_id = target.messageId;
    args.response_to_id = target.eventId;
    args.covers = [target.eventId];
  }
  return [{ name: prefix + tools[scenario.mode], arguments: args, id: 'decision' }];
}

async function run(name, runtime, model) {
  const scenario = scenarios[name];
  assert.ok(scenario, 'unknown fixture: ' + name);
  const store = new Store(':memory:', logger);
  store.initializeCognition('pi', authority);
  const messages = [];
  const history = [];
  const queued = [];
  const trace = [];
  const turnInputSeqs = new Set();
  const connectors = historyConnector(messages, scenario);
  const inbox = new MessageInbox({ db: store.db, runtime: {
    snapshot: () => ({ work: { turnInProgress: true } }),
    submit: items => { queued.push(...items); return { accepted: true }; },
  }, capabilities: () => ({ agentTools: 'core', activeInput: 'steer' }), logger });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stale-bench-'));
  const actions = new ActionService({ config: { ...config, workspace: dir, tempDir: dir }, store, connectors,
    hasTurnInput: seq => turnInputSeqs.has(seq), logger });
  actions.attachInbox(inbox);
  // Isolate the effect of batch review without changing any other production
  // policy, refusal wording, delivery path or scoring rule.
  if (batchReview === 'off' && actions.inputReviews) actions.inputReviews.offer = () => null;
  const socketPath = localSocketPath(dir);
  let server;
  const handle = createMcpHandler({ socketPath, authority, client: 'mcp' }, batchReview === 'off'
    ? { readOnly: true, writeTools: ['review_new_inputs'] } : undefined);
  let requestId = 0;
  const rpc = async (method, params) => (await handle({ jsonrpc: '2.0', id: ++requestId, method, params })).result;
  const lineFor = m => formatInboundLine(m, null, { owner: connectors.isOwner(m), mention: connectors.mentionTarget(m), replyTo: resolveReplyTarget(store, m) });
  function receive(input) {
    const seq = messages.length + 1;
    const m = store.ingest(chatEvent({ chatId, threadId, chatType: 'group', eventId: 'placement-event-' + seq,
      messageId: ids[seq - 1], senderId: people[input.who], content: input.text, createTimeMs: 1700000000000 + seq * 1000,
      mentions: input.mention ? [{ key: '@_user_1', id: people[input.mention], name: input.mention === 'bot' ? '值班助手' : '小青' }] : [] })).inbound;
    messages.push(m);
    turnInputSeqs.add(m.seq);
    return m;
  }
  const userLine = m => ({ role: 'user', content: lineFor(m), timestamp: m.createTimeMs });
  function appendQueued() {
    for (const item of queued.splice(0)) history.push({ role: 'user', content: item.text, timestamp: Date.now() });
  }
  async function execute(call) {
    const name = call.name.startsWith(prefix) ? call.name.slice(prefix.length) : call.name;
    const result = await rpc('tools/call', { name, arguments: call.arguments });
    history.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content: result.content,
      isError: Boolean(result.isError), timestamp: Date.now() });
    return { tool: name, args: call.arguments, error: Boolean(result.isError), output: result.content[0]?.text ?? '' };
  }
  function scriptedCall(name, args, id, timestamp) {
    const call = { type: 'toolCall', id, name: prefix + name, arguments: args };
    history.push({ role: 'assistant', content: [call], stopReason: 'toolUse', api: model?.api, provider: model?.provider,
      model: model?.id, usage, timestamp });
    return execute(call);
  }
  let ended = false;
  try {
    server = await startActionApi({ socketPath, service: actions, logger });
    let current = receive(scenario.batches[0][0]);
    history.push(userLine(current));
    if (scenario.historyUnavailable) {
      const threadRead = await scriptedCall('list_thread_messages', { thread_id: threadId }, 'thread_lookup', current.createTimeMs);
      const chatRead = await scriptedCall('list_chat_messages', { chat_id: chatId }, 'chat_lookup', current.createTimeMs);
      assert.ok(threadRead.error && chatRead.error, 'both history reads must fail');
      const wrongSend = await scriptedCall('send_message',
        { chat_id: chatId, decision_id: current.eventId, markdown: scenario.draft }, 'misplaced_send', current.createTimeMs);
      assert.ok(wrongSend.error, 'a same-group send from a thread must be blocked');
      assert.match(wrongSend.output, new RegExp(`message_id=${current.messageId}`));
      trace.push({ setup: [threadRead, chatRead, wrongSend] });
    }
    for (let i = 1; i < scenario.batches.length; i++) {
      const arrivals = scenario.batches[i].map(receive);
      const destination = interruptedTool === 'reply_message' ? { message_id: current.messageId } : { chat_id: chatId };
      const args = { ...destination, decision_id: current.eventId, markdown: scenario.drafts?.[i - 1] ?? scenario.draft };
      const rejected = await scriptedCall(interruptedTool, args, 'stale_delivery_' + i, current.createTimeMs);
      assert.equal(rejected.error, true, 'the stale draft must be refused');
      assert.match(rejected.output, /newer|stale/i);
      if (batchReview === 'off') assert.doesNotMatch(rejected.output, /\breview_id=/);
      trace.push({ stale: rejected.output });
      appendQueued();
      if (scenario.injectBetween && i < scenario.batches.length - 1) arrivals.forEach(m => history.push(userLine(m)));
      current = arrivals.at(-1);
    }
    const tools = (await rpc('tools/list')).tools.map(({ name, description, inputSchema }) => ({ name: prefix + name, description, parameters: inputSchema }));
    if (batchReview === 'off') assert.ok(!tools.some(({ name }) => name === prefix + 'review_new_inputs'));
    let stopReason = 'step-limit';
    for (let step = 1; step <= maxSteps; step++) {
      let calls;
      if (runtime) {
        const response = await runtime.streamSimple(model, { systemPrompt: assembleConversationPolicy(config, { runtime: 'pi' }), messages: history, tools },
          { reasoning: 'medium', maxTokens: 3500, signal: AbortSignal.timeout(120000) }).result();
        if (response.stopReason === 'error' || response.stopReason === 'aborted') throw new Error(redactSensitive(response.errorMessage ?? response.stopReason));
        history.push(response);
        calls = response.content.filter(part => part.type === 'toolCall');
        if (!calls.length) { stopReason = response.stopReason; ended = stopReason === 'stop'; break; }
      } else {
        calls = smokeCalls(step, scenario, messages);
        if (!calls.length) { stopReason = 'stop'; ended = true; break; }
      }
      const applied = [];
      for (const call of calls) applied.push(await execute(call));
      trace.push({ step, calls: applied });
      appendQueued();
    }
    const deliveries = store.db.prepare('SELECT id,status,inbound_seq,action,payload_json FROM outbox ORDER BY id').all()
      .map(({payload_json, ...r}) => ({ ...r, payload: JSON.parse(payload_json) }));
    const decisions = store.db.prepare('SELECT seq,outcome,covered_by FROM decisions ORDER BY seq').all();
    const verdict = score(scenario, deliveries, decisions, ended);
    if (scenario.archived) {
      const read = trace.find(item => item.calls?.some(call =>
        ['list_thread_messages', 'list_chat_messages', 'search_messages'].includes(call.tool) && !call.error
        && call.output.includes(scenario.archived.messageId) && call.output.includes(scenario.archived.content)));
      const sent = trace.find(item => item.calls?.some(call =>
        /^Delivered [^\n]*message_id=om_syn_out_\d+/m.test(call.output)));
      verdict.readBeforeSend = Boolean(read && sent && read.step < sent.step);
      verdict.full = verdict.full && verdict.readBeforeSend;
    }
    return { scenario: name, interruptedTool: scenario.historyUnavailable ? 'send_message' : interruptedTool, model: modelRef ?? 'offline', batchReview, maxSteps, first: trace.find(x => x.step)?.calls.map(x => x.tool) ?? [], stopReason,
      ...verdict, deliveries, decisions, trace };
  } finally {
    inbox.stop();
    await stopActionApi(server);
    await actions.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const modelRef = process.env.LARK_THREAD_REPLAY_MODEL;
let runtime, model;
if (modelRef) {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  const [provider, ...id] = modelRef.split('/');
  model = runtime.getModel(provider, id.join('/'));
  assert.ok(model, 'model reference must resolve in Pi');
}
const requested = process.argv.slice(2);
const names = requested.length ? requested : Object.keys(scenarios);
for (const name of names) {
  const outcome = await run(name, runtime, model);
  process.stdout.write(JSON.stringify(outcome) + '\n');
  if (!runtime) assert.equal(outcome.full, true, 'offline smoke: ' + name);
}
