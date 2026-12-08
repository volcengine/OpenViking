// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ANSWER_CHARS, CONTROL_TOKEN_HEADER, ControlError, consoleAnswerLine, controlSocketPath, controlTokenPath, createControl,
  requestControl, startControlApi, stopControlApi,
} from '../src/control-api.mjs';
import { supportsFileModes } from '../src/platform/index.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// A TaskManager as far as the control socket uses it.
function fakeTasks(rows) {
  const tasks = new Map(rows.map((row) => [row.id, { ...row }]));
  const calls = [];
  return {
    calls,
    get: (id) => tasks.get(id) ?? null,
    isLive: (task) => !['done', 'blocked', 'dropped', 'failed', 'stopped'].includes(task.status),
    stop(id, reason) { calls.push(['stop', id, reason]); tasks.get(id).status = 'stopped'; return tasks.get(id); },
    answer(id, line) {
      if (tasks.get(id).status !== 'waiting') throw Object.assign(new Error('not waiting'), { code: 'not_waiting' });
      calls.push(['answer', id, line]);
      tasks.get(id).status = 'queued';
      return tasks.get(id);
    },
  };
}

function controlWith(tasks) {
  return createControl({ store: { db: null }, tasks, actions: {}, config: { maxReplyChars: 1_000 }, logger, now: () => Date.UTC(2026, 11, 8, 3, 10) });
}

const refused = (status, code) => (error) => error instanceof ControlError && error.status === status && error.code === code;

describe('instance control', () => {
  it('stops a live task as /tasks stop does, and refuses one that ended or is not there', () => {
    const tasks = fakeTasks([{ id: 't1', status: 'running' }, { id: 't2', status: 'done' }]);
    const control = controlWith(tasks);
    assert.deepEqual(control.stopTask({ task_id: 't1' }), { id: 't1', status: 'stopped' });
    assert.deepEqual(tasks.calls, [['stop', 't1', 'console']]);
    assert.throws(() => control.stopTask({ task_id: 't1' }), refused(409, 'task_ended'));
    assert.throws(() => control.stopTask({ task_id: 't2' }), refused(409, 'task_ended'));
    assert.throws(() => control.stopTask({ task_id: 't9' }), refused(404, 'task_not_found'));
    assert.throws(() => control.stopTask({ task_id: '../t1' }), refused(400, 'invalid_task'));
    assert.throws(() => control.stopTask({}), refused(400, 'invalid_task'));
    assert.throws(() => controlWith(null).stopTask({ task_id: 't1' }), refused(409, 'tasks_disabled'));
  });

  it('answers a waiting task with one line that says where it was written', () => {
    const tasks = fakeTasks([{ id: 't1', status: 'waiting' }, { id: 't2', status: 'running' }]);
    const control = controlWith(tasks);
    assert.throws(() => control.answerTask({ task_id: 't1', text: '  ' }), refused(400, 'invalid_text'));
    assert.throws(() => control.answerTask({ task_id: 't1', text: 'x'.repeat(ANSWER_CHARS + 1) }), refused(400, 'text_too_long'));
    assert.throws(() => control.answerTask({ task_id: 't2', text: '好' }), refused(409, 'not_waiting'));
    assert.deepEqual(control.answerTask({ task_id: 't1', text: ' 生产环境\n先看日志 ' }), { id: 't1', status: 'queued' });
    const [[, , line]] = tasks.calls;
    assert.equal(line, consoleAnswerLine('生产环境\n先看日志', Date.UTC(2026, 11, 8, 3, 10)));
    assert.match(line, /^\[source=console time=2026-12-08T03:10Z from=console\] 生产环境/);
    assert.equal(line.includes('\n'), false, 'an answer cannot start a line of its own');
    assert.throws(() => control.answerTask({ task_id: 't1', text: '再答一次' }), refused(409, 'not_waiting'));
  });

  it('serves its operations on a private socket, to whoever holds the token of this run', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const socketPath = controlSocketPath(dataDir);
    const tokenPath = controlTokenPath(dataDir);
    const seen = [];
    const control = {
      stopTask: (body) => { seen.push(body); return { id: body.task_id, status: 'stopped' }; },
      answerTask: () => { throw new ControlError(409, 'not_waiting'); },
      settleApproval: async () => { throw new Error('smtp exploded'); },
    };
    const server = await startControlApi({ socketPath, tokenPath, control, logger });
    t.after(() => stopControlApi(server).catch(() => {}));
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.match(token, /^[0-9a-f]{64}$/);
    if (supportsFileModes) {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    }
    const endpoint = { socketPath, token };
    assert.deepEqual(await requestControl(endpoint, '/v1/tasks/stop', { task_id: 't1' }),
      { status: 200, body: { ok: true, result: { id: 't1', status: 'stopped' } } });
    assert.deepEqual(seen, [{ task_id: 't1' }]);
    // What the instance refuses comes back with its code; what breaks in it says no more than that.
    assert.deepEqual(await requestControl(endpoint, '/v1/tasks/answer', { task_id: 't1', text: 'x' }), { status: 409, body: { ok: false, error: 'not_waiting' } });
    assert.deepEqual(await requestControl(endpoint, '/v1/approvals/settle', { id: '1', verb: 'send' }), { status: 500, body: { ok: false, error: 'internal_error' } });
    assert.deepEqual(await requestControl(endpoint, '/v1/unknown', {}), { status: 404, body: { ok: false, error: 'not_found' } });
    assert.deepEqual(await requestControl({ socketPath, token: 'f'.repeat(64) }, '/v1/tasks/stop', { task_id: 't1' }), { status: 401, body: { ok: false, error: 'unauthorized' } });
    assert.deepEqual(await requestControl({ socketPath, token: '' }, '/v1/tasks/stop', { task_id: 't1' }), { status: 401, body: { ok: false, error: 'unauthorized' } });
    assert.equal(seen.length, 1);

    // Not a JSON object, and not a POST.
    const raw = (method, body) => new Promise((resolve, reject) => {
      const request = http.request({ socketPath, path: '/v1/tasks/stop', method, headers: { [CONTROL_TOKEN_HEADER]: token } }, (response) => {
        let output = '';
        response.on('data', (chunk) => { output += chunk; });
        response.on('end', () => resolve([response.statusCode, JSON.parse(output).error]));
      });
      request.once('error', reject);
      request.end(body);
    });
    assert.deepEqual(await raw('POST', '[1]'), [400, 'invalid_body']);
    assert.deepEqual(await raw('POST', '{"task_id":"t1","task_id":"t2"}'), [400, 'invalid_body']);
    assert.deepEqual(await raw('GET', ''), [404, 'not_found']);

    await stopControlApi(server);
    assert.equal(fs.existsSync(tokenPath), false, 'the token ends with the run');
    await assert.rejects(requestControl(endpoint, '/v1/tasks/stop', { task_id: 't1' }));

    // A second run has a token of its own: the first one opens nothing.
    const again = await startControlApi({ socketPath, tokenPath, control, logger });
    t.after(() => stopControlApi(again));
    assert.equal((await requestControl(endpoint, '/v1/tasks/stop', { task_id: 't1' })).status, 401);
  });
});
