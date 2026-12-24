// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// RFC #9663 review (a): a worker-only instance (the router runs on another
// runtime) must start the shared DSH client before its first DSH worker turn,
// once for every worker, instead of failing with a stopped client until a DSH
// router turn happens to start it.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { DshSessionBook } from '../src/dsh-session-book.mjs';
import { Store } from '../src/store.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { createReviewDshClient } from './fixtures/dsh-review-client.mjs';
import { chatEvent } from './event-fixture.mjs';
import { installNodeCommand } from './fake-executable.mjs';
import { startMockEnv } from './mock-env.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const FAKE_DSH = fileURLToPath(new URL('./fake-dsh.mjs', import.meta.url));

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-ensure-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: path.join(dir, 'data'), workspace: path.join(dir, 'workspace'), sendTimeoutMs: 30_000,
    actionSocketPath: localSocketPath(path.join(dir, 'data')), actionMcpPath: '/core/actions/mcp.mjs',
    agentName: 'Vika', profile: 'test-profile', dshSkillRoots: [],
  };
  const task = (id) => ({
    id, runtime: 'dsh', session_id: randomUUID(), native_session: null,
    workdir: path.join(config.workspace, 'tasks', id), turns: 1,
  });
  return { dir, config, task };
}

describe('a worker-only instance starts its shared DSH client', () => {
  it('starts a stopped client once for concurrent worker turns and reuses it', async (t) => {
    const { config, task } = setup(t);
    const client = createReviewDshClient({ running: false });
    let ensures = 0;
    const ensureClient = async () => {
      ensures += 1;
      if (!client.running) await client.start();
      return client;
    };
    const executor = new WorkerExecutor({ config, dshClient: client, ensureClient });
    t.after(() => executor.close());
    const [one, two] = await Promise.all([
      executor.start({ task: task('t1'), prompt: 'one', authority: 'tok-1' }).done,
      executor.start({ task: task('t2'), prompt: 'two', authority: 'tok-2' }).done,
    ]);
    assert.equal(one.error, null);
    assert.equal(two.error, null);
    assert.equal(one.text, 'echo: one');
    assert.equal(two.text, 'echo: two');
    assert.equal(client.starts, 1, 'one shared process, never one per worker');
    assert.equal(ensures, 1, 'concurrent turns share one ensure');
    assert.equal(client.leases.length, 2);
  });

  it('starts the client again after a loss and resumes the session the ledger recorded', async (t) => {
    const { config, task } = setup(t);
    const client = createReviewDshClient({ running: false });
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'), quietLogger);
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    let ensures = 0;
    const ensureClient = async () => {
      ensures += 1;
      if (!client.running) await client.start();
      return client;
    };
    const executor = new WorkerExecutor({ config, dshClient: client, sessionBook: book, ensureClient });
    t.after(() => executor.close());

    const first = await executor.start({ task: task('t1'), prompt: 'one', authority: 'tok-1' }).done;
    assert.equal(first.error, null);
    const session = first.nativeSession;
    assert.equal(book.taskSession('t1')?.sessionId, session);
    client.lose();
    assert.equal(client.running, false);

    const second = await executor.start({
      task: { ...task('t1'), native_session: session, turns: 2 }, prompt: 'two', authority: 'tok-2',
    }).done;
    assert.equal(second.error, null);
    assert.equal(second.text, 'echo: two');
    assert.equal(second.nativeSession, session, 'the recorded session is resumed, not replaced');
    assert.equal(client.starts, 2);
    assert.equal(ensures, 2);
    assert.deepEqual(client.leases[1].resumes, [session]);
  });

  it('a daemon whose router is not DSH starts the client on the first DSH worker turn', { concurrency: false }, async (t) => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-bin-'));
    t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
    const fakeDsh = installNodeCommand(binDir, 'dsh', { file: FAKE_DSH });
    const env = await startMockEnv({
      config: { scheduler: 'workers', dshBin: fakeDsh, dshHomeMode: 'isolated', dshSkillRoots: [] },
    });
    try {
      // The instance boots on its codex router; workers run on DSH.
      env.daemon.workerSettings.setRuntime('dsh');
      assert.equal(env.daemon.dshClient.running, false, 'the non-DSH boot runtime starts no DSH process');
      const inbound = env.daemon.store.ingest(chatEvent({
        eventId: 'evt-review-worker', messageId: 'om-review-worker', content: 'do the worker job',
        senderId: 'ou_mockOwner12345',
      })).inbound;
      // The row shape TaskManager takes from an accepted connector event.
      const row = {
        ...inbound,
        event_id: inbound.eventId,
        connector_instance: inbound.connectorInstance,
        scope_key: inbound.scopeKey,
        chat_id: inbound.chatId,
        thread_id: inbound.threadId,
        message_id: inbound.messageId,
        chat_type: inbound.chatType,
        sender_id: inbound.senderId,
      };
      env.daemon.tasks.create({ rows: [row], title: 'DSH worker task', runtime: 'dsh' });
      await env.waitFor(() => ['done', 'failed', 'blocked', 'dropped', 'stopped']
        .includes(env.daemon.tasks.get('t1')?.status), 20_000);
      const task = env.daemon.tasks.get('t1');
      assert.equal(task.runtime, 'dsh', 'the task is not moved off DSH for a passing client failure');
      assert.equal(task.status, 'done', `worker turn result: ${task.summary}`);
      assert.match(task.draft, /echo: /);
      assert.equal(env.daemon.dshClient.running, true);
    } finally {
      await env.stop();
    }
  });

  it('a second same-process DSH worker turn also refuses an unverified migration', { concurrency: false }, async (t) => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-bin-'));
    t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
    const fakeDsh = installNodeCommand(binDir, 'dsh', { file: FAKE_DSH });
    const savedHide = process.env.FAKE_DSH_HIDE_ROUTE_MODELS;
    process.env.FAKE_DSH_HIDE_ROUTE_MODELS = '1';
    let env;
    try {
      env = await startMockEnv({
        config: { scheduler: 'workers', dshBin: fakeDsh, dshHomeMode: 'isolated', dshSkillRoots: [] },
        prepare: (dir) => {
          const legacy = path.join(dir, 'data', 'dsh', 'home', 'profiles', 'sdk', 'cordis.patch.yml');
          fs.mkdirSync(path.dirname(legacy), { recursive: true, mode: 0o700 });
          fs.writeFileSync(legacy, `${JSON.stringify([{ id: 'llm-pi-ai', config: { providers: {
            gateway: { api: 'openai-completions', baseURL: 'http://127.0.0.1:9', models: [{ id: 'test-model', name: 'gateway' }] },
          } } }])}\n`, { mode: 0o600 });
        },
      });
    } finally {
      if (savedHide === undefined) delete process.env.FAKE_DSH_HIDE_ROUTE_MODELS;
      else process.env.FAKE_DSH_HIDE_ROUTE_MODELS = savedHide;
    }
    try {
      env.daemon.workerSettings.setRuntime('dsh');
      const pendingPath = path.join(env.daemon.config.dataDir, 'dsh', 'settings-migration.json');
      const createTask = (eventId, messageId, content) => {
        const inbound = env.daemon.store.ingest(chatEvent({
          eventId, messageId, content, senderId: 'ou_mockOwner12345',
        })).inbound;
        const row = {
          ...inbound,
          event_id: inbound.eventId,
          connector_instance: inbound.connectorInstance,
          scope_key: inbound.scopeKey,
          chat_id: inbound.chatId,
          thread_id: inbound.threadId,
          message_id: inbound.messageId,
          chat_type: inbound.chatType,
          sender_id: inbound.senderId,
        };
        return env.daemon.tasks.create({ rows: [row], title: content, runtime: 'dsh' });
      };
      const waitEnded = (id) => env.waitFor(() => ['done', 'failed', 'blocked', 'dropped', 'stopped']
        .includes(env.daemon.tasks.get(id)?.status), 20_000);
      const lastReport = (id) => env.daemon.tasks.db
        .prepare('SELECT * FROM task_reports WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(id);

      createTask('evt-review-migrate-1', 'om-review-migrate-1', 'first dsh task');
      await waitEnded('t1');
      const first = env.daemon.tasks.get('t1');
      assert.equal(first.status, 'failed');
      assert.match(lastReport('t1')?.summary ?? '', /were written to profile sdk-preset/);
      assert.equal(env.daemon.dshClient.running, true);
      assert.equal(env.daemon.dshMigrated, false);
      assert.equal(fs.existsSync(pendingPath), true, 'the failed verification left its pending record');

      // The client is already running: the second turn must still let the
      // daemon re-check the pending migration instead of skipping it and
      // running on the unverified routes.
      createTask('evt-review-migrate-2', 'om-review-migrate-2', 'second dsh task');
      await waitEnded('t2');
      const second = env.daemon.tasks.get('t2');
      assert.equal(second.status, 'failed', 'the second turn also refuses the unverified migration');
      assert.match(lastReport('t2')?.summary ?? '', /were written to profile sdk-preset/);
      assert.equal(env.daemon.dshMigrated, false);
      assert.equal(fs.existsSync(pendingPath), true);
      assert.equal(second.draft, '');

      // Once the catalogue serves the route, a restarted client's next turn
      // verifies the pending routes, clears the record and runs.
      delete env.daemon.dshClient.launch.env.FAKE_DSH_HIDE_ROUTE_MODELS;
      await env.daemon.dshClient.stop();
      createTask('evt-review-migrate-3', 'om-review-migrate-3', 'third dsh task');
      await waitEnded('t3');
      const third = env.daemon.tasks.get('t3');
      assert.equal(third.status, 'done', `third task: ${third.summary}`);
      assert.match(third.draft, /echo: /);
      assert.equal(env.daemon.dshMigrated, true);
      assert.equal(fs.existsSync(pendingPath), false);
    } finally {
      await env.stop();
    }
  });
});
