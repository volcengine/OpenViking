// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { agentToolEnv, startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { createMcpHandler } from '../src/actions/mcp.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { LEGACY_CONSOLIDATED_TOOLS, TOOLS, toolDefinition } from '../src/actions/tools.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Onboarding } from '../src/onboarding.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { sanitizeRuntimeEnv } from '../src/runtime/child-env.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
import { routerToolHookOutput } from '../src/router-tool-hook.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { TimerConnector, TimerRepository } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const TOKEN = 'runtime-token';
const OWNER = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
const OTHER = { id: 'ou_other12345678', name: 'Bob' };

const LEGACY_RE = new RegExp(`\\b(?:${LEGACY_CONSOLIDATED_TOOLS.join('|')})\\b`, 'g');

function makeLogger() {
  const entries = [];
  const logger = {
    entries,
    debug() {},
    info(event, fields) { entries.push({ level: 'info', event, ...fields }); },
    warn(event, fields) { entries.push({ level: 'warn', event, ...fields }); },
    error(event, fields) { entries.push({ level: 'error', event, ...fields }); },
    child() { return logger; },
  };
  return logger;
}

function fakeExecutor() {
  const turns = [];
  return {
    turns,
    start({ task, authority }) {
      let finish;
      const turn = { task, authority, stopped: false };
      turn.done = new Promise((resolve) => { finish = resolve; });
      turn.finish = (result = { text: '' }) => finish(result);
      turns.push(turn);
      return { done: turn.done, stop: () => { turn.stopped = true; finish({ text: '', error: 'stopped' }); } };
    },
  };
}

function setup(t, {
  compactTools = true,
  connectors: connectorIds = ['lark'],
  larkMessageAccess = 'owner',
  scheduler = 'workers',
  withTimers = true,
  withTasks = true,
  taskWorkerChoice = false,
  run = null,
} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-tools-'));
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  const logger = makeLogger();
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  store.initializeCognition('codex', TOKEN);
  const owners = Object.fromEntries(connectorIds.map((id) => [id, OWNER]));
  const connectors = fakeConnectors({
    ids: connectorIds,
    owners,
    run: run ?? (async (_connector, action, input) => {
      if (action === 'chat.list') return { chats: [{ chat_id: 'oc_g1', name: 'Ops', chat_status: 'active' }], has_more: false };
      if (action === 'chat.members.list') return { members: [{ user_id: 'U1', name: 'Alice', is_bot: false, is_self: false, deleted: false }], has_more: false };
      if (action === 'chat.messages') return { messages: [{ message_id: 'om_h1', sender: { id: 'ou_a', name: 'Alice', type: 'user' }, text: 'hi' }], has_more: false };
      if (action === 'thread.messages') return { messages: [{ message_id: 'om_t1', sender: { id: 'ou_a', name: 'Alice', type: 'user' }, text: 'reply' }], has_more: false };
      if (action === 'message.search') return { messages: [{ message_id: 'om_s1', chat_id: 'oc_g1', sender: { id: 'ou_a', name: 'Alice', type: 'user' }, text: `match ${input.query ?? ''}` }], has_more: false };
      return { message_id: 'om_delivered123456' };
    }),
  });
  let nowMs = Date.parse('2026-12-22T08:00:00Z');
  const clock = () => nowMs;
  const setNow = (ms) => { nowMs = ms; };
  const timers = withTimers ? new TimerRepository(store.db) : null;
  let currentInput = null;
  let inbox = null;
  let tasks = null;
  let executor = null;
  if (withTasks && scheduler === 'workers') {
    inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
    executor = fakeExecutor();
    tasks = new TaskManager({
      db: store.db,
      config: { workspace, taskDir: path.join(directory, 'tasks') },
      executor,
      inbox,
      lineFor: (input) => `[chat=${input.chat_id} message_id=${input.message_id} event=${input.event_id}] ${input.content}`,
    });
  }
  const config = {
    workspace,
    tempDir: path.join(directory, 'tmp'),
    maxReplyChars: 1_000,
    channel: connectorIds[0],
    connectors: connectorIds,
    larkMessageAccess,
    scheduler,
    taskWorkerChoice,
    compactTools,
  };
  const service = new ActionService({
    config, store, connectors, timers, logger, clock,
    hasTurnInput: (seq) => seq === currentInput,
  });
  if (tasks) {
    service.attachTasks(tasks, {
      runtime: () => 'codex',
      supports: (rt) => rt === 'codex',
      available: () => true,
      taskChoice: () => taskWorkerChoice,
    });
  }
  if (inbox) service.attachInbox(inbox);
  t.after(() => {
    tasks?.shutdown();
    inbox?.stop();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const inbound = (fields = {}) => {
    const row = store.ingest(chatEvent({
      connector: connectorIds[0],
      chatType: 'group',
      chatId: 'oc_chat12345678',
      senderId: OWNER.id,
      senderName: 'Owner',
      ...fields,
    })).inbound;
    currentInput = row.seq;
    return row;
  };
  return { directory, config, store, connectors, timers, tasks, executor, service, logger, inbound, setNow, clock };
}

describe('MCP compact tools (Groups 2/3/4, OV_SUPERAGENT_COMPACT_TOOLS=1)', () => {
  it('switches tool surface cleanly between legacy (0) and compact (1), with no legacy aliases in compact mode', async (t) => {
    const legacy = setup(t, { compactTools: false, connectors: ['lark', 'slack'] });
    const compact = setup(t, { compactTools: true, connectors: ['lark', 'slack'] });

    const legacyNames = legacy.service.tools().map((tool) => tool.name);
    const compactNames = compact.service.tools().map((tool) => tool.name);

    // Net reduction: 13 -> 5 (12 legacy replaced by 4 compact; task_list and get_time kept).
    assert.equal(legacyNames.length - compactNames.length, 8);
    for (const oldName of LEGACY_CONSOLIDATED_TOOLS) {
      assert.ok(legacyNames.includes(oldName), `legacy mode must offer ${oldName}`);
      assert.ok(!compactNames.includes(oldName), `compact mode must hide ${oldName}`);
    }
    for (const newName of ['timer', 'task', 'chats', 'messages', 'task_list', 'get_time']) {
      assert.ok(compactNames.includes(newName), `compact mode must offer ${newName}`);
    }
    for (const newName of ['timer', 'task', 'chats', 'messages']) {
      assert.ok(!legacyNames.includes(newName), `legacy mode must hide ${newName}`);
    }

    // Zero stale legacy tool names anywhere in serialized Router tool definitions.
    const compactJson = JSON.stringify(compact.service.tools());
    assert.deepEqual(compactJson.match(LEGACY_RE) ?? [], []);

    // Strict no-alias rule: calling any legacy tool in compact mode fails with unknown_tool.
    for (const oldName of LEGACY_CONSOLIDATED_TOOLS) {
      await assert.rejects(
        () => compact.service.call(oldName, {}, { authority: TOKEN }),
        (err) => err.code === 'unknown_tool',
        `legacy tool ${oldName} must be rejected in compact mode`,
      );
    }
  });

  it('Group 2 (timer): supports create, list, cancel, finish (result_delivery & reason), enforces per-action rules and owner auth', async (t) => {
    const { service, timers, store, logger, inbound, setNow, clock } = setup(t, { compactTools: true });
    const otherMsg = inbound({ messageId: 'om_other_timer', senderId: OTHER.id, senderName: OTHER.name, text: 'set timer' });

    // Non-owner rejected on create/list/cancel.
    await assert.rejects(() => service.call('timer', {
      action: 'create',
      title: 'Nope',
      text: 'Nope',
      schedule: { type: 'once', run_at: '2026-12-22T18:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: otherMsg.eventId,
    }, { authority: TOKEN }), (err) => err.code === 'owner_required');

    await assert.rejects(() => service.call('timer', {
      action: 'list',
      decision_id: otherMsg.eventId,
    }, { authority: TOKEN }), (err) => err.code === 'owner_required');

    const ownerMsg = inbound({ messageId: 'om_owner_timer', text: 'remind me' });

    // Cross-action fields rejected.
    await assert.rejects(() => service.call('timer', {
      action: 'list',
      decision_id: ownerMsg.eventId,
      title: 'unexpected',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input' && /not allowed/.test(err.message));

    // Create timer.
    const created = await service.call('timer', {
      action: 'create',
      title: 'Standup',
      text: 'Daily standup reminder',
      schedule: { type: 'once', run_at: '2026-12-22T18:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: ownerMsg.eventId,
    }, { authority: TOKEN });
    const timerId = created.data.timer_id;
    assert.ok(timerId?.startsWith('tm_'));

    // List active timers.
    const listed = await service.call('timer', {
      action: 'list',
      decision_id: ownerMsg.eventId,
    }, { authority: TOKEN });
    assert.match(listed.text, new RegExp(timerId));

    // Fire timer via TimerConnector -> finish with reason, and verify mutual exclusion of result_delivery + reason.
    const dueEvents = [];
    const timerConnector = new TimerConnector({
      repository: timers,
      logger,
      now: clock,
      autoStart: false,
      submitEvent: async (event) => {
        const ingested = store.ingest(normalizeEvent(event)).inbound;
        dueEvents.push({ event, inbound: ingested });
        return { accepted: true };
      },
    });
    t.after(() => timerConnector.stop());
    setNow(Date.parse('2026-12-22T10:05:00Z'));
    const prevEnv = process.env.OV_SUPERAGENT_COMPACT_TOOLS;
    process.env.OV_SUPERAGENT_COMPACT_TOOLS = '1';
    try {
      await timerConnector.tick();
    } finally {
      if (prevEnv === undefined) delete process.env.OV_SUPERAGENT_COMPACT_TOOLS;
      else process.env.OV_SUPERAGENT_COMPACT_TOOLS = prevEnv;
    }
    assert.equal(dueEvents.length, 1);
    assert.match(dueEvents[0].event.content.text, /action="finish"/);
    assert.match(dueEvents[0].event.content.text, /result_delivery/);
    assert.doesNotMatch(dueEvents[0].event.content.text, /finish_timer_occurrence/);

    const occurrenceId = dueEvents[0].event.data.timer.occurrence_id;
    await assert.rejects(() => service.call('timer', {
      action: 'finish',
      occurrence_id: occurrenceId,
      result_delivery: { tool: 'notify_owner', input: { markdown: 'hi', decision_id: dueEvents[0].inbound.eventId } },
      reason: 'also reason',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input' && /not both/.test(err.message));

    // A field of another action that would change what finish does is refused.
    await assert.rejects(() => service.call('timer', {
      action: 'finish',
      occurrence_id: occurrenceId,
      reason: 'no message needed',
      timer_id: dueEvents[0].event.data.timer.id,
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input' && /timer_id is not allowed/.test(err.message));

    // The decision fields of create/list/cancel say nothing on finish: dropped, not refused.
    const finished = await service.call('timer', {
      action: 'finish',
      occurrence_id: occurrenceId,
      reason: 'Condition not met today',
      decision_id: dueEvents[0].inbound.eventId,
      decision_instance: 'timer',
      response_to_id: dueEvents[0].inbound.eventId,
    }, { authority: TOKEN });
    assert.equal(finished.data.completed, true);

    // Create a second timer, fire it, and finish with result_delivery (notify_owner).
    const ownerMsg2 = inbound({ messageId: 'om_owner_timer2', text: 'remind me 2' });
    await service.call('timer', {
      action: 'create',
      title: 'Check PR',
      text: 'Check PR status',
      schedule: { type: 'once', run_at: '2026-12-22T19:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: ownerMsg2.eventId,
    }, { authority: TOKEN });
    setNow(Date.parse('2026-12-22T11:05:00Z'));
    await timerConnector.tick();
    assert.equal(dueEvents.length, 2);
    const occ2 = dueEvents[1].event.data.timer.occurrence_id;
    const deliveredFinish = await service.call('timer', {
      action: 'finish',
      occurrence_id: occ2,
      decision_id: dueEvents[1].inbound.eventId,
      result_delivery: {
        tool: 'notify_owner',
        input: { markdown: 'PR is ready', decision_id: dueEvents[1].inbound.eventId },
      },
    }, { authority: TOKEN });
    assert.equal(deliveredFinish.data.completed, true);

    // Create a third timer and cancel it.
    const ownerMsg3 = inbound({ messageId: 'om_owner_timer3', text: 'remind me 3' });
    const created3 = await service.call('timer', {
      action: 'create',
      title: 'Cancel me',
      text: 'Cancel me',
      schedule: { type: 'once', run_at: '2026-12-22T20:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: ownerMsg3.eventId,
    }, { authority: TOKEN });
    const cancelled = await service.call('timer', {
      action: 'cancel',
      timer_id: created3.data.timer_id,
      decision_id: ownerMsg3.eventId,
    }, { authority: TOKEN });
    assert.equal(cancelled.data.cancelled, true);

    // Verify agent_tool logs carry action field for consolidated timer calls.
    const timerLogs = logger.entries.filter((e) => e.event === 'agent_tool' && e.tool === 'timer' && e.outcome === 'ok');
    assert.deepEqual(timerLogs.map((e) => e.action), ['create', 'list', 'finish', 'create', 'finish', 'create', 'cancel']);
  });

  it('Group 3 (task + task_list): supports create/route/stop, enforces worker isolation and worker_choice_off', async (t) => {
    const { service, executor, inbound } = setup(t, { compactTools: true, taskWorkerChoice: false });
    const req1 = inbound({ messageId: 'om_req1', text: 'investigate bug' });
    const req2 = inbound({ messageId: 'om_req2', text: 'also check logs' });

    // worker_choice_off still enforced for task(action="create").
    await assert.rejects(() => service.call('task', {
      action: 'create',
      trigger_ids: [req1.eventId],
      title: 'Investigate bug',
      model: 'gpt-5',
    }, { authority: TOKEN }), (err) => err.code === 'worker_choice_off');

    // Create task.
    const created = await service.call('task', {
      action: 'create',
      trigger_ids: [req1.eventId],
      title: 'Investigate bug',
    }, { authority: TOKEN });
    const taskId = created.data.task_id;
    assert.match(taskId, /^t\d+$/);

    // Route follow-up as owner.
    const routed = await service.call('task', {
      action: 'route',
      task_id: taskId,
      trigger_ids: [req2.eventId],
      role: 'owner',
    }, { authority: TOKEN });
    assert.equal(routed.data.task_id, taskId);

    // Wait a tick for worker turn to start and obtain its authority.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(executor.turns.length, 1);
    const workerAuth = executor.turns[0].authority;

    // Worker tool surface: sees task_list, chats, messages, get_time; NEVER sees task or timer.
    const workerToolNames = service.tools({ authority: workerAuth }).map((tool) => tool.name);
    assert.ok(workerToolNames.includes('task_list'));
    assert.ok(workerToolNames.includes('chats'));
    assert.ok(workerToolNames.includes('messages'));
    assert.ok(workerToolNames.includes('get_time'));
    assert.ok(!workerToolNames.includes('task'), 'worker must never see task');
    assert.ok(!workerToolNames.includes('timer'), 'worker must never see timer');
    assert.deepEqual(JSON.stringify(service.tools({ authority: workerAuth })).match(LEGACY_RE) ?? [], []);

    // Worker attempting to call task or timer is rejected.
    await assert.rejects(() => service.call('task', {
      action: 'stop',
      task_id: taskId,
    }, { authority: workerAuth }), (err) => err.code === 'unknown_tool');
    await assert.rejects(() => service.call('timer', {
      action: 'list',
      decision_id: req1.eventId,
    }, { authority: workerAuth }), (err) => err.code === 'unknown_tool');

    // Worker can still call task_list.
    const workerList = await service.call('task_list', {}, { authority: workerAuth });
    assert.match(workerList.text, new RegExp(taskId));

    // decision_id is in the schema (Pi checks calls against it) and dropped on every action.
    assert.ok(service.tools().find((tool) => tool.name === 'task').inputSchema.properties.decision_id);
    const req3 = inbound({ messageId: 'om_req3', text: 'and the metrics' });
    const routedAgain = await service.call('task', {
      action: 'route',
      task_id: taskId,
      trigger_ids: [req3.eventId],
      role: 'owner',
      decision_id: req3.eventId,
    }, { authority: TOKEN });
    assert.equal(routedAgain.data.task_id, taskId);

    // Router stops task.
    const stopped = await service.call('task', {
      action: 'stop',
      task_id: taskId,
      reason: 'owner cancelled',
      decision_id: req3.eventId,
      decision_instance: 'lark',
    }, { authority: TOKEN });
    assert.equal(stopped.data.task_id, taskId);
    assert.equal(stopped.data.status, 'stopped');
  });

  it('Group 4 (chats & messages): prunes action.enum by connector capability and enforces botOnly + per-action limits', async (t) => {
    // Lark only: has chat.list, chat.messages, thread.messages, message.search; NO chat.members.list.
    const larkOnly = setup(t, { compactTools: true, connectors: ['lark'], larkMessageAccess: 'bot' });
    const larkChats = larkOnly.service.tools().find((tool) => tool.name === 'chats');
    const larkMessages = larkOnly.service.tools().find((tool) => tool.name === 'messages');
    assert.deepEqual(larkChats.inputSchema.properties.action.enum, ['list']);
    assert.deepEqual(larkMessages.inputSchema.properties.action.enum, ['chat', 'thread', 'search']);
    assert.deepEqual(larkChats.inputSchema.properties.as.enum, ['bot']);
    assert.deepEqual(larkMessages.inputSchema.properties.as.enum, ['bot']);

    // Unsupported action (members on Lark) is rejected.
    await assert.rejects(() => larkOnly.service.call('chats', {
      action: 'members',
      chat_id: 'oc_g1',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input');

    // botOnly rejects as="user".
    await assert.rejects(() => larkOnly.service.call('chats', {
      action: 'list',
      as: 'user',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input');

    // Valid calls work.
    const listRes = await larkOnly.service.call('chats', { action: 'list' }, { authority: TOKEN });
    assert.match(listRes.text, /oc_g1/);
    const chatMsgs = await larkOnly.service.call('messages', { action: 'chat', chat_id: 'oc_g1' }, { authority: TOKEN });
    assert.match(chatMsgs.text, /om_h1/);
    const threadMsgs = await larkOnly.service.call('messages', { action: 'thread', thread_id: 'omt_123' }, { authority: TOKEN });
    assert.match(threadMsgs.text, /om_t1/);
    // The thread names its chat: chat_id is dropped and never reaches the connector. A range would change the result.
    const threadWithChat = await larkOnly.service.call('messages', { action: 'thread', thread_id: 'omt_123', chat_id: 'oc_g1' }, { authority: TOKEN });
    assert.match(threadWithChat.text, /om_t1/);
    assert.deepEqual(larkOnly.connectors.calls.at(-1), { connector: 'lark', action: 'thread.messages', input: { thread_id: 'omt_123' } });
    await assert.rejects(() => larkOnly.service.call('messages', {
      action: 'thread',
      thread_id: 'omt_123',
      start: '2026-12-22T00:00:00+08:00',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input' && /start is not allowed/.test(err.message));
    const searchRes = await larkOnly.service.call('messages', { action: 'search', query: 'hello' }, { authority: TOKEN });
    assert.match(searchRes.text, /om_s1/);

    // Slack only: has chat.list, chat.members.list, chat.messages, thread.messages; NO message.search.
    const slackOnly = setup(t, { compactTools: true, connectors: ['slack'] });
    const slackChats = slackOnly.service.tools().find((tool) => tool.name === 'chats');
    const slackMessages = slackOnly.service.tools().find((tool) => tool.name === 'messages');
    assert.deepEqual(slackChats.inputSchema.properties.action.enum, ['list', 'members']);
    assert.deepEqual(slackMessages.inputSchema.properties.action.enum, ['chat', 'thread']);

    // members enforces limit <= 200; search rejected on Slack.
    await assert.rejects(() => slackOnly.service.call('chats', {
      action: 'members',
      chat_id: 'C123',
      limit: 250,
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input' && /at most 200/.test(err.message));
    await assert.rejects(() => slackOnly.service.call('messages', {
      action: 'search',
      query: 'hello',
    }, { authority: TOKEN }), (err) => err.code === 'invalid_input');

    const membersRes = await slackOnly.service.call('chats', {
      action: 'members',
      chat_id: 'C123',
      limit: 50,
    }, { authority: TOKEN });
    assert.match(membersRes.text, /U1/);
  });

  it('read-only MCP instance withholds timer and keeps chats, messages, task_list, get_time', async (t) => {
    const state = setup(t, { compactTools: true, connectors: ['lark'] });
    const socketPath = localSocketPath(state.directory, 'actions');
    const server = await startActionApi({ socketPath, service: state.service, logger: state.logger });
    t.after(() => stopActionApi(server));
    const endpoint = { socketPath, authority: TOKEN, client: 'mcp' };
    const handle = createMcpHandler(endpoint, { readOnly: true });

    const listResp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listResp.result.tools.map((tool) => tool.name);
    assert.ok(!names.includes('timer'), 'readonly MCP must withhold timer');
    assert.ok(!names.includes('task'), 'readonly MCP must withhold task');
    assert.ok(names.includes('chats'));
    assert.ok(names.includes('messages'));
    assert.ok(names.includes('get_time'));
    assert.ok(names.includes('task_list'));

    const callResp = await handle({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'timer', arguments: { action: 'list', decision_id: 'e1' } },
    });
    assert.equal(callResp.result.isError, true);
    assert.match(callResp.result.content[0].text, /cannot call timer/);

    const taskResp = await handle({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'task', arguments: { action: 'stop', task_id: 't1' } },
    });
    assert.equal(taskResp.result.isError, true);
    assert.match(taskResp.result.content[0].text, /cannot call task/);
  });

  it('prompts, policies, and router tool budget have zero stale legacy tool names in compact mode', async () => {
    for (const larkMessageAccess of ['owner', 'bot']) {
      const routerPolicy = assembleConversationPolicy({
        compactTools: true,
        connectors: ['lark', 'slack', 'dingtalk', 'onebot'],
        scheduler: 'workers',
        larkMessageAccess,
      });
      assert.deepEqual(
        routerPolicy.match(LEGACY_RE) ?? [],
        [],
        `Router policy (${larkMessageAccess}) must contain zero stale legacy tool names`,
      );
      assert.match(routerPolicy, /timer\(action="create"\)/);
      assert.match(routerPolicy, /timer\(action="finish"\)/);
      assert.match(routerPolicy, /result_delivery/);
      assert.match(routerPolicy, /result_delivery\.tool: "send_message"/);
      assert.doesNotMatch(routerPolicy, /\bdelivery\.tool: "send_message"/);
      assert.match(routerPolicy, /task\(action="create"\)/);
      assert.match(routerPolicy, /task\(action="route"\)/);
      assert.match(routerPolicy, /task\(action="stop"\)/);
      assert.match(routerPolicy, /chats\(action="list"\)/);
      assert.match(routerPolicy, /chats\(action="members"\)/);
      assert.match(routerPolicy, /messages\(action="chat"\)/);
      assert.match(routerPolicy, /messages\(action="thread"\)/);
      assert.match(routerPolicy, /messages\(action="search"\)/);
      assert.match(routerPolicy, /\btask_list\b/);

      const workerPolicy = assembleWorkerPolicy({
        compactTools: true,
        connectors: ['lark', 'slack', 'dingtalk', 'onebot'],
        scheduler: 'workers',
        larkMessageAccess,
      });
      assert.deepEqual(
        workerPolicy.match(LEGACY_RE) ?? [],
        [],
        `Worker policy (${larkMessageAccess}) must contain zero stale legacy tool names`,
      );
      assert.match(workerPolicy, /messages\(action="chat"\)/);
      assert.match(workerPolicy, /messages\(action="thread"\)/);
      assert.match(workerPolicy, /\btask_list\b/);
    }

    // RouterToolBudget & hook in compact mode.
    const budget = new RouterToolBudget(1, { compact: true });
    assert.equal(budget.check('mcp__personal_agent__task'), null);
    assert.equal(budget.check('mcp__personal_agent__timer'), null);
    assert.equal(budget.check('mcp__personal_agent__chats'), null);
    assert.equal(budget.check('mcp__personal_agent__messages'), null);
    assert.equal(budget.check('bash'), null);
    const exceeded = budget.check('bash');
    assert.match(exceeded, /task\(action="create"\)/);
    assert.doesNotMatch(exceeded, /\btask_create\b/);

    const prevEnv = process.env.OV_SUPERAGENT_COMPACT_TOOLS;
    process.env.OV_SUPERAGENT_COMPACT_TOOLS = '1';
    try {
      const hookOut = await routerToolHookOutput(
        { hook_event_name: 'PreToolUse', tool_name: 'bash' },
        async () => { throw new Error('down'); },
      );
      assert.match(hookOut.hookSpecificOutput.permissionDecisionReason, /task\(action="create"\)/);
      assert.doesNotMatch(hookOut.hookSpecificOutput.permissionDecisionReason, /\btask_create\b/);
    } finally {
      if (prevEnv === undefined) delete process.env.OV_SUPERAGENT_COMPACT_TOOLS;
      else process.env.OV_SUPERAGENT_COMPACT_TOOLS = prevEnv;
    }

    // Passing config.compactTools works even without env var set.
    const hookByConfig = await routerToolHookOutput(
      { hook_event_name: 'PreToolUse', tool_name: 'bash' },
      async () => { throw new Error('down'); },
      { config: { compactTools: true } },
    );
    assert.match(hookByConfig.hookSpecificOutput.permissionDecisionReason, /task\(action="create"\)/);

    // agentToolEnv + sanitizeRuntimeEnv propagates PERSONAL_AGENT_COMPACT_TOOLS=1/0 to child runtimes.
    const childEnvCompact = sanitizeRuntimeEnv(
      { OV_SUPERAGENT_COMPACT_TOOLS: '1' },
      '',
      agentToolEnv({ actionSocketPath: '/tmp/test.sock', compactTools: true }, 'tok'),
      { compactTools: true },
    );
    assert.equal(childEnvCompact.OV_SUPERAGENT_COMPACT_TOOLS, undefined);
    assert.equal(childEnvCompact.PERSONAL_AGENT_COMPACT_TOOLS, '1');

    const childEnvLegacy = sanitizeRuntimeEnv(
      { OV_SUPERAGENT_COMPACT_TOOLS: '0' },
      '',
      agentToolEnv({ actionSocketPath: '/tmp/test.sock', compactTools: false }, 'tok'),
      { compactTools: false },
    );
    assert.equal(childEnvLegacy.OV_SUPERAGENT_COMPACT_TOOLS, undefined);
    assert.equal(childEnvLegacy.PERSONAL_AGENT_COMPACT_TOOLS, '0');

    // Default is ON when unset, and explicit 0/false/off/no disables it.
    const prevCompact = process.env.OV_SUPERAGENT_COMPACT_TOOLS;
    const prevChild = process.env.PERSONAL_AGENT_COMPACT_TOOLS;
    try {
      delete process.env.OV_SUPERAGENT_COMPACT_TOOLS;
      delete process.env.PERSONAL_AGENT_COMPACT_TOOLS;
      const hookDefault = await routerToolHookOutput(
        { hook_event_name: 'PreToolUse', tool_name: 'bash' },
        async () => { throw new Error('down'); },
      );
      assert.match(hookDefault.hookSpecificOutput.permissionDecisionReason, /task\(action="create"\)/);

      for (const off of ['0', 'false', 'off', 'no']) {
        process.env.OV_SUPERAGENT_COMPACT_TOOLS = off;
        const hookOff = await routerToolHookOutput(
          { hook_event_name: 'PreToolUse', tool_name: 'bash' },
          async () => { throw new Error('down'); },
        );
        assert.match(hookOff.hookSpecificOutput.permissionDecisionReason, /\btask_create\b/, `off=${off}`);
      }
      delete process.env.OV_SUPERAGENT_COMPACT_TOOLS;
      process.env.PERSONAL_AGENT_COMPACT_TOOLS = '0';
      const hookChildOff = await routerToolHookOutput(
        { hook_event_name: 'PreToolUse', tool_name: 'bash' },
        async () => { throw new Error('down'); },
      );
      assert.match(hookChildOff.hookSpecificOutput.permissionDecisionReason, /\btask_create\b/);
    } finally {
      if (prevCompact === undefined) delete process.env.OV_SUPERAGENT_COMPACT_TOOLS;
      else process.env.OV_SUPERAGENT_COMPACT_TOOLS = prevCompact;
      if (prevChild === undefined) delete process.env.PERSONAL_AGENT_COMPACT_TOOLS;
      else process.env.PERSONAL_AGENT_COMPACT_TOOLS = prevChild;
    }
  });

  it('onboarding scanNote rewrites scan guides in compact mode without mutating legacy mode', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-compact-onboard-'));
    const stores = [];
    t.after(() => {
      while (stores.length) stores.pop().close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const store = new Store(path.join(dir, 'store.db'));
    stores.push(store);

    for (const [role, expectedFile] of [
      ['colleague', 'onboarding-scan.compact.md'],
      ['qa', 'onboarding-qa-scan.compact.md'],
    ]) {
      const subDir = path.join(dir, role);
      fs.mkdirSync(subDir, { recursive: true });
      const subStore = new Store(path.join(subDir, 'store.db'));
      stores.push(subStore);
      fs.writeFileSync(path.join(subDir, 'onboarding.json'), JSON.stringify({ role }));
      const onboarding = new Onboarding({
        store: subStore,
        config: { dataDir: subDir, compactTools: true, channel: 'lark', scheduler: 'workers', openVikingConfigPath: '/tmp/ov.conf' },
      });
      onboarding.init();
      const note = onboarding.scanNote('重点看项目 A', { subject: 'OpenViking' });
      const expectedPath = path.join(subDir, expectedFile);
      assert.ok(note.includes(expectedPath), `scanNote should point to rendered compact guide: ${note}`);
      const guideText = fs.readFileSync(expectedPath, 'utf8');
      assert.deepEqual(guideText.match(LEGACY_RE) ?? [], [], `${expectedFile} must have zero legacy tool names`);
      assert.match(guideText, /messages\(action="chat"\)/);
      assert.match(guideText, /messages\(action="search"\)/);
    }

    // Legacy mode renders the legacy tool names into its own instance-local copy with zero unresolved placeholders.
    const legacyDir = path.join(dir, 'legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyStore = new Store(path.join(legacyDir, 'store.db'));
    stores.push(legacyStore);
    fs.writeFileSync(path.join(legacyDir, 'onboarding.json'), JSON.stringify({ role: 'colleague' }));
    const legacy = new Onboarding({
      store: legacyStore,
      config: { dataDir: legacyDir, compactTools: false, channel: 'lark', scheduler: 'workers', openVikingConfigPath: '/tmp/ov.conf' },
    });
    legacy.init();
    const legacyNote = legacy.scanNote('');
    const legacyPath = path.join(legacyDir, 'onboarding-scan.legacy.md');
    assert.ok(legacyNote.includes(legacyPath), legacyNote);
    const legacyText = fs.readFileSync(legacyPath, 'utf8');
    assert.doesNotMatch(legacyText, /\{\{TOOL_/);
    assert.match(legacyText, /\blist_chats\b/);
    assert.match(legacyText, /\blist_chat_messages\b/);
    assert.match(legacyText, /\bsearch_messages\b/);
  });

  it('pruned chats/messages trim removed actions from top-level descriptions and properties', (t) => {
    // Lark only: chats has only ["list"], so "members" and chat_id must be pruned.
    const larkOnly = setup(t, { compactTools: true, connectors: ['lark'] });
    const larkChats = larkOnly.service.tools().find((tool) => tool.name === 'chats');
    assert.deepEqual(larkChats.inputSchema.properties.action.enum, ['list']);
    assert.match(larkChats.description, /action="list"/);
    assert.doesNotMatch(larkChats.description, /action="members"/);
    assert.equal(larkChats.inputSchema.properties.chat_id, undefined);
    assert.equal(larkChats.inputSchema.properties.as.default, undefined);

    // OneBot only: messages has only ["chat"], so "thread"/"search" and their fields must be pruned.
    const onebotOnly = setup(t, { compactTools: true, connectors: ['onebot'] });
    const onebotMessages = onebotOnly.service.tools().find((tool) => tool.name === 'messages');
    assert.deepEqual(onebotMessages.inputSchema.properties.action.enum, ['chat']);
    assert.match(onebotMessages.description, /action="chat"/);
    assert.doesNotMatch(onebotMessages.description, /action="thread"/);
    assert.doesNotMatch(onebotMessages.description, /action="search"/);
    assert.equal(onebotMessages.inputSchema.properties.thread_id, undefined);
    assert.equal(onebotMessages.inputSchema.properties.query, undefined);
    assert.equal(onebotMessages.inputSchema.properties.sender_id, undefined);
    assert.equal(onebotMessages.inputSchema.properties.as.default, undefined);
    assert.equal(onebotMessages.inputSchema.properties.limit.default, undefined);
  });

  it('validates action rules before top-level inputNotes, forwards search as="bot"/"user", enforces botOnly, and sweeps full TOOLS catalog', async (t) => {
    const searchInputs = [];
    const { service } = setup(t, {
      compactTools: true,
      connectors: ['lark', 'slack'],
      run: async (_connector, action, input) => {
        if (action === 'chat.members.list') return { members: [{ user_id: 'U1', name: 'Alice', is_bot: false, is_self: false, deleted: false }], has_more: false };
        if (action === 'message.search') {
          searchInputs.push(input);
          return { messages: [{ message_id: 'om_s1', chat_id: 'oc_g1', sender: { id: 'ou_a', name: 'Alice', type: 'user' }, text: `match ${input.query ?? ''}` }], has_more: false };
        }
        return { message_id: 'om_delivered123456' };
      },
    });

    // Passing delivery on timer(action="finish") must point to result_delivery, not TIMER_NOTES delivery.mode.
    await assert.rejects(
      () => service.call('timer', {
        action: 'finish',
        occurrence_id: 'tm_abc:1700000000000',
        delivery: { tool: 'send_message', input: { chat_id: 'oc_1', markdown: 'hi', decision_id: 'e1' } },
      }, { authority: TOKEN }),
      /delivery is not allowed for timer action="finish"; use result_delivery instead/,
    );

    // Benign as="bot" on chats(members) is accepted; as="user" is still rejected.
    const membersOk = await service.call('chats', {
      action: 'members',
      source: 'slack',
      chat_id: 'C123',
      as: 'bot',
    }, { authority: TOKEN });
    assert.match(membersOk.text, /Alice/);

    await assert.rejects(
      () => service.call('chats', {
        action: 'members',
        source: 'slack',
        chat_id: 'C123',
        as: 'user',
      }, { authority: TOKEN }),
      /as is not allowed for chats action="members"/,
    );

    // messages(action="search") forwards as="bot" (must NOT be stripped to connector default user)
    // and allows as="user" when owner reads are enabled.
    const searchBot = await service.call('messages', {
      action: 'search',
      query: 'hello',
      as: 'bot',
    }, { authority: TOKEN });
    assert.match(searchBot.text, /om_s1/);
    assert.equal(searchInputs.at(-1)?.as, 'bot');

    const searchUser = await service.call('messages', {
      action: 'search',
      query: 'hello',
      as: 'user',
    }, { authority: TOKEN });
    assert.match(searchUser.text, /om_s1/);
    assert.equal(searchInputs.at(-1)?.as, 'user');

    // On a bot-only Lark instance, search as="user" is rejected and bot/omitted pass as="bot".
    const botOnlyInputs = [];
    const botOnly = setup(t, {
      compactTools: true,
      connectors: ['lark'],
      larkMessageAccess: 'bot',
      run: async (_connector, action, input) => {
        if (action === 'message.search') {
          botOnlyInputs.push(input);
          return { messages: [{ message_id: 'om_b1', chat_id: 'oc_g1', sender: { id: 'ou_a', name: 'Alice', type: 'user' }, text: 'bot match' }], has_more: false };
        }
        return { message_id: 'om_delivered123456' };
      },
    });
    await assert.rejects(
      () => botOnly.service.call('messages', { action: 'search', query: 'secret', as: 'user' }, { authority: TOKEN }),
      /must be one of bot|reading as the owner is turned off/,
    );
    await botOnly.service.call('messages', { action: 'search', query: 'group', as: 'bot' }, { authority: TOKEN });
    assert.equal(botOnlyInputs.at(-1)?.as, 'bot');
    await botOnly.service.call('messages', { action: 'search', query: 'group' }, { authority: TOKEN });
    assert.equal(botOnlyInputs.at(-1)?.as, 'bot');

    // Non-identity tools (task / timer) must still reject unexpected as="bot".
    await assert.rejects(
      () => service.call('task', {
        action: 'stop',
        task_id: 't1',
        as: 'bot',
      }, { authority: TOKEN }),
      /as is not allowed for task action="stop"/,
    );
    await assert.rejects(
      () => service.call('timer', {
        action: 'list',
        decision_id: 'e1',
        as: 'bot',
      }, { authority: TOKEN }),
      /as is not allowed for timer action="list"/,
    );

    // Full TOOLS catalog sweep (including conditional tools like listen_set, onboarding_*).
    for (const tool of TOOLS) {
      if (tool.compact === 'legacy') continue;
      // A dropped field is in the schema (a runtime that checks it lets the call through) and never one the action takes.
      for (const [action, rule] of Object.entries(tool.actionRules ?? {})) {
        for (const key of rule.ignored ?? []) {
          assert.ok(Object.hasOwn(tool.inputSchema.properties, key), `${tool.name}(${action}) drops ${key}, which its schema does not have`);
          assert.ok(!rule.allowed.includes(key), `${tool.name}(${action}) both takes and drops ${key}`);
        }
      }
      for (const larkMessageAccess of ['owner', 'bot']) {
        const rendered = JSON.stringify(toolDefinition(tool, {
          compact: true,
          larkMessageAccess,
          workers: true,
          taskProgress: true,
        }));
        assert.deepEqual(
          rendered.match(LEGACY_RE) ?? [],
          [],
          `Compact toolDefinition(${tool.name}, ${larkMessageAccess}) must have zero stale legacy tool names`,
        );
      }
    }
  });

  it('timer finish validation error names result_delivery in compact mode and TimerConnector respects config.compactTools', async (t) => {
    const { service, store, timers, clock, setNow, inbound } = setup(t, { compactTools: true });
    const ownerMsg = inbound({ text: 'set reminder' });
    await service.call('timer', {
      action: 'create',
      title: 'Check',
      text: 'Ping',
      schedule: { type: 'once', run_at: '2026-12-22T18:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: ownerMsg.eventId,
    }, { authority: TOKEN });
    const emitted = [];
    const connector = new TimerConnector({
      repository: timers,
      submitEvent: (ev) => { emitted.push(ev); },
      now: clock,
      config: { compactTools: true },
      autoStart: false,
    });
    t.after(() => connector.stop());
    setNow(Date.parse('2026-12-22T10:05:00Z'));
    await connector.fireDueOnce();
    assert.equal(emitted.length, 1);
    assert.match(emitted[0].content.text, /result_delivery/);
    assert.doesNotMatch(emitted[0].content.text, /\bfinish_timer_occurrence\b/);

    // Compact finish without result_delivery or reason names result_delivery in the error.
    const dueEv = emitted[0];
    store.ingest(normalizeEvent(dueEv));
    await assert.rejects(
      () => service.call('timer', {
        action: 'finish',
        occurrence_id: dueEv.data.timer.occurrence_id,
      }, { authority: TOKEN }),
      /reason is required when no result_delivery is needed/,
    );
  });

  it('hints consolidated replacement when calling retired legacy tool names in compact mode', async (t) => {
    const { service, tasks, inbound } = setup(t, { compactTools: true, connectors: ['lark'] });
    await assert.rejects(
      () => service.call('create_timer', {}, { authority: TOKEN }),
      /unknown tool: create_timer; use timer\(action="create"\) instead/,
    );
    await assert.rejects(
      () => service.call('search_messages', {}, { authority: TOKEN }),
      /unknown tool: search_messages; use messages\(action="search"\) instead/,
    );
    await assert.rejects(
      () => service.call('nonexistent_tool', {}, { authority: TOKEN }),
      { message: /^unknown tool: nonexistent_tool$/ },
    );

    // Worker gets hints only for worker-allowed consolidated tools (chats/messages), not router-only task.
    const { executor } = setup(t, { compactTools: true, connectors: ['lark'] });
    // Reuse a dedicated setup with executor so we obtain the live worker authority.
    const workerEnv = setup(t, { compactTools: true, connectors: ['lark'] });
    const msg = workerEnv.inbound({ text: 'do work' });
    await workerEnv.service.call('task', {
      action: 'create',
      title: 'Worker hint check',
      trigger_ids: [msg.eventId],
    }, { authority: TOKEN });
    await new Promise((resolve) => setImmediate(resolve));
    const workerAuth = workerEnv.executor.turns[0].authority;
    assert.ok(executor);
    await assert.rejects(
      () => workerEnv.service.call('list_chats', {}, { authority: workerAuth }),
      /unknown tool: list_chats; use chats\(action="list"\) instead/,
    );
    await assert.rejects(
      () => workerEnv.service.call('task_create', {}, { authority: workerAuth }),
      { message: /^unknown tool: task_create$/ },
    );

    // Connector without message.search must not hint messages(action="search").
    const slackOnly = setup(t, { compactTools: true, connectors: ['slack'] });
    await assert.rejects(
      () => slackOnly.service.call('search_messages', {}, { authority: TOKEN }),
      { message: /^unknown tool: search_messages$/ },
    );
  });

  it('regenerates unfinished timer occurrence recheck text cleanly when upgrading from legacy to compact', async (t) => {
    const { service, timers, clock, setNow, inbound } = setup(t, { compactTools: false });
    const ownerMsg = inbound({ text: 'set legacy reminder' });
    await service.call('create_timer', {
      title: 'Upgrade Check',
      text: 'Check deployment status',
      schedule: { type: 'once', run_at: '2026-12-22T18:00:00+08:00' },
      delivery: { mode: 'owner' },
      decision_id: ownerMsg.eventId,
    }, { authority: TOKEN });

    // Fire initially under legacy mode (stores finish_timer_occurrence in occurrence_checks).
    const initialEvents = [];
    const legacyConnector = new TimerConnector({
      repository: timers,
      submitEvent: (ev) => { initialEvents.push(ev); },
      now: clock,
      config: { compactTools: false },
      occurrenceCheckDelayMs: 60_000,
      autoStart: false,
    });
    t.after(() => legacyConnector.stop());
    setNow(Date.parse('2026-12-22T10:05:00Z'));
    await legacyConnector.fireDueOnce();
    assert.equal(initialEvents.length, 1);
    assert.match(initialEvents[0].content.text, /\bfinish_timer_occurrence\b/);

    // Now simulate upgrade to compact mode: recheck must NOT mix finish_timer_occurrence with timer(action="finish").
    const recheckEvents = [];
    const compactConnector = new TimerConnector({
      repository: timers,
      submitEvent: (ev) => { recheckEvents.push(ev); },
      now: clock,
      config: { compactTools: true },
      occurrenceCheckDelayMs: 60_000,
      autoStart: false,
    });
    t.after(() => compactConnector.stop());
    setNow(Date.parse('2026-12-22T10:07:00Z'));
    await compactConnector.fireDueOnce();
    assert.equal(recheckEvents.length, 1);
    assert.match(recheckEvents[0].content.text, /timer\(action="finish"\)/);
    assert.match(recheckEvents[0].content.text, /result_delivery/);
    assert.match(recheckEvents[0].content.text, /Check deployment status/);
    assert.doesNotMatch(recheckEvents[0].content.text, /\bfinish_timer_occurrence\b/);
  });
});
