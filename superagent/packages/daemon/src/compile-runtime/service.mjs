// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CompileFailure, COMPILE_RUNTIMES, startCompileRun, tokenUsage } from './run.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const RETENTION_MS = 24 * 60 * 60 * 1000;
const PLAN_KEYS = ['diff_dirs', 'full_dirs'];

// The requester a task belongs to: a hash of the credentials OpenViking
// forwarded, so status and cancel answer only the same user, and no key is
// stored with the task.
export function principalOf(identity) {
  return crypto.createHash('sha256')
    .update([identity.apiKey, identity.account, identity.user].map((value) => value ?? '').join('\n'))
    .digest('hex');
}

function uriList(value) {
  return Array.isArray(value) && value.every((uri) => typeof uri === 'string' && uri.trim());
}

// The payload of POST /runtime/v1/tasks, as the Agent Runtime API documents
// it: from, to, skill, optional instruction, and Runtime args (OpenViking's
// directory plan in args.changes). Args this executor reads: changes,
// runtime, model, effort; the rest (VikingBot's session-id, loop_turn) are
// kept in meta.ignored_args.
export function normalizeRequest(payload, settings) {
  if (!payload || typeof payload !== 'object') throw new CompileFailure('INVALID_ARGUMENT', 'payload must be an object');
  const from = payload.from;
  if (!uriList(from) || !from.length) throw new CompileFailure('INVALID_ARGUMENT', 'from must list source directories');
  for (const key of ['to', 'skill']) {
    if (typeof payload[key] !== 'string' || !payload[key].trim()) throw new CompileFailure('INVALID_ARGUMENT', `${key} is required`);
  }
  if (payload.instruction != null && typeof payload.instruction !== 'string') throw new CompileFailure('INVALID_ARGUMENT', 'instruction must be a string');
  const args = payload.args ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new CompileFailure('INVALID_ARGUMENT', 'args must be an object');
  const { changes = null, runtime = settings.runtime, model = settings.model ?? null, effort = settings.effort ?? null, ...ignored } = args;
  if (!COMPILE_RUNTIMES[runtime]) throw new CompileFailure('INVALID_ARGUMENT', `runtime must be one of ${Object.keys(COMPILE_RUNTIMES).join(', ')}`);
  if (changes !== null) {
    const valid = typeof changes === 'object' && PLAN_KEYS.every((key) => Array.isArray(changes[key]) && (uriList(changes[key]) || !changes[key].length))
      && ['full', 'incremental'].includes(changes.execution?.mode);
    if (!valid) throw new CompileFailure('INVALID_ARGUMENT', 'invalid args.changes directory plan');
    if (changes.diff_dirs.length && (!changes.base || !changes.head || changes.execution.mode === 'full')) {
      throw new CompileFailure('INVALID_ARGUMENT', 'diff_dirs require incremental base/head');
    }
    const planned = [...changes.diff_dirs, ...changes.full_dirs].map((uri) => uri.replace(/\/+$/, ''));
    const sources = from.map((uri) => uri.trim().replace(/\/+$/, ''));
    if (new Set(planned).size !== planned.length || planned.length !== sources.length || !planned.every((uri) => sources.includes(uri))) {
      throw new CompileFailure('INVALID_ARGUMENT', 'directory plan must partition from');
    }
  }
  const trim = (uri) => uri.trim().replace(/\/+$/, '');
  return {
    request: {
      from: from.map(trim), to: trim(payload.to), skill: payload.skill.trim(), instruction: payload.instruction ?? null,
      changes: changes && { ...changes, diff_dirs: changes.diff_dirs.map(trim), full_dirs: changes.full_dirs.map(trim) },
    },
    run: { runtime, model, effort },
    ignored: Object.keys(ignored),
  };
}

// One task per accepted POST /runtime/v1/tasks, kept as a JSON file under
// <dataDir>/<session_id>/task.json; credentials live only in memory and,
// while the CLI runs, in that directory's ovcli.conf. A restart fails every
// task that had not ended: its credentials are gone, so it cannot go on.
export class CompileRuntimeService {
  constructor({ settings, logger = null, spawn, fetch, now = () => Date.now() }) {
    Object.assign(this, { settings, logger, spawn, fetch, now });
    this.tasks = new Map();
    this.runs = new Map();
    this.queue = [];
    fs.mkdirSync(settings.dataDir, { recursive: true, mode: 0o700 });
    this.recover();
  }

  recover() {
    for (const name of fs.readdirSync(this.settings.dataDir)) {
      let task;
      try { task = JSON.parse(fs.readFileSync(path.join(this.settings.dataDir, name, 'task.json'), 'utf8')); } catch { continue; }
      fs.rmSync(path.join(this.settings.dataDir, name, 'ovcli.conf'), { force: true });
      if (!TERMINAL.has(task.status)) {
        Object.assign(task, task.status === 'cancelling'
          ? { status: 'cancelled', stage: 'cancelled' }
          : { status: 'failed', stage: task.stage, error: { code: 'UNAVAILABLE', message: 'executor restarted while the task ran' } });
        task.updated_at = new Date(this.now()).toISOString();
        this.write(task);
      }
      this.tasks.set(task.session_id, task);
    }
    this.sweep();
  }

  write(task) {
    const dir = path.join(this.settings.dataDir, task.session_id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'task.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(task, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  update(task, fields) {
    Object.assign(task, fields, { updated_at: new Date(this.now()).toISOString() });
    this.write(task);
  }

  // Ended tasks and their work directories go a day after they ended.
  sweep() {
    for (const task of this.tasks.values()) {
      if (TERMINAL.has(task.status) && this.now() - Date.parse(task.updated_at) > RETENTION_MS) {
        fs.rmSync(path.join(this.settings.dataDir, task.session_id), { recursive: true, force: true });
        this.tasks.delete(task.session_id);
      }
    }
  }

  // POST /runtime/v1/tasks. The same principal and Idempotency-Key (the OV
  // task_id) always get the same session back, and run once.
  create(payload, identity, idempotencyKey) {
    const principal = principalOf(identity);
    if (idempotencyKey) {
      for (const task of this.tasks.values()) {
        if (task.principal === principal && task.idempotency_key === idempotencyKey) return { session_id: task.session_id };
      }
    }
    const { request, run, ignored } = normalizeRequest(payload, this.settings);
    const active = [...this.tasks.values()].filter((task) => !TERMINAL.has(task.status));
    if (active.length >= this.settings.maxAccepted) throw new CompileFailure('RESOURCE_EXHAUSTED', 'too many Compile tasks in progress');
    const at = new Date(this.now()).toISOString();
    const task = {
      session_id: `csr_${crypto.randomBytes(12).toString('hex')}`,
      idempotency_key: idempotencyKey || null,
      principal,
      request,
      run,
      status: 'pending',
      stage: 'queued',
      created_at: at,
      updated_at: at,
      meta: { runtime: run.runtime, ...(run.model ? { model: run.model } : {}), ...(ignored.length ? { ignored_args: ignored } : {}) },
      result: null,
      error: null,
    };
    this.tasks.set(task.session_id, task);
    this.write(task);
    this.queue.push({ sessionId: task.session_id, identity });
    this.pump();
    return { session_id: task.session_id };
  }

  find(sessionId, identity) {
    const task = this.tasks.get(sessionId);
    return task && task.principal === principalOf(identity) ? task : null;
  }

  // POST /runtime/v1/tasks/status: the protocol's status body, or null when
  // the session is not this principal's.
  status(sessionId, identity) {
    const task = this.find(sessionId, identity);
    return task ? publicStatus(task) : null;
  }

  // POST /runtime/v1/tasks/cancel. A queued task ends at once; a running one
  // answers cancelling until its CLI has exited. An ended task keeps its state.
  cancel(sessionId, identity) {
    const task = this.find(sessionId, identity);
    if (!task) return null;
    if (task.status === 'pending') {
      this.queue = this.queue.filter((entry) => entry.sessionId !== sessionId);
      this.update(task, { status: 'cancelled', stage: 'cancelled' });
    } else if (task.status === 'running') {
      this.update(task, { status: 'cancelling' });
      this.runs.get(sessionId)?.stop();
    }
    return publicStatus(task);
  }

  pump() {
    while (this.runs.size < this.settings.maxConcurrent && this.queue.length) {
      const { sessionId, identity } = this.queue.shift();
      const task = this.tasks.get(sessionId);
      if (!task || task.status !== 'pending') continue;
      this.execute(task, identity);
    }
  }

  execute(task, identity) {
    this.update(task, { status: 'running', stage: 'preparing', started_at: new Date(this.now()).toISOString() });
    const run = startCompileRun({
      request: task.request,
      identity,
      settings: { ...this.settings, ...task.run },
      dir: path.join(this.settings.dataDir, task.session_id),
      onStage: (stage) => { if (task.status === 'running') this.update(task, { stage }); },
      spawn: this.spawn,
      fetch: this.fetch,
    });
    this.runs.set(task.session_id, run);
    run.done.then((outcome) => this.finish(task, outcome), (error) => this.finish(task, { error, failure: true }))
      .finally(() => {
        this.runs.delete(task.session_id);
        this.pump();
      });
  }

  finish(task, outcome) {
    const meta = { ...task.meta };
    if (outcome.usage) meta.token_usage = tokenUsage(outcome.usage);
    if (outcome.costUsd != null) meta.cost_usd = outcome.costUsd;
    if (task.status === 'cancelling') {
      this.update(task, { status: 'cancelled', stage: 'cancelled', meta });
    } else if (outcome.failure || outcome.error) {
      const error = outcome.failure
        ? { code: outcome.error?.code ?? 'INTERNAL', message: String(outcome.error?.message ?? outcome.error) }
        : { code: outcome.timedOut ? 'DEADLINE_EXCEEDED' : 'INTERNAL', message: String(outcome.error) };
      this.update(task, { status: 'failed', meta, error });
      this.logger?.warn?.('compile_runtime_failed', { session: task.session_id, code: error.code, error: error.message });
    } else {
      this.update(task, {
        status: 'completed', stage: 'completed', meta,
        result: { from: task.request.from, to: task.request.to, skill: task.request.skill, summary: outcome.text.slice(0, 4_000) },
      });
    }
    this.sweep();
  }

  // Stop every CLI; the tasks they ran fail on the next start (recover()).
  async close() {
    for (const run of this.runs.values()) run.stop();
    await Promise.allSettled([...this.runs.values()].map((run) => run.done));
  }
}

function publicStatus(task) {
  return {
    status: task.status,
    stage: `compile: ${task.stage}`,
    error: task.error,
    meta: task.meta,
    result: task.result,
  };
}
