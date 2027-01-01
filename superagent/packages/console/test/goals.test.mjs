// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { goalActions, goalLane } from '../console/goals.js';
import { createConsoleServer } from '../src/console/server.mjs';
import { OVConnection } from '../../daemon/src/ov-connection.mjs';
import { startMockEnv, textMessage } from '../../daemon/test/mock-env.mjs';
import { fakeOV } from '../../daemon/test/ov-server-fixture.mjs';

test('goal lanes and controls distinguish backlog, questions, pauses, conflicts and terminal goals', () => {
  assert.equal(goalLane({ status: 'proposed' }), 'backlog');
  assert.equal(goalLane({ status: 'open' }), 'backlog');
  assert.equal(goalLane({ status: 'open', syncError: 'goal_storage' }), 'attention');
  assert.equal(goalLane({ status: 'active' }), 'active');
  assert.equal(goalLane({ status: 'active', syncError: 'goal_conflict' }), 'attention');
  assert.equal(goalLane({ status: 'handing_off' }), 'active');
  assert.deepEqual(goalActions({ status: 'proposed' }), ['start', 'approve', 'cancel']);
  assert.deepEqual(goalActions({ status: 'open' }), ['start', 'cancel']);
  assert.deepEqual(goalActions({ status: 'handing_off' }), ['pause', 'cancel']);
  assert.deepEqual(goalActions({ status: 'needs_user' }), ['answer', 'cancel']);
  assert.deepEqual(goalActions({ status: 'paused' }), ['resume', 'cancel']);
  assert.deepEqual(goalActions({ status: 'blocked' }), ['resume', 'cancel']);
  assert.deepEqual(goalActions({ status: 'active', syncError: 'goal_storage' }), ['retry', 'cancel']);
  for (const status of ['done', 'cancelled']) {
    assert.equal(goalLane({ status }), 'finished');
    assert.deepEqual(goalActions({ status }), []);
  }
});

test('owner chat → automatic steps → authenticated console answer → same OV file and private result', async (t) => {
  const ov = await fakeOV(t);
  const client = new OVConnection({ url: ov.url, user: 'alice' });
  const mock = await startMockEnv({
    config: { scheduler: 'workers', instanceId: 'alpha', httpEnabled: true, host: '127.0.0.1' },
    codex: { behavior: 'goals' }, ovClient: { json: client.json.bind(client) },
  });
  t.after(() => mock.stop());
  const port = mock.daemon.httpServer.address().port;
  const config = path.join(mock.dir, 'config.json');
  const env = { HOME: mock.dir, OV_SUPERAGENT_CONFIG: config };
  fs.writeFileSync(config, JSON.stringify({
    version: 1, env: {}, defaultInstance: 'alpha', agents: [{ id: 'alpha', port, displayName: 'Alpha', profile: 'cli_alpha',
      scheduler: 'workers', connectors: ['lark'], channel: 'lark', model: 'mock', dataDir: mock.config.dataDir, workspace: mock.config.workspace, ovConfig: mock.config.openVikingConfigPath }],
  }));
  const apiKey = 'test-api-key';
  const web = await createConsoleServer({ host: '127.0.0.1', port: 0, env, apiKey });
  t.after(() => web.close());
  const baseUrl = web.url.replace(/\/$/, '');
  const viewer = createConsoleClient({ baseUrl }).instance('alpha');
  const api = createConsoleClient({ baseUrl, apiKey }).instance('alpha');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/console/goals`)).status, 403);
  await assert.rejects(viewer.goals(), { status: 401 });
  const local = await createConsoleServer({ host: '127.0.0.1', port: 0, env, apiKey: '' });
  t.after(() => local.close());
  const readOnly = createConsoleClient({ baseUrl: local.url.replace(/\/$/, '') }).instance('alpha');
  assert.deepEqual(await readOnly.goals(), { enabled: true, writable: false, goals: [] });
  await assert.rejects(readOnly.changeGoal({ action: 'create', text: 'no authorization' }), { status: 403, code: 'api_key_required' });
  assert.match(await (await fetch(local.url)).text(), /#\/goals/);
  assert.match(await (await fetch(new URL('goals.js', local.url))).text(), /export function goalView/);
  const send = (id, text) => mock.receive(textMessage({ messageId: 'om-' + id, text, senderId: 'ou_mockOwner12345' }));
  const { goal: createdGoal } = await api.changeGoal({ action: 'create', text: 'verify the import', limit: 4 });
  assert.equal(createdGoal.id, 't1');
  await mock.waitFor(() => mock.daemon.goals.current('t1').status === 'needs_user', 20_000);
  const { goals: [goal], writable } = await api.goals();
  assert.equal(writable, true);
  assert.equal(goal.status, 'needs_user');
  assert.equal(goal.turns, 2);
  assert.equal(goal.question, 'Which target?');
  assert.match(goal.progress[0], /12 checks passed/);
  const answer = { action: 'answer', id: goal.id, text: 'use staging' };
  await assert.rejects(api.changeGoal(answer), { status: 400 });
  await assert.rejects(api.changeGoal({ ...answer, revision: 1 }), { status: 409, code: 'goal_stale' });
  await api.changeGoal({ ...answer, revision: goal.revision });
  await mock.waitForReply(/Goal verified/, 20_000);
  await mock.waitFor(() => !mock.daemon.goals.list()[0].pending);
  const { goals: [result] } = await api.goals();
  assert.equal(result.id, goal.id);
  assert.equal(result.status, 'done');
  assert.equal(result.result, 'Goal verified');
  assert.equal(result.turns, 3);
  const worker = await api.task(goal.id);
  assert.equal(worker.isGoal, true);
  assert.equal(worker.title, 'verify the import');
  assert.equal(worker.status, 'done');
  assert.equal(worker.finalReport.draft, result.result);
  assert.deepEqual(worker.reports.map((report) => report.state), ['done', 'needs_user', 'done']);
  assert.deepEqual((await api.tasks()).tasks, []);
  assert.equal(mock.codexInput().filter(({ method }) => method === 'exec').length, 3);
  assert.equal(mock.codexInput().some(({ method }) => method === 'tool-error'), false);
  const file = ov.state.files.get(goal.uri.replace('viking://~', 'viking://user/alice'));
  assert.match(file, /status: done/);
  assert.match(file, /Which target\? → use staging/);
  assert.match(file, /staging checks passed/);
  assert.match(file, /Goal verified/);
  assert.equal(ov.state.requests.some(({ body }) => Number.isSafeInteger(body?.expected_timestamp_version)), true);
  const created = await api.changeGoal({ action: 'create', text: '从管理台发起，验证结果', limit: 1 });
  assert.equal(created.goal.id, 't2');
  await mock.waitFor(() => mock.daemon.goals.current('t2').status === 'paused', 20_000);
  assert.deepEqual((await api.tasks()).tasks, []);
  const status = await api.status();
  assert.equal(status.tasks.waiting, 0);
  assert.equal(status.tasks.waitingPreview, null);
  send('status', '/tasks t2');
  await mock.waitForReply(/\/tasks resume t2/, 10_000);
  send('cancel', '/tasks stop t2');
  await mock.waitFor(() => mock.daemon.goals.current('t2').status === 'cancelled');
  assert.equal((await api.goals()).goals.find(({ id }) => id === 't2').status, 'cancelled');
  const backlog = await api.changeGoal({ action: 'create', status: 'open', text: '先放进待办池，等主人启动', limit: 2 });
  assert.equal(backlog.goal.id, 't3');
  assert.equal(backlog.goal.status, 'open');
  await mock.waitFor(() => !mock.daemon.goals.list().find(({ id }) => id === 't3').pending);
  assert.equal(mock.daemon.goals.current('t3').status, 'open');
  const started = await api.changeGoal({ action: 'start', id: 't3', revision: backlog.goal.revision, limit: 1 });
  assert.equal(started.goal.status, 'active');
  await mock.waitFor(() => mock.daemon.goals.current('t3').status === 'paused', 20_000);
});
