// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { MessageInbox } from '../src/inbox.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { processIdentity } from '../src/worker-heartbeat.mjs';
import { chatEvent } from './event-fixture.mjs';
import { startMockEnv, textMessage } from './mock-env.mjs';

// The fake codex's 'workers' behavior: as the router it turns a TASK line
// into task_create and relays a [task report] with reply_message; as
// `codex exec` (a worker turn) it reports the request back as its draft.
describe('workers scheduler end to end', () => {
  it('passes a worker\'s interim result to the router, which sends it in its own words before the result', async () => {
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers', taskProgressEnabled: true } });
    try {
      env.receive(textMessage({ messageId: 'om-progress', text: 'TASK PROGRESS: check the install guide', senderId: 'ou_mockOwner12345' }));
      await env.waitForReply(/worker result for: TASK PROGRESS: check the install guide/, 20_000);
      const replies = env.replies();
      const interim = replies.findIndex((args) => args.some((arg) => arg.includes('先同步一个发现：the first half checks out')));
      const result = replies.findIndex((args) => args.some((arg) => arg.includes('worker result for:')));
      assert.ok(interim >= 0 && interim < result, 'the interim reply goes out first');
      assert.equal(replies[interim][replies[interim].indexOf('--message-id') + 1], 'om-progress');
      const input = env.codexInput().find((entry) => entry.text.includes('[task progress]'));
      assert.match(input.text, /^\[task progress\] task=t1 progress_id=task-progress:t1:1:1 /m);
      assert.match(env.codexInput().find((entry) => entry.method === 'exec').text, /Interim results: /);
      assert.equal(env.daemon.tasks.get('t1').status, 'done');
      assert.deepEqual(env.activities('task.progress').map(({ metadata }) => metadata.outcome), ['forwarded', 'sent']);
      assert.equal(env.codexInput().some((entry) => entry.method === 'tool-error'), false);
    } finally {
      await env.stop();
    }
  });

  it('refuses a worker\'s interim result where the instance shares none, and relays its result as ever', async () => {
    const env = await startMockEnv({ codex: { behavior: 'workers' }, config: { scheduler: 'workers', taskProgressEnabled: false } });
    try {
      env.receive(textMessage({ messageId: 'om-quiet', text: 'TASK PROGRESS: check quietly', senderId: 'ou_mockOwner12345' }));
      await env.waitForReply(/worker result for: TASK PROGRESS: check quietly/, 20_000);
      assert.ok(env.codexInput().some((entry) => entry.method === 'tool-error' && /does not share interim results/.test(entry.text)));
      assert.doesNotMatch(env.codexInput().find((entry) => entry.method === 'exec').text, /Interim results/);
      assert.equal(env.replies().length, 1);
      assert.equal(env.activities('task.progress').length, 0);
    } finally {
      await env.stop();
    }
  });

  it('starts the daemon and runs new work when an interrupted worker cannot be safely stopped', { skip: process.platform !== 'linux' }, async (t) => {
    const worker = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
    t.after(() => worker.kill('SIGKILL'));
    await once(worker, 'spawn');
    const env = await startMockEnv({
      codex: { behavior: 'workers' },
      config: { scheduler: 'workers', workerSlots: 1, workerReservedSlots: 0 },
      prepare(dir) {
        const dataDir = path.join(dir, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        const db = new DatabaseSync(path.join(dataDir, 'state.sqlite3'));
        try {
          const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
          const tasks = new TaskManager({ db, inbox, config: { workspace: path.join(dir, 'workspace') },
            executor: {}, lineFor: (row) => row.content, slots: 0, reservedSlots: 0 });
          tasks.create({ title: 'interrupted task', runtime: 'codex', rows: [{ seq: 100, source: 'lark',
            event_id: 'previous', connector_instance: 'lark', scope_key: 'lark:old:', chat_id: 'old',
            chat_type: 'p2p', sender_id: 'ou_mockOwner12345', content: 'old input' }] });
          db.prepare("UPDATE tasks SET status = 'running', turns = 1, worker_pid = ?, worker_start = ? WHERE id = 't1'")
            .run(worker.pid, processIdentity(worker.pid));
          tasks.shutdown();
          inbox.stop();
        } finally {
          db.close();
        }
      },
    });
    try {
      assert.equal(env.daemon.tasks.get('t1').status, 'blocked');
      assert.equal(env.daemon.tasks.get('t1').worker_cleanup_pending, 1);
      assert.equal(worker.exitCode, null);
      env.receive(textMessage({ messageId: 'om-after-orphan', text: 'TASK: run after recovery', senderId: 'ou_mockOwner12345' }));
      await env.waitForReply(/worker result for: TASK: run after recovery/, 20_000);
      assert.equal(env.daemon.tasks.get('t2').status, 'done');
      assert.equal(env.daemon.tasks.get('t1').turns, 1);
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
