// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshBindSpec } from './dsh-config.mjs';
import { DSH_METHODS, DSH_NOTIFICATIONS } from './dsh-contract.mjs';
import { dshModelSelection } from './dsh-runtime.mjs';
import { addDshUsage, dshSessionEvent, isDshConnectionLost } from './dsh-turn.mjs';
import { turnFailure } from './runtime-input.mjs';

// One worker turn on the shared DSH process. A task keeps its session across
// turns: the lease is never released (release seals a session in DSH 0.3.0, and
// a sealed one can neither be bound nor resumed), and a failed turn drops it so
// the next turn starts a new session from the task record.
//
// D5: at most this many worker turns run at once on the one process; the
// scheduler's own slots still gate above it.
export const DSH_WORKER_DEFAULT_CONCURRENCY = 6;
export const DSH_WORKER_MAX_CONCURRENCY = 16;

/** The worker-turn cap for a configuration, D5's default bounded by its ceiling. */
export function dshWorkerConcurrency(config = {}) {
  const wanted = Number(config?.dshWorkerConcurrency);
  const limit = Number.isInteger(wanted) && wanted > 0 ? wanted : DSH_WORKER_DEFAULT_CONCURRENCY;
  return Math.min(limit, DSH_WORKER_MAX_CONCURRENCY);
}

// What the DSH plugin decorates this session with before its first turn (§5.2).
export function dshWorkerSpec({ config, task, policy, authority }) {
  return dshBindSpec({
    config, role: 'worker', owner: `task:${task.id}`, workspace: task.workdir, policy, authority,
  });
}

// What DSH says when the session a turn restores is gone: start a new one from
// the task record (SPEC §5.9).
const RESUME_LOST = /does not exist|not found|unknown session|no such session|missing session|no session/i;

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
        addDshUsage(state.usage, event.usage);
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

// One `session.event` from the lease: a later assistant message replaces the
// turn's text, each one's usage is a step, and `turn/end` carries the reason.
// Exported so the contract test can replay a captured stream through the same
// glue the worker uses, not a copy of it.
export function readDshTurnEvent(reader, params, turn) {
  const { type, data, text } = dshSessionEvent(params);
  if (type === 'assistant/message') {
    if (text) turn.tail = text;
    if (data.usage) reader.line({ type: 'status', phase: 'step_end', usage: data.usage });
    return;
  }
  if (type === 'turn/end') turn.reason = data.reason ?? turn.reason;
}

// The worker turns of one data directory, run as leases on its shared client.
export class DshWorkerPool {
  /** @param options.client - a running `DshSessionClient` (SPEC §5.3). */
  constructor({ client, config = {}, limit = DSH_WORKER_DEFAULT_CONCURRENCY, logger = null } = {}) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('a DSH worker pool needs a session client with lease()');
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.limit = dshWorkerConcurrency({ dshWorkerConcurrency: limit });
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

  // Start one turn; `done` resolves with a CLI worker turn's result shape.
  start({ task, prompt, authority, policy, model, effort, onSession = null }) {
    const control = { stopped: false, cancel: null };
    const done = this._turn({ task, prompt, authority, policy, model, effort, onSession, control });
    return {
      done,
      stop: () => {
        control.stopped = true;
        try { control.cancel?.(); } catch { /* the turn already settled */ }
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

  // The open lease of a task's current session, restoring that session when
  // the process has not seen it yet.
  async _leaseFor({ task, policy, authority }) {
    const wanted = task.native_session ?? null;
    const cached = this.sessions.get(task.id);
    // Reuse only the session the task still points at: after a failed turn
    // the task records none, and its next turn must start a new session.
    if (cached?.lease.state === 'open' && wanted && cached.sessionId === wanted) return cached.lease;
    if (cached) this._drop(task.id, cached.lease);
    const lease = this.client.lease(dshWorkerSpec({ config: this.config, task, policy, authority }));
    try {
      if (wanted) await lease.resume(wanted);
      else await lease.open();
    } catch (error) {
      void lease.release().catch(() => {});
      // A session DSH no longer has is not a failed task: the turn starts a new
      // session from the task record (the caller clears the checkpoint).
      if (wanted && RESUME_LOST.test(String(error?.message ?? ''))) {
        const missing = new Error(`dsh session ${wanted} does not exist`);
        missing.sessionLost = true;
        throw missing;
      }
      throw error;
    }
    this.sessions.set(task.id, { lease, sessionId: lease.sessionId });
    return lease;
  }

  async _turn({ task, prompt, authority, policy, model, effort, onSession, control }) {
    await this._acquire();
    try {
      if (control.stopped) return { text: '', error: 'stopped' };
      // A stopped client is a process that is gone (or being restarted): the
      // same passing failure as a lost connection, not the task's verdict.
      if (!this.client.running) {
        return { text: '', error: `dsh client is ${this.client.stateName ?? 'stopped'}`, connectionLost: true };
      }
      let lease;
      try {
        lease = await this._leaseFor({ task, policy, authority });
        // A reused session keeps the MCP closure its creation decorated, but
        // the token in it was revoked when the previous turn ended. Hand the
        // live session this turn's token before its first request.
        await lease.setAuthority(authority);
      } catch (error) {
        if (error.sessionLost) return { text: '', error: error.message, sessionLost: true };
        return { text: '', error: error?.message ?? String(error), connectionLost: isDshConnectionLost(error) };
      }
      // A stop that arrived while the session was being opened sends no input.
      if (control.stopped) return { text: '', error: 'stopped' };
      return await this._run({ task, lease, prompt, model, effort, onSession, control });
    } finally {
      this._release();
    }
  }

  // A turn that failed records no session to resume, so the lease is sealed
  // right away: the next turn opens a new session from the task record.
  _drop(taskId, lease) {
    if (this.sessions.get(taskId)?.lease === lease) this.sessions.delete(taskId);
    if (lease.state === 'open') void lease.release().catch(() => {});
  }

  async _run({ task, lease, prompt, model, effort, onSession, control }) {
    const reader = dshWorkerReader();
    const turn = { tail: '', reason: null };
    const off = lease.onNotification(({ method, params }) => {
      if (method === DSH_NOTIFICATIONS.sessionEvent) readDshTurnEvent(reader, params, turn);
    });
    const finish = (error = reader.state.error, extra = {}) => {
      off();
      // 'stopped' is a daemon shutdown: the task keeps the session it is in.
      if (error && error !== 'stopped') this._drop(task.id, lease);
      return {
        ...reader.state,
        error,
        ...(error !== 'stopped' && reader.failure ? { failure: reader.failure } : {}),
        ...extra,
      };
    };
    let settle;
    const stopped = new Promise((resolve) => { settle = resolve; });
    control.cancel = () => {
      settle(true);
      void lease.request(DSH_METHODS.cancel, { keepInbox: false }).catch(() => {});
    };
    try {
      reader.line({ type: 'session', sessionId: lease.sessionId });
      onSession?.(lease.sessionId);
      const selection = dshModelSelection({ model, effort }, this.client.handshake);
      if (selection) await lease.request(DSH_METHODS.modelSelect, selection);
      await lease.request(DSH_METHODS.prompt, { contentBlocks: [{ type: 'text', text: prompt }] });
      if (control.stopped) return finish('stopped');
      const waited = await Promise.race([
        lease.request(DSH_METHODS.wait, {}, Infinity).then(() => false),
        stopped,
      ]);
      if (waited) return finish('stopped');
      reader.line({ type: 'final', sessionId: lease.sessionId, text: turn.tail,
        reason: turn.reason ?? { kind: 'error', error: { message: 'Missing terminal event' } } });
      return finish();
    } catch (error) {
      if (control.stopped) return finish('stopped');
      const lost = isDshConnectionLost(error);
      return finish(`dsh ${lost ? 'connection lost' : 'turn failed'}: ${error?.message ?? String(error)}`,
        { nativeSession: reader.state.nativeSession ?? lease.sessionId, ...(lost ? { connectionLost: true } : {}) });
    }
  }
}
