// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshHost } from './dsh-host/manager.mjs';
import { dshHostHome, dshSkillDirectories } from './dsh-config.mjs';
import { parseDshModel } from './dsh-runtime.mjs';
import { turnFailure } from './runtime-input.mjs';

// One worker turn on the shared DSH process. A task keeps the session it ran
// in, so a turn either reuses the lease that session already has or restores
// it; it is never released between turns (release seals a session in DSH
// 0.3.0, and a sealed one can neither be bound nor resumed). The lease is
// dropped when the task no longer points at that session, which is exactly
// what a failed turn does: the next turn starts a new session from the task
// record, as the CLI workers do.
//
// D5: at most this many worker turns run at once on the one process. The cap is
// a property of that process (one stdio pipe, one session table), so it lives
// beside the leases; the scheduler's own slots still gate above it.
export const DSH_WORKER_DEFAULT_CONCURRENCY = 6;
export const DSH_WORKER_MAX_CONCURRENCY = 16;

/** The worker-turn cap for a configuration, D5's default bounded by its ceiling. */
export function dshWorkerConcurrency(config = {}) {
  const wanted = Number(config?.dshWorkerConcurrency);
  const limit = Number.isInteger(wanted) && wanted > 0 ? wanted : DSH_WORKER_DEFAULT_CONCURRENCY;
  return Math.min(limit, DSH_WORKER_MAX_CONCURRENCY);
}

// What the DSH plugin decorates this session with before its first turn
// (§5.2): the authority stays in the bind closure, never in a file or env.
export function dshWorkerSpec({ config, task, policy, authority }) {
  return {
    role: 'worker',
    owner: `task:${task.id}`,
    policy,
    cwd: task.workdir,
    skillDirs: dshSkillDirectories({
      workspace: task.workdir,
      dataDir: config.dataDir,
      mode: config.dshHomeMode,
      selected: config.dshSkillRoots,
      homeDir: dshHostHome(),
    }),
    socketPath: config.actionSocketPath,
    authority,
  };
}

// What DSH says when the session a turn restores is no longer on disk (its
// own persistence was swept): the turn starts a new session from the task
// record rather than failing (SPEC §5.9, the same "fresh + catch-up" path the
// CLI workers take).
const RESUME_LOST = /does not exist|not found|unknown session|no such session|missing session|no session/i;

// DSH 0.3.0's SDK server creates and resumes sessions; a model change is a
// request on the open session (never connection-wide). A task without a model
// of its own only needs one when it has an effort to apply: the process
// default is the model then.
function sessionSelection(model, effort, client) {
  if (model) {
    const parsed = parseDshModel(model);
    return effort ? { ...parsed, reasoningEffort: effort } : parsed;
  }
  // The process handshake names the default route with separate fields.
  if (!effort || !client?.handshake?.model) return null;
  const provider = client.handshake.provider;
  const parsed = provider
    ? { provider, model: client.handshake.model }
    : parseDshModel(client.handshake.model);
  return { ...parsed, reasoningEffort: effort };
}

// The legacy per-turn channel: a worker turn driven over its own loopback
// connection to the instance's shared host. Kept only while the old host
// composition is still the one daemon.mjs builds; the shared client replaces
// it (DshWorkerPool below) as soon as the composition root hands one over.
export async function dshWorkerCommand({ config, task, prompt, authority, model, effort, policy, scratch }) {
  const host = await dshHost(config).prepare();
  return host.issue({ role: 'worker', owner: `task:${task.id}`, policy, cwd: task.workdir,
    socketPath: config.actionSocketPath, authority }, scratch,
  { prompt, model, effort, sessionId: task.native_session || null });
}

export function dshWorkerReader() {
  const state = { text: '', error: null, nativeSession: null,
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 } };
  let final = false;
  let failure = null;
  return {
    state,
    get failure() { return failure; },
    get incompleteError() { return final ? null : 'dsh exited without a final event'; },
    line(event) {
      if (event.type === 'session') state.nativeSession = event.sessionId;
      if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
        state.usage.inputTokens += (event.usage.inputTokens || 0) + (event.usage.cacheReadTokens || 0);
        state.usage.cachedInputTokens += event.usage.cacheReadTokens || 0;
        state.usage.outputTokens += event.usage.outputTokens || 0;
        state.usage.reasoningTokens += event.usage.reasoningTokens || 0;
      }
      if (event.type === 'error') state.error = event.message || 'dsh failed';
      if (event.type !== 'final') return;
      final = true;
      state.text = event.text || '';
      state.nativeSession = event.sessionId || state.nativeSession;
      if (event.reason?.kind !== 'completed') {
        state.error = event.reason?.error?.message || `dsh turn ended: ${event.reason?.kind || 'missing terminal event'}`;
        failure = turnFailure({ status: event.reason?.error?.status, code: event.reason?.error?.code });
      }
    },
  };
}

// One `session.event` from the lease, read the way the per-turn channel read
// it: a later assistant message replaces the turn's text, each one's usage is
// a step, and `turn/end` carries the reason.
function readTurnEvent(reader, params, turn) {
  const { type, data = {} } = params?.event ?? {};
  if (type === 'assistant/message') {
    const text = (data.message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (text) turn.tail = text;
    if (data.usage) reader.line({ type: 'status', phase: 'step_end', usage: data.usage });
    return;
  }
  if (type === 'turn/end') turn.reason = data.reason ?? turn.reason;
}

/**
 * The worker turns of one data directory, run as leases on its shared client.
 * Turns beyond D5's cap wait, and none of them shares another's session.
 */
export class DshWorkerPool {
  /**
   * @param options.client - a running `DshSessionClient` (SPEC §5.3).
   * @param options.config - the daemon config the bind spec is built from.
   * @param options.limit - turns at once; clamped to D5's ceiling.
   * @param options.logger - local diagnostics only; never DSH stderr.
   */
  constructor({ client, config = {}, limit = DSH_WORKER_DEFAULT_CONCURRENCY, logger = null } = {}) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('a DSH worker pool needs a session client with lease()');
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.limit = Math.max(1, Math.min(Number(limit) || DSH_WORKER_DEFAULT_CONCURRENCY, DSH_WORKER_MAX_CONCURRENCY));
    this.active = 0;
    this.waiting = [];
    // task id → { lease, sessionId }, the session each task's turns go on.
    this.sessions = new Map();
    this.unsubscribeLost = typeof client.onConnectionLost === 'function'
      ? client.onConnectionLost(error => this._connectionLost(error)) : null;
  }

  /** Turns running now. */
  get running() { return this.active; }

  /** Turns admitted by the scheduler and waiting for a place. */
  get queued() { return this.waiting.length; }

  /**
   * Start one turn. The handle's `done` resolves with the same result shape a
   * CLI worker turn returns; `stop()` cancels the turn in DSH and reports it
   * as stopped (the task keeps its session for its next turn).
   */
  start({ task, prompt, authority, policy, model, effort, onSession = null }) {
    let stopped = false;
    let cancel = null;
    const done = this._turn({ task, prompt, authority, policy, model, effort, onSession,
      isStopped: () => stopped, setCancel: (fn) => { cancel = fn; } });
    return {
      done,
      stop: () => {
        stopped = true;
        try { cancel?.(); } catch { /* the turn already settled */ }
      },
    };
  }

  /** Release every session this pool keeps and stop taking turns. */
  async close() {
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    const leases = [...this.sessions.values()].map((entry) => entry.lease);
    this.sessions.clear();
    await Promise.allSettled(leases.map((lease) => lease.release()));
  }

  _acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }

  _release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }

  _connectionLost(error) {
    // Every lease is gone with the process; the next turn of each task starts
    // a new lease and restores the session it recorded (0.3.0 can resume in a
    // fresh process).
    this.sessions.clear();
    // A turn waiting for a place checks the client state when it enters.
    for (const wait of this.waiting.splice(0)) wait();
    this.logger?.warn?.('dsh_worker_connection_lost', { error: error?.message ?? String(error) });
  }

  _isLost(error) {
    return error?.code === 'DSH_CONNECTION_LOST'
      || error?.name === 'DshConnectionLostError'
      || /dsh (?:exited|connection lost|disconnected)|connection lost|socket hang up/i.test(String(error?.message ?? ''));
  }

  // The open lease of a task's current session, restoring that session when
  // the process has not seen it yet.
  async _leaseFor({ task, policy, authority }) {
    const wanted = task.native_session ?? null;
    const cached = this.sessions.get(task.id);
    if (cached) {
      // Reuse only the session the task still points at: after a failed turn
      // the task records none, and its next turn must start a new session.
      if (cached.lease.state === 'open' && wanted && cached.sessionId === wanted) return cached.lease;
      this.sessions.delete(task.id);
      if (cached.lease.state === 'open') void cached.lease.release().catch(() => {});
    }
    if (!wanted) {
      const created = this.client.lease(dshWorkerSpec({ config: this.config, task, policy, authority }));
      try {
        await created.open();
      } catch (error) {
        void created.release().catch(() => {});
        throw error;
      }
      this.sessions.set(task.id, { lease: created, sessionId: created.sessionId });
      return created;
    }
    const lease = this.client.lease(dshWorkerSpec({ config: this.config, task, policy, authority }));
    try {
      await lease.resume(wanted);
    } catch (error) {
      void lease.release().catch(() => {});
      // A session DSH no longer has is not a failed task: the turn starts a new
      // session from the task record (the caller clears the checkpoint).
      if (RESUME_LOST.test(String(error?.message ?? ''))) {
        const missing = new Error(`dsh session ${wanted} does not exist`);
        missing.sessionLost = true;
        throw missing;
      }
      throw error;
    }
    this.sessions.set(task.id, { lease, sessionId: lease.sessionId });
    return lease;
  }

  async _turn({ task, prompt, authority, policy, model, effort, onSession, isStopped, setCancel }) {
    await this._acquire();
    try {
      if (isStopped()) return { text: '', error: 'stopped' };
      // A stopped client is a process that is gone (or being restarted): the
      // same passing failure as a lost connection, not the task's verdict.
      if (!this.client.running) {
        return { text: '', error: `dsh client is ${this.client.stateName ?? 'stopped'}`, connectionLost: true };
      }
      let lease;
      try {
        lease = await this._leaseFor({ task, policy, authority });
      } catch (error) {
        if (error.sessionLost) return { text: '', error: error.message, sessionLost: true };
        return { text: '', error: error?.message ?? String(error), connectionLost: this._isLost(error) };
      }
      // A stop that arrived while the session was being opened sends no input.
      if (isStopped()) return { text: '', error: 'stopped' };
      return await this._run({ task, lease, prompt, model, effort, onSession, isStopped, setCancel });
    } finally {
      this._release();
    }
  }

  // A turn that failed records no session to resume, so the lease is sealed
  // right away: the next turn opens a new session from the task record.
  _retire(taskId, lease) {
    const cached = this.sessions.get(taskId);
    if (cached?.lease === lease) this.sessions.delete(taskId);
    if (lease.state === 'open') void lease.release().catch(() => {});
  }

  async _run({ task, lease, prompt, model, effort, onSession, isStopped, setCancel }) {
    const reader = dshWorkerReader();
    const turn = { tail: '', reason: null };
    const off = lease.onNotification(({ method, params }) => {
      if (method === 'session.event') readTurnEvent(reader, params, turn);
    });
    const finish = (result) => {
      off();
      // 'stopped' is a daemon shutdown: the task keeps the session it is in.
      if (result.error && result.error !== 'stopped') this._retire(task.id, lease);
      return result;
    };
    let settle;
    const stopped = new Promise((resolve) => { settle = resolve; });
    setCancel(() => {
      settle({ ...reader.state, error: 'stopped' });
      void lease.request('session/cancel', { keepInbox: false }).catch(() => {});
    });
    try {
      reader.line({ type: 'session', sessionId: lease.sessionId });
      onSession?.(lease.sessionId);
      const selection = sessionSelection(model, effort, this.client);
      if (selection) await lease.request('superagent/session/model/select', selection);
      await lease.request('session/prompt', { contentBlocks: [{ type: 'text', text: prompt }] });
      if (isStopped?.()) return finish({ ...reader.state, error: 'stopped' });
      const waited = await Promise.race([
        lease.request('session/wait', {}, Infinity).then(() => ({ waited: true })),
        stopped.then((result) => ({ result })),
      ]);
      if (waited.result) return finish(waited.result);
      reader.line({ type: 'final', sessionId: lease.sessionId, text: turn.tail,
        reason: turn.reason ?? { kind: 'error', error: { message: 'Missing terminal event' } } });
      return finish({ ...reader.state, ...(reader.failure ? { failure: reader.failure } : {}) });
    } catch (error) {
      if (isStopped?.()) return finish({ ...reader.state, error: 'stopped' });
      const lost = this._isLost(error);
      return finish({ ...reader.state, nativeSession: reader.state.nativeSession ?? lease.sessionId,
        error: `dsh ${lost ? 'connection lost' : 'turn failed'}: ${error?.message ?? String(error)}`,
        ...(reader.failure ? { failure: reader.failure } : {}), ...(lost ? { connectionLost: true } : {}) });
    }
  }
}
