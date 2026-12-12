// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshBindSpec } from './dsh-config.mjs';
import { DSH_METHODS, DSH_NOTIFICATIONS, isDshSessionLost } from './dsh-contract.mjs';
import { dshModelSelection } from './dsh-runtime.mjs';
import {
  applyDshTurnEvent, cancelDshTurn, dshTurnOutcome, dshTurnState,
  isDshConnectionLost, waitForDshTurn,
} from './dsh-turn.mjs';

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
      if (wanted && isDshSessionLost(error)) {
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
    const state = dshTurnState({ sessionId: lease.sessionId });
    const off = lease.onNotification(({ method, params }) => {
      if (method === DSH_NOTIFICATIONS.sessionEvent) applyDshTurnEvent(state, params);
    });
    const finish = (error = null, extra = {}) => {
      off();
      const outcome = dshTurnOutcome(state);
      // 'stopped' is a daemon shutdown: the task keeps the session it is in.
      if (error && error !== 'stopped') this._drop(task.id, lease);
      return {
        text: state.text,
        nativeSession: state.nativeSession,
        usage: state.usage,
        error,
        truncated: outcome.truncated,
        ...(error && error !== 'stopped' && outcome.failure ? { failure: outcome.failure } : {}),
        ...extra,
      };
    };
    // A stop sends the cancel at once but resolves its promise only when the
    // session is idle, so the task's next prompt cannot race the old turn.
    const cancellation = { requested: false, promise: null };
    let promptSent = false;
    const cancel = () => {
      if (cancellation.requested) return cancellation.promise;
      cancellation.requested = true;
      state.cancelled = true;
      // Nothing reached the session yet: there is no turn to cancel, and the
      // main flow will not send the prompt once it sees the request.
      if (!promptSent) {
        cancellation.promise = Promise.resolve();
        return cancellation.promise;
      }
      cancellation.promise = cancelDshTurn({
        request: (method, params, timeout) => lease.request(method, params, timeout),
        sessionId: lease.sessionId, turn: state,
      }).catch(() => {});
      return cancellation.promise;
    };
    control.cancel = () => { void cancel(); };
    try {
      onSession?.(lease.sessionId);
      if (cancellation.requested) return finish('stopped');
      const selection = dshModelSelection({ model, effort }, this.client.handshake);
      if (selection) await lease.request(DSH_METHODS.modelSelect, selection);
      if (cancellation.requested) return finish('stopped');
      // From here a cancel must reach the session: the prompt is about to be
      // written, and frames on this connection stay in order.
      promptSent = true;
      const sent = await lease.request(DSH_METHODS.prompt, { contentBlocks: [{ type: 'text', text: prompt }] });
      if (cancellation.requested) { await cancellation.promise; return finish('stopped'); }
      if (!sent?.messageId) return finish('dsh prompt returned no messageId');
      const entry = { id: sent.messageId, observed: false, sent: Promise.resolve() };
      const waited = await waitForDshTurn({
        request: (method, params, timeout) => lease.request(method, params, timeout),
        sessionId: lease.sessionId, turn: state, entries: [entry],
      });
      if (cancellation.requested) { await cancellation.promise; return finish('stopped'); }
      if (waited.status === 'failed') throw waited.error;
      if (waited.status === 'unconfirmed') {
        return finish('dsh did not confirm consumption of accepted input', { unconfirmed: true });
      }
      const outcome = dshTurnOutcome(state);
      return finish(outcome.error?.message ?? null, {
        ...(outcome.failure ? { failure: outcome.failure } : {}),
      });
    } catch (error) {
      if (cancellation.requested) { await cancellation.promise; return finish('stopped'); }
      const lost = isDshConnectionLost(error);
      return finish(`dsh ${lost ? 'connection lost' : 'turn failed'}: ${error?.message ?? String(error)}`,
        { nativeSession: state.nativeSession ?? lease.sessionId, ...(lost ? { connectionLost: true } : {}) });
    }
  }
}
