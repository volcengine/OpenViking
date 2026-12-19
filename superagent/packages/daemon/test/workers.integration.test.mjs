// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startMockEnv, textMessage } from './mock-env.mjs';

// The fake codex's 'workers' behavior: as the router it turns a TASK line
// into task_create and relays a [task report] with reply_message; as
// `codex exec` (a worker turn) it reports the request back as its draft.
describe('workers scheduler end to end', () => {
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
      env.receive(textMessage({ messageId: 'om-context', text: 'Use JSON for the configuration', chatId: 'oc-a' }));
      await env.waitForCodexInput(/message_id=om-context/);
      env.receive(textMessage({ messageId: 'om-unrelated', text: 'Use YAML for the configuration', chatId: 'oc-b' }));
      await env.waitForCodexInput(/message_id=om-unrelated/);
      env.receive(textMessage({ messageId: 'om-task', text: 'TASK: look into the slowness', chatId: 'oc-a' }));
      await env.waitForReply(/worker result for: TASK: look into the slowness/, 20_000);

      const input = env.codexInput();
      const brief = input.find((entry) => entry.method === 'exec');
      assert.match(brief.text, /^\[task t1\] mock task\nRequested by .* in chat=oc-a \(source=lark\)\./);
      assert.match(brief.text, /message_id=om-task .*TASK: look into the slowness/);
      assert.match(brief.text, /source=lark chat_type=p2p message_id=om-task/);
      assert.match(brief.text, /\n\| \[.*message_id=om-context .*\] Use JSON for the configuration/);
      assert.doesNotMatch(brief.text, /om-unrelated|Use YAML/);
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
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_inputs').get().n, 1);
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
