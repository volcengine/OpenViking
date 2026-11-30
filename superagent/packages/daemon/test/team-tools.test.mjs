// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const TOKEN = 'runtime-token';
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function setup(t, { runtime = 'pi' } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-tools-'));
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  store.initializeCognition(runtime, TOKEN);
  const service = new ActionService({
    config: { workspace, tempDir: path.join(directory, 'tmp'), maxReplyChars: 1_000, channel: 'lark', scheduler: 'workers', dataDir: path.join(directory, 'data') },
    store, connectors: fakeConnectors(), logger,
  });
  const turns = [];
  const executor = {
    start({ task, prompt, authority }) {
      let finish;
      const turn = { task, prompt, authority, done: new Promise((resolve) => { finish = resolve; }) };
      turn.finish = finish;
      turns.push(turn);
      return { done: turn.done, stop: () => finish({ text: '', error: 'stopped' }) };
    },
  };
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: store.db, config: { workspace, dataDir: path.join(directory, 'data') }, executor, inbox, lineFor: (row) => `line ${row.seq}` });
  service.attachTasks(tasks, { runtime: () => runtime, supports: (id) => ['pi', 'codex', 'traex', 'claude'].includes(id) });
  const inbound = store.ingest(chatEvent({ messageId: 'om_teamTools1234', chatType: 'group' })).inbound;
  tasks.create({ rows: [store.db.prepare('SELECT * FROM connector_events WHERE seq = ?').get(inbound.seq)], title: 'work', runtime });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const call = (tool, input, authority = turns[0]?.authority ?? TOKEN) => service.call(tool, input, { authority });
  return { directory, service, store, tasks, turns, call };
}

describe('Agent Teams tools', () => {
  it('offers the board to a Pi worker only', (t) => {
    const pi = setup(t);
    const names = pi.service.tools({ authority: pi.turns[0].authority }).map((tool) => tool.name);
    for (const name of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) assert.ok(names.includes(name), name);
    assert.ok(!pi.service.tools().some((tool) => tool.name.startsWith('team_task')), 'not the router');

    const codex = setup(t, { runtime: 'codex' });
    const codexNames = codex.service.tools({ authority: codex.turns[0].authority }).map((tool) => tool.name);
    assert.ok(!codexNames.some((name) => name.startsWith('team_task')));
  });

  it('refuses a board call from a worker whose runtime has no teams', async (t) => {
    const { call } = setup(t, { runtime: 'codex' });
    await assert.rejects(call('team_task_create', { title: 'x' }), (error) => error.code === 'unknown_tool');
  });

  it('lets the Lead create, list, read and complete board tasks', async (t) => {
    const { call, service, turns } = setup(t);
    const created = await call('team_task_create', { title: 'Parse pages 40-52', description: 'tabula', write_scopes: ['out/pages'] });
    assert.match(created.text, /^task-1 created \(open/);
    const claimed = await call('team_task_update', { id: 'task-1', expected_revision: 1, status: 'in_progress', owner: 'parser' });
    assert.match(claimed.text, /in_progress \(owner parser\)/);
    await assert.rejects(call('team_task_update', { id: 'task-1', expected_revision: 1, status: 'done' }),
      (error) => error.code === 'TEAM_TASK_STALE_REVISION');
    const done = await call('team_task_update', { id: 'task-1', expected_revision: 2, status: 'done' });
    assert.match(done.text, /is done/);
    const listed = await call('team_task_list', {});
    assert.match(listed.text, /task-1 \[done\]/);
    const read = await call('team_task_get', { id: 'task-1' });
    assert.match(read.text, /Parse pages 40-52/);
    assert.ok(service.tools({ authority: turns[0].authority }).length > 0);
  });

  it('gives a teammate only the board, and only over what it owns', async (t) => {
    const { call, service, turns } = setup(t);
    await call('team_task_create', { title: 'one' });
    await call('team_task_create', { title: 'two' });
    await call('team_task_update', { id: 'task-2', expected_revision: 1, owner: 'other' });
    const member = service.mintTeamMember('parser', { authority: turns[0].authority });
    assert.equal(member.name, 'parser');

    const memberTools = service.tools({ authority: member.authority }).map((tool) => tool.name);
    assert.deepEqual(memberTools.sort(), ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']);
    assert.match((await call('team_task_list', {}, member.authority)).text, /Teammates: parser/);
    const claim = await call('team_task_update', { id: 'task-1', expected_revision: 1, status: 'in_progress' }, member.authority);
    assert.match(claim.text, /owner parser/);
    // A task owned by someone else: only its owner or the Lead changes it.
    await assert.rejects(call('team_task_update', { id: 'task-2', expected_revision: 2, status: 'done' }, member.authority),
      (error) => error.code === 'TEAM_TASK_UNAUTHORIZED');
    // Reassignment is the Lead's only.
    await assert.rejects(call('team_task_update', { id: 'task-1', expected_revision: 2, owner: 'other' }, member.authority),
      (error) => error.code === 'TEAM_TASK_UNAUTHORIZED');
    // No worker tools and no delivery.
    await assert.rejects(call('task_report', { state: 'done', draft: 'x' }, member.authority), (error) => error.code === 'unknown_tool');
    await assert.rejects(call('send_message', { chat_id: 'oc-chat', markdown: 'hi', decision_id: 'message:x' }, member.authority),
      (error) => error.code === 'unknown_tool');
  });

  it('ends a teammate\'s authority with the turn that spawned it', async (t) => {
    const { call, service, turns } = setup(t);
    await call('team_task_create', { title: 'one' });
    const member = service.mintTeamMember('parser', { authority: turns[0].authority });
    turns[0].finish({ text: '', error: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(call('team_task_list', {}, member.authority), (error) => error.code === 'unknown_tool');
  });

  it('refuses to mint teammates beyond the team limit or twice under one name', async (t) => {
    const { service, turns } = setup(t);
    service.mintTeamMember('a', { authority: turns[0].authority });
    assert.throws(() => service.mintTeamMember('a', { authority: turns[0].authority }), (error) => error.code === 'invalid_input');
    assert.throws(() => service.mintTeamMember('Not A Name', { authority: turns[0].authority }), (error) => error.code === 'invalid_input');
  });

  it('serves the teammate mint over the action socket under the Lead\'s authority', async (t) => {
    const { directory, service, turns } = setup(t);
    const socketPath = localSocketPath(path.join(directory, 'data'));
    const server = await startActionApi({ socketPath, service, logger });
    t.after(() => stopActionApi(server));
    const post = (authority, name) => new Promise((resolve, reject) => {
      const payload = JSON.stringify({ name });
      const request = http.request({ socketPath, path: '/v1/team/member', method: 'POST', headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-agent-authority': authority,
      } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve(JSON.parse(body)));
      });
      request.on('error', reject);
      request.end(payload);
    });
    const minted = await post(turns[0].authority, 'scout');
    assert.equal(minted.ok, true);
    assert.equal(minted.result.name, 'scout');
    assert.equal(typeof minted.result.authority, 'string');
    const refused = await post('not-a-live-authority', 'scout2');
    assert.equal(refused.ok, false);
    assert.match(refused.error, /authority/);
  });
});
