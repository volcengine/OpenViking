// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { TeamBoard, TeamBoards } from '../src/team-board.mjs';

function board(t, { workspace = null, maxTasks } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'team.json');
  return { dir, file, board: new TeamBoard({ file, taskId: 't1', workspace: workspace ?? dir, ...(maxTasks ? { maxTasks } : {}) }) };
}

describe('TeamBoard', () => {
  it('numbers tasks, keeps them open until claimed, and shows the roster', (t) => {
    const { board: b } = board(t);
    const created = b.create({ title: 'Parse the remaining pages', description: 'pages 40-52' });
    assert.equal(created.task.id, 'task-1');
    assert.equal(created.task.status, 'open');
    assert.equal(created.task.owner, null);
    assert.equal(created.task.ready, true);
    b.registerMember('parser');
    const listed = b.list();
    assert.equal(listed.total, 1);
    assert.deepEqual(listed.members, ['parser']);
    assert.match(listed.tasks[0].title, /Parse the remaining pages/);
  });

  it('refuses a claim before its dependencies are done, then allows it', (t) => {
    const { board: b } = board(t);
    b.create({ title: 'first' });
    b.create({ title: 'second', depends_on: ['task-1'] });
    assert.equal(b.list().tasks[1].ready, false);
    assert.throws(() => b.update({ id: 'task-2', expected_revision: 1, status: 'in_progress' }, { actor: 'worker', lead: false }),
      (error) => error.code === 'TEAM_TASK_NOT_READY');
    b.update({ id: 'task-1', expected_revision: 1, status: 'in_progress' }, { actor: 'a', lead: false });
    b.update({ id: 'task-1', expected_revision: 2, status: 'done' }, { actor: 'a', lead: false });
    const claimed = b.update({ id: 'task-2', expected_revision: 1, status: 'in_progress' }, { actor: 'b', lead: false });
    assert.equal(claimed.task.owner, 'b');
    assert.equal(claimed.task.status, 'in_progress');
  });

  it('is compare-and-set: a stale revision cannot overwrite a newer change', (t) => {
    const { board: b } = board(t);
    b.create({ title: 'x' });
    b.update({ id: 'task-1', expected_revision: 1, status: 'in_progress' }, { actor: 'a', lead: false });
    assert.throws(() => b.update({ id: 'task-1', expected_revision: 1, status: 'done' }, { actor: 'a', lead: false }),
      (error) => error.code === 'TEAM_TASK_STALE_REVISION');
    assert.equal(b.get({ id: 'task-1' }).task.revision, 2);
  });

  it('lets only the owner or the Lead change an owned task', (t) => {
    const { board: b } = board(t);
    b.create({ title: 'x' });
    b.update({ id: 'task-1', expected_revision: 1, status: 'in_progress' }, { actor: 'a', lead: false });
    assert.throws(() => b.update({ id: 'task-1', expected_revision: 2, status: 'done' }, { actor: 'b', lead: false }),
      (error) => error.code === 'TEAM_TASK_UNAUTHORIZED');
    // Only the Lead reassigns.
    assert.throws(() => b.update({ id: 'task-1', expected_revision: 2, owner: 'b' }, { actor: 'a', lead: false }),
      (error) => error.code === 'TEAM_TASK_UNAUTHORIZED');
    const reassigned = b.update({ id: 'task-1', expected_revision: 2, owner: 'b' }, { actor: 'lead', lead: true });
    assert.equal(reassigned.task.owner, 'b');
    const done = b.update({ id: 'task-1', expected_revision: 3, status: 'done' }, { actor: 'b', lead: false });
    assert.equal(done.task.status, 'done');
  });

  it('reports write scope overlap with in-progress work without blocking the claim', (t) => {
    const { board: b } = board(t);
    b.create({ title: 'a', write_scopes: ['src/parser'] });
    b.update({ id: 'task-1', expected_revision: 1, status: 'in_progress' }, { actor: 'a', lead: false });
    const created = b.create({ title: 'b', write_scopes: ['src/parser/pages.mjs'] });
    assert.match(created.warnings.join(' '), /task-1/);
    assert.equal(created.task.status, 'open');
  });

  it('refuses dependency cycles and self-dependencies', (t) => {
    const { board: b } = board(t);
    b.create({ title: 'a' });
    b.create({ title: 'b', depends_on: ['task-1'] });
    assert.throws(() => b.update({ id: 'task-1', expected_revision: 1, depends_on: ['task-2'] }, { lead: true }),
      (error) => error.code === 'TEAM_TASK_INVALID');
    assert.throws(() => b.update({ id: 'task-1', expected_revision: 1, depends_on: ['task-1'] }, { lead: true }),
      (error) => error.code === 'TEAM_TASK_INVALID');
  });

  it('keeps the board across a reload and caps its size', (t) => {
    const { file, board: b } = board(t, { maxTasks: 2 });
    b.create({ title: 'a' });
    b.create({ title: 'b' });
    assert.throws(() => b.create({ title: 'c' }), (error) => error.code === 'TEAM_TASK_LIMIT');
    const reopened = new TeamBoard({ file, taskId: 't1' });
    assert.equal(reopened.list().total, 2);
    assert.equal(reopened.list().tasks[1].id, 'task-2');
  });

  it('opens one board per task under its own directory', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-boards-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const boards = new TeamBoards({ root: path.join(dir, 'workers') });
    boards.board('t1').create({ title: 'one' });
    boards.board('t2').create({ title: 'two' });
    assert.equal(boards.board('t1').list().total, 1);
    assert.equal(boards.board('t2').list().tasks[0].title, 'two');
    assert.ok(fs.existsSync(path.join(dir, 'workers', 't1', 'team.json')));
  });
});
