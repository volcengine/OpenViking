// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

const TOKEN = 'runtime-token';
const OWNER = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-task-guards-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new Store(path.join(dir, 'state.sqlite3'), logger);
  store.initializeCognition('dsh', TOKEN);
  const config = { workspace, dataDir: dir, tempDir: path.join(dir, 'tmp'), scheduler: 'workers', channel: 'lark', connectors: ['lark'] };
  const runtime = { hasTurnInput: () => true, snapshot: () => ({ runtime: 'dsh', model: 'm', effort: '', work: { turnInProgress: true } }) };
  const inbox = new MessageInbox({ db: store.db, runtime });
  const executor = { supports: () => true, start: () => ({ done: new Promise(() => {}), stop() {}, checkInputs() {} }) };
  const tasks = new TaskManager({ db: store.db, config, executor, inbox, lineFor: (r) => r.text ?? '' });
  const service = new ActionService({
    config, store, logger, hasTurnInput: () => true,
    connectors: fakeConnectors({ ids: ['lark'], owners: { lark: OWNER } }),
  });
  service.tasks = tasks;
  t.after(() => { tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let idx = 0;
  const ingest = ({ eventId, chatId = 'oc_p2p', chatType = 'p2p', text = 'hi' }) => {
    idx += 1;
    const ev = chatEvent({ eventId, messageId: `om_${idx}`, chatId, chatType, senderId: OWNER.id, text });
    store.ingest(ev);
    return service.taskInputs([eventId])[0];
  };
  return { store, tasks, service, ingest };
}

describe('task create/route/stay_silent/fork regression guards', () => {
  it('rejects mixing trigger_ids from different chats or already-delivered history in task_create', async (t) => {
    const { store, service, ingest } = setup(t);
    ingest({ eventId: 'evt_old_group', chatId: 'oc_group', chatType: 'group', text: 'rules' });
    ingest({ eventId: 'evt_new_p2p', chatId: 'oc_p2p', chatType: 'p2p', text: 'question' });
    await assert.rejects(
      () => service.taskCreate({ trigger_ids: ['evt_old_group', 'evt_new_p2p'], title: 'mixed chats' }),
      (err) => err.code === 'other_chat',
    );
    const oldP2p = ingest({ eventId: 'evt_old_p2p', chatId: 'oc_p2p', chatType: 'p2p', text: 'old done' });
    store.recordDecision({ row: oldP2p, outcome: 'delivered' });
    await assert.rejects(
      () => service.taskCreate({ trigger_ids: ['evt_old_p2p', 'evt_new_p2p'], title: 'mixed delivered' }),
      (err) => err.code === 'already_delivered',
    );
  });

  it('reports routed=0 instead of fake Routed 1 input(s) when task_route receives only duplicate trigger_ids', async (t) => {
    const { tasks, service, ingest } = setup(t);
    const req = ingest({ eventId: 'evt_req', chatId: 'oc_p2p', chatType: 'p2p', text: 'do work' });
    tasks.create({ rows: [req], title: 'Work', runtime: 'dsh' });
    tasks.setStatus('t1', 'done');
    const res = await service.taskRoute({ task_id: 't1', trigger_ids: ['evt_req'], role: 'owner' });
    assert.equal(res.data.routed, 0);
    assert.match(res.text, /No new inputs routed to t1/);
    assert.equal(tasks.get('t1').status, 'done');
  });

  it('does not settle reports when stay_silent returns duplicate', async (t) => {
    const { store, tasks, service, ingest } = setup(t);
    const req = ingest({ eventId: 'evt_dup', chatId: 'oc_p2p', chatType: 'p2p', text: 'do work' });
    tasks.create({ rows: [req], title: 'Work', runtime: 'dsh' });
    tasks.report('t1', { state: 'done', draft: 'final answer' });
    tasks.setStatus('t1', 'done');
    store.recordDecision({ row: req, outcome: 'delivered' });
    const res = await service.call('stay_silent', { decision_id: 'evt_dup', task_ids: ['t1'], reason: 'duplicate test' }, { authority: TOKEN });
    assert.equal(res.data?.duplicate, true);
    assert.equal(res.data?.delivered, true);
    const report = store.db.prepare('SELECT d.settled_by FROM task_reports r JOIN task_report_deliveries d ON d.report_id = r.id WHERE r.task_id = ?').get('t1');
    assert.equal(report?.settled_by ?? null, null, 'delivered-duplicate stay_silent must not swallow pending task report');
  });

  it('does not natively fork a parent session from a different chat', (t) => {
    const { tasks, ingest } = setup(t);
    const r1 = ingest({ eventId: 'evt_g1', chatId: 'oc_group', chatType: 'group', text: 'jira' });
    const r2 = ingest({ eventId: 'evt_p1', chatId: 'oc_p2p', chatType: 'p2p', text: 'dsh' });
    const t1 = tasks.create({ rows: [r1], title: 'Parent', runtime: 'dsh' });
    tasks.db.prepare('UPDATE tasks SET native_session = ?, turns = 1, status = ? WHERE id = ?').run('sess-1', 'done', t1.id);
    const t2 = tasks.create({ rows: [r2], title: 'Child', runtime: 'dsh', parent: t1.id });
    assert.equal(tasks.forkSource(t2), null);
    assert.match(tasks.parentBrief(t2).join('\n'), /Never re-answer t1/);
  });
});
