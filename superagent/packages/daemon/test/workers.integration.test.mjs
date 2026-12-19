// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chatEvent } from './event-fixture.mjs';
import { startMockEnv, textMessage } from './mock-env.mjs';

// The fake codex's 'workers' behavior: as the router it turns a TASK line
// into task_create and relays a [task report] with reply_message; as
// `codex exec` (a worker turn) it reports the request back as its draft.
describe('workers scheduler end to end', () => {
  it('enables progress from the instance environment without a group lookup', async (t) => {
    const name = 'OV_SUPERAGENT_TASK_PROGRESS_ENABLED';
    const original = process.env[name];
    process.env[name] = 'true';
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers', instanceId: 'progress-test' } });
    try {
      const progress = env.daemon.tasks.progress;
      assert.ok(progress);
      const event = env.daemon.store.ingest(chatEvent({ chatType: 'group', external: true, chatId: 'oc_test',
        messageId: 'om-progress', threadId: 'omt-progress' })).inbound;
      const origin = progress.originFor({ origin_chat: event.chatId, origin_chat_type: event.chatType,
        origin_source: event.source, origin_seq: event.seq, origin_instance: event.connectorInstance,
        origin_event: event.eventId, origin_message: event.messageId, origin_thread: event.threadId });
      assert.ok(origin);
      const invoke = t.mock.method(env.daemon.connectors, 'invoke');
      progress.start('t1', 1, 1, Date.now() - 300_001, { currentOrigin: () => origin, allowsCheckpoint: () => true });
      const entry = progress.turns.get('t1');
      progress.offer(entry, 1);
      assert.equal(invoke.mock.callCount(), 0);
      progress.update('t1', 'Checked more logs');
      progress.offer(entry, 1);
      await env.waitForCodexInput(/Checkpoint: "Checked more logs"/);
      await env.daemon.agentRuntime.whenIdle();
      assert.equal(invoke.mock.callCount(), 0);

      const failurePolicy = t.mock.method(env.daemon.failurePolicy, 'onTurnFailed');
      progress.update('t1', 'Review fixture failure');
      progress.offer(entry, 2);
      await env.waitForCodexInput(/Checkpoint: "Review fixture failure"/);
      await env.daemon.agentRuntime.whenIdle();
      assert.equal(failurePolicy.mock.callCount(), 0);
      assert.equal(progress.reviews.size, 0);
      assert.equal(invoke.mock.callCount(), 0);

      progress.update('t1', 'Verified one public finding');
      progress.offer(entry, 3);
      await env.waitForReply(/Verified one public finding/);
      const reply = env.replies().find((args) => args.includes('om-progress'));
      assert.ok(reply?.includes('--reply-in-thread'));
      assert.equal(reply[reply.indexOf('--text') + 1], '【任务中途进展】\nVerified one public finding');
      const calls = invoke.mock.calls.map(({ arguments: args }) => args);
      assert.deepEqual(calls.map((args) => args[1]), ['message.reply']);
      assert.equal(calls[0][2].timeout_ms, 5_000);
      assert.equal(calls[0][3], 8_000);
    } finally {
      await env.stop();
    }
  });

  it('opens an independent group progress topic using the configured instance destination', async (t) => {
    const settings = { OV_SUPERAGENT_TASK_PROGRESS_ENABLED: 'true', OV_SUPERAGENT_TASK_PROGRESS_DESTINATION: 'separate-thread' };
    for (const [name, value] of Object.entries(settings)) {
      const original = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      });
    }
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers', instanceId: 'separate-progress-test' } });
    try {
      const progress = env.daemon.tasks.progress;
      const event = env.daemon.store.ingest(chatEvent({ chatType: 'group', chatId: 'oc_test',
        messageId: 'om_progress_original', threadId: 'omt_progress_original' })).inbound;
      const origin = progress.originFor({ origin_chat: event.chatId, origin_chat_type: event.chatType,
        origin_source: event.source, origin_seq: event.seq, origin_instance: event.connectorInstance,
        origin_event: event.eventId, origin_message: event.messageId, origin_thread: event.threadId });
      assert.ok(origin);
      const invoke = t.mock.method(env.daemon.connectors, 'invoke');
      progress.start('t1', 1, 1, Date.now() - 300_001, { currentOrigin: () => origin, allowsCheckpoint: () => true });
      const entry = progress.turns.get('t1');
      progress.update('t1', 'Verified the first public finding');
      progress.offer(entry, 1);
      await env.waitForReply(/Verified the first public finding/);
      await env.daemon.agentRuntime.whenIdle();
      progress.update('t1', 'Verified the second public finding');
      progress.offer(entry, 2);
      await env.waitForReply(/Verified the second public finding/);
      const [root, reply] = env.replies();
      assert.ok(root.includes('+messages-send'));
      assert.equal(root[root.indexOf('--chat-id') + 1], 'oc_test');
      assert.equal(root[root.indexOf('--text') + 1], '【任务中途进展】\n任务 t1 进展：Verified the first public finding');
      assert.ok(reply.includes('+messages-reply'));
      assert.equal(reply[reply.indexOf('--message-id') + 1], 'om_mock_send');
      assert.ok(reply.includes('--reply-in-thread'));
      assert.equal(reply[reply.indexOf('--text') + 1], '【任务中途进展】\nVerified the second public finding');
      const calls = invoke.mock.calls.map(({ arguments: args }) => args);
      assert.deepEqual(calls.map((args) => [args[1], args[2].timeout_ms, args[3]]),
        [['message.send', 5_000, 8_000], ['message.reply', 5_000, 8_000]]);
    } finally {
      await env.stop();
    }
  });

  it('runs a Codex router choice on a TraeX worker and relays its report', async () => {
    const profile = { id: 'review', description: 'Review code', runtime: 'traex', instructions: 'Flag regressions first.' };
    const env = await startMockEnv({ codex: { behavior: 'workers', workerProfile: 'review' },
      config: { scheduler: 'workers', workerProfiles: [profile] } });
    try {
      env.receive(textMessage({ messageId: 'om-review', text: 'TASK: review this patch', senderId: 'ou_mockOwner12345' }));
      await env.waitForReply(/worker result for: TASK: review this patch/, 20_000);
      const task = env.daemon.tasks.get('t1');
      assert.deepEqual([task.worker_profile, task.runtime, task.status], ['review', 'traex', 'done']);
      const worker = env.codexSpawnArgs().find((args) => args[0] === 'exec');
      assert.ok(worker.some((arg) => arg.startsWith('developer_instructions=') && arg.includes('Flag regressions first.')));
      assert.doesNotMatch(JSON.stringify(env.codexThreadParams()), /Flag regressions first/);
      assert.equal(env.activities('task.created').length, 1);
    } finally {
      await env.stop();
    }
  });

  it('hands a request to a worker and relays its report where the request was made', async () => {
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers' } });
    try {
      env.receive(textMessage({ messageId: 'om-task', text: 'TASK: look into the slowness', chatId: 'oc-a' }));
      await env.waitForReply(/worker result for: TASK: look into the slowness/, 20_000);

      const input = env.codexInput();
      const brief = input.find((entry) => entry.method === 'exec');
      assert.match(brief.text, /^\[task t1\] mock task\nRequested by .* in chat=oc-a \(source=lark\)\./);
      assert.match(brief.text, /message_id=om-task .*TASK: look into the slowness/);
      assert.match(brief.text, /source=lark chat_type=p2p message_id=om-task/);
      assert.match(brief.text, /Request context: source=lark chat_type=p2p/);
      const reports = input.filter((entry) => /\[task report\]/.test(entry.text));
      assert.equal(reports.length, 1);
      assert.match(reports[0].text, /^\[task report\] task=t1 state=done title="mock task"/);
      const reply = env.replies().find((args) => args.some((arg) => /worker result/.test(arg)));
      assert.equal(reply[reply.indexOf('--message-id') + 1], 'om-task');

      const db = env.daemon.store.db;
      assert.deepEqual(db.prepare('SELECT id, status, native_session FROM tasks').all().map((row) => ({ ...row })),
        [{ id: 't1', status: 'done', native_session: 'th-worker' }]);
      assert.equal(db.prepare('SELECT structured FROM task_reports').get().structured, 1);
      assert.deepEqual(['task.created', 'task.turn_started', 'task.turn_completed', 'task.reported']
        .map((kind) => env.activities(kind).length), [1, 1, 1, 1]);
    } finally {
      await env.stop();
    }
  });

  it('names in onboarding\'s example of choosing a task\'s worker the runtime the router started on', async () => {
    // TraeX, which the fake codex serves: until the router has started, the
    // runtime it reports is a placeholder (codex), which the workers would
    // follow.
    const env = await startMockEnv({ config: { scheduler: 'workers', onboarding: 'on', initialModel: 'traex', taskWorkerChoice: true } });
    try {
      assert.equal(env.daemon.agentRuntime.runtime, 'traex');
      assert.equal(env.daemon.onboarding.isOpen(), true);
      await env.waitFor(() => env.daemon.onboarding.example !== null);
      assert.match(env.daemon.onboarding.example, /^traex(\+|$)/);
    } finally {
      await env.stop();
    }
  });
});
