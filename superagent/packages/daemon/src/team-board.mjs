// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';

// A durable shared task board for the Agent Teams of one task.
//
// DeepSeek Harness gives a subagent tree a board its members create, claim
// and complete tasks on (`@deepseek-ai/dsh-agent-team`). The board is the
// coordination surface: it holds what is left to do, who does it, what must
// come first, and which files a task plans to touch, so members work on
// disjoint scopes instead of discovering an overlap by writing it twice.
//
// Here the team is the Pi worker's turn: the worker is the Lead, and the
// teammates it spawns (pi-team-extension.mjs) are members. All of them reach
// this board through the Core, so one process owns every mutation and every
// change is compare-and-set: a member that read revision 3 cannot overwrite
// the change revision 4 saved.
//
// The board lives beside the task's sessions in `<dataDir>/workers/<task>/team.json`
// so a later turn of the same task continues it, and the task's own directory
// clean-up removes it with the rest.

export const TEAM_MAX_TASKS = 256;
export const TEAM_TASK_STATUSES = Object.freeze(['open', 'in_progress', 'done']);
const TEAM_MAX_DEPTH = 1;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const TASK_ID = /^task-[0-9]{1,6}$/;

function teamError(code, message) {
  return Object.assign(new Error(message), { code });
}

function oneLine(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeScope(scope, workspace) {
  const raw = String(scope ?? '').trim().replaceAll('\\', '/');
  if (!raw) return '';
  const relative = path.isAbsolute(raw) && workspace ? path.relative(workspace, raw) : raw;
  return (relative || '.').replace(/^\.\//, '').replace(/\/+$/, '');
}

function scopesOverlap(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function view(task, tasks) {
  const byId = new Map(tasks.map((row) => [row.id, row]));
  const ready = task.status === 'open' && task.depends_on.every((id) => byId.get(id)?.status === 'done');
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    status: task.status,
    owner: task.owner,
    depends_on: [...task.depends_on],
    write_scopes: [...task.write_scopes],
    revision: task.revision,
    ready,
    updated_at: task.updated_at,
  };
}

// One task's board. Created on demand and kept in memory while the daemon
// runs; every mutation rewrites the file before it returns, so a daemon that
// restarts reads the state the last committed change left.
export class TeamBoard {
  constructor({ file, taskId, workspace = null, now = Date.now, maxTasks = TEAM_MAX_TASKS }) {
    Object.assign(this, { file, taskId, workspace, now, maxTasks });
    this.state = this.#load();
  }

  #empty() {
    return { version: 1, next: 1, members: [], tasks: [] };
  }

  #load() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return this.#empty();
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return this.#empty(); }
    const state = this.#empty();
    state.next = Number.isInteger(parsed?.next) && parsed.next > 0 ? parsed.next : 1;
    state.members = Array.isArray(parsed?.members) ? parsed.members.filter((name) => typeof name === 'string') : [];
    state.tasks = Array.isArray(parsed?.tasks) ? parsed.tasks
      .filter((task) => TASK_ID.test(String(task?.id ?? '')))
      .map((task) => ({
        id: task.id,
        title: String(task.title ?? ''),
        description: String(task.description ?? ''),
        status: TEAM_TASK_STATUSES.includes(task.status) ? task.status : 'open',
        owner: typeof task.owner === 'string' && task.owner ? task.owner : null,
        depends_on: Array.isArray(task.depends_on) ? task.depends_on.filter((id) => TASK_ID.test(String(id))) : [],
        write_scopes: Array.isArray(task.write_scopes) ? task.write_scopes.filter((scope) => typeof scope === 'string') : [],
        revision: Number.isInteger(task.revision) && task.revision > 0 ? task.revision : 1,
        created_at: Number.isFinite(task.created_at) ? task.created_at : this.now(),
        updated_at: Number.isFinite(task.updated_at) ? task.updated_at : this.now(),
      })) : [];
    return state;
  }

  #save() {
    const directory = path.dirname(this.file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  #find(id) {
    if (!TASK_ID.test(String(id ?? ''))) throw teamError('TEAM_TASK_INVALID', `${oneLine(id, 40)} is not a board task id (task-1, task-2, …)`);
    const task = this.state.tasks.find((row) => row.id === id);
    if (!task) throw teamError('TEAM_TASK_NOT_FOUND', `no board task ${id}`);
    return task;
  }

  #validateName(name, what) {
    const value = String(name ?? '').trim();
    if (!NAME.test(value)) throw teamError('TEAM_TASK_INVALID', `${what} must match ${NAME.source} (lowercase letters, digits, dashes)`);
    return value;
  }

  #validateScopes(scopes) {
    if (scopes === undefined) return undefined;
    if (!Array.isArray(scopes) || scopes.length > 20) throw teamError('TEAM_TASK_INVALID', 'write_scopes must hold at most 20 paths');
    return scopes.map((scope) => {
      const value = normalizeScope(scope, this.workspace);
      if (!value || value.startsWith('..')) throw teamError('TEAM_TASK_INVALID', `write scope ${oneLine(scope, 60)} is outside the workspace`);
      return value;
    });
  }

  #validateDependencies(dependsOn, self = null) {
    if (dependsOn === undefined) return undefined;
    if (!Array.isArray(dependsOn) || dependsOn.length > 20) throw teamError('TEAM_TASK_INVALID', 'depends_on must hold at most 20 task ids');
    const ids = [...new Set(dependsOn.map((id) => String(id)))];
    for (const id of ids) {
      this.#find(id);
      if (self && id === self) throw teamError('TEAM_TASK_INVALID', `${self} cannot depend on itself`);
    }
    this.#assertAcyclic();
    return ids;
  }

  // Dependencies come from the model, so a cycle must be refused before it
  // makes every task in it unready forever.
  #assertAcyclic() {
    const byId = new Map(this.state.tasks.map((task) => [task.id, task]));
    const visiting = new Set();
    const done = new Set();
    const visit = (task) => {
      if (done.has(task.id)) return;
      if (visiting.has(task.id)) throw teamError('TEAM_TASK_INVALID', `dependency cycle through ${task.id}`);
      visiting.add(task.id);
      for (const id of task.depends_on) {
        const next = byId.get(id);
        if (next) visit(next);
      }
      visiting.delete(task.id);
      done.add(task.id);
    };
    for (const task of this.state.tasks) visit(task);
  }

  #overlaps(task) {
    const warnings = [];
    for (const other of this.state.tasks) {
      if (other.id === task.id || other.status !== 'in_progress') continue;
      for (const scope of other.write_scopes) {
        for (const mine of task.write_scopes) {
          if (scopesOverlap(scope, mine)) warnings.push(`${other.id} (${other.owner ?? 'unowned'}) is working on ${oneLine(scope, 80)}`);
        }
      }
    }
    return [...new Set(warnings)];
  }

  registerMember(name) {
    const value = this.#validateName(name, 'a teammate name');
    if (!this.state.members.includes(value)) {
      this.state.members.push(value);
      this.#save();
    }
    return value;
  }

  members() {
    return [...this.state.members];
  }

  create({ title, description = '', owner = null, depends_on, write_scopes }, { actor = 'lead' } = {}) {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) throw teamError('TEAM_TASK_INVALID', 'title is required');
    const dependencies = this.#validateDependencies(depends_on) ?? [];
    const scopes = this.#validateScopes(write_scopes) ?? [];
    if (this.state.tasks.length >= this.maxTasks) {
      throw teamError('TEAM_TASK_LIMIT', `the board holds at most ${this.maxTasks} tasks; complete and reopen none to add more`);
    }
    const ownerName = owner ? this.#validateName(owner, 'owner') : null;
    const at = this.now();
    const task = {
      id: `task-${this.state.next}`,
      title: oneLine(cleanTitle, 200),
      description: String(description ?? '').trim(),
      status: ownerName ? 'in_progress' : 'open',
      owner: ownerName,
      depends_on: dependencies,
      write_scopes: scopes,
      revision: 1,
      created_at: at,
      updated_at: at,
    };
    if (ownerName && dependencies.some((id) => this.#find(id).status !== 'done')) {
      throw teamError('TEAM_TASK_NOT_READY', `cannot assign ${task.id} before ${dependencies.join(', ')} is done`);
    }
    this.state.next += 1;
    this.state.tasks.push(task);
    this.#save();
    return { task: view(task, this.state.tasks), warnings: this.#overlaps(task) };
  }

  list({ status = null, owner = null, unowned = null, limit = 50 } = {}) {
    if (status && !TEAM_TASK_STATUSES.includes(status)) throw teamError('TEAM_TASK_INVALID', `status must be one of ${TEAM_TASK_STATUSES.join(', ')}`);
    if (owner && unowned === true) throw teamError('TEAM_TASK_INVALID', 'owner and unowned cannot be combined');
    const rows = this.state.tasks.filter((task) => {
      if (status && task.status !== status) return false;
      if (owner && task.owner !== owner) return false;
      if (unowned === true && task.owner) return false;
      if (unowned === false && !task.owner) return false;
      return true;
    });
    const tasks = rows.slice(0, limit).map((task) => view(task, this.state.tasks));
    return { tasks, total: rows.length, has_more: rows.length > limit, members: this.members() };
  }

  get({ id }) {
    return { task: view(this.#find(id), this.state.tasks) };
  }

  // Compare-and-set: `expected_revision` is the revision the caller read. A
  // member claims a ready task for itself; completing, releasing and reopening
  // are limited to its owner, while only the Lead reassigns.
  update({ id, expected_revision, status, owner, title, description, depends_on, write_scopes }, { actor = 'lead', lead = false } = {}) {
    const task = this.#find(id);
    if (!Number.isInteger(expected_revision)) throw teamError('TEAM_TASK_INVALID', 'expected_revision is required: the revision you read');
    if (expected_revision !== task.revision) {
      throw teamError('TEAM_TASK_STALE_REVISION', `${id} is at revision ${task.revision}, not ${expected_revision}; read it again`);
    }
    const next = { ...task };
    if (title !== undefined) {
      const value = String(title ?? '').trim();
      if (!value) throw teamError('TEAM_TASK_INVALID', 'title cannot be empty');
      next.title = oneLine(value, 200);
    }
    if (description !== undefined) next.description = String(description ?? '').trim();
    if (depends_on !== undefined) next.depends_on = this.#validateDependencies(depends_on, id) ?? [];
    if (write_scopes !== undefined) next.write_scopes = this.#validateScopes(write_scopes) ?? [];
    if (owner !== undefined) {
      if (!lead && owner !== actor) throw teamError('TEAM_TASK_UNAUTHORIZED', `only the Lead reassigns ${id}; claim it yourself with status in_progress`);
      next.owner = owner ? this.#validateName(owner, 'owner') : null;
    }
    if (status !== undefined) {
      if (!TEAM_TASK_STATUSES.includes(status)) throw teamError('TEAM_TASK_INVALID', `status must be one of ${TEAM_TASK_STATUSES.join(', ')}`);
      if (!lead && task.owner && task.owner !== actor) {
        throw teamError('TEAM_TASK_UNAUTHORIZED', `${id} belongs to ${task.owner}; only its owner or the Lead changes it`);
      }
      if (status === 'in_progress') {
        if (!lead && task.status !== 'open') throw teamError('TEAM_TASK_INVALID', `claim ${id} from open, not ${task.status}`);
        const blockedBy = next.depends_on.filter((dep) => this.#find(dep).status !== 'done');
        if (blockedBy.length) throw teamError('TEAM_TASK_NOT_READY', `${id} waits for ${blockedBy.join(', ')}`);
        if (!next.owner) next.owner = actor;
      }
      if (status === 'open') next.owner = null;
      next.status = status;
    }
    if (task.status === 'done' && status === undefined && !lead && task.owner !== actor) {
      throw teamError('TEAM_TASK_UNAUTHORIZED', `${id} is done and belongs to ${task.owner ?? 'nobody'}; only the Lead edits it`);
    }
    next.revision = task.revision + 1;
    next.updated_at = this.now();
    const index = this.state.tasks.findIndex((row) => row.id === id);
    const previous = this.state.tasks[index];
    this.state.tasks[index] = next;
    // A changed dependency list is checked against the board as it will be,
    // not as it was: this is what catches a cycle the change would create.
    try { this.#assertAcyclic(); } catch (error) { this.state.tasks[index] = previous; throw error; }
    this.#save();
    return { task: view(next, this.state.tasks), warnings: this.#overlaps(next) };
  }
}

// One board per task, opened when its first call arrives.
export class TeamBoards {
  constructor({ root, workspace = null, now = Date.now, maxTasks = TEAM_MAX_TASKS }) {
    Object.assign(this, { root, workspace, now, maxTasks });
    this.open = new Map();
  }

  file(taskId) {
    return path.join(this.root, taskId, 'team.json');
  }

  board(taskId) {
    if (!this.open.has(taskId)) {
      this.open.set(taskId, new TeamBoard({ file: this.file(taskId), taskId, workspace: this.workspace, now: this.now, maxTasks: this.maxTasks }));
    }
    return this.open.get(taskId);
  }
}
