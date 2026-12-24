// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshBindSpec } from './dsh-config.mjs';
import { DSH_METHODS, isDshSessionLost } from './dsh-contract.mjs';
import { DshSessionBook, taskScope } from './dsh-session-book.mjs';
import { dshModelSelection } from './dsh-runtime.mjs';
import {
  applyDshTurnEvent, cancelDshTurn, dshTurnOutcome, dshTurnState,
  isDshConnectionLost, waitForDshTurn,
} from './dsh-turn.mjs';
import { DSH_OVSA_NOTIFICATIONS, dshEventsLostError } from './dsh-event-stream.mjs';

// One worker turn on the shared DSH process. A task keeps its session across
// turns: the lease is never released (release seals a session in DSH 0.3.0, and
// a sealed one can neither be bound nor resumed), and a failed turn drops it so
// the next turn starts a new session from the task record.
//
// The scheduler's own slots are the concurrency gate, as they are for every
// other worker runtime; this is only an optional safety cap on the pool.
export const DSH_WORKER_DEFAULT_CONCURRENCY = 0;
export const DSH_WORKER_MAX_CONCURRENCY = 16;

/** The worker-turn cap for a configuration; 0/absent leaves it to the scheduler. */
export function dshWorkerConcurrency(config = {}) {
  const wanted = Number(config?.dshWorkerConcurrency);
  if (!Number.isInteger(wanted) || wanted <= 0) return Number.POSITIVE_INFINITY;
  return Math.min(wanted, DSH_WORKER_MAX_CONCURRENCY);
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
  constructor({ client, config = {}, limit = DSH_WORKER_DEFAULT_CONCURRENCY, logger = null, book = null, ensureClient = null } = {}) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('a DSH worker pool needs a session client with lease()');
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.limit = dshWorkerConcurrency({ dshWorkerConcurrency: limit });
    this.active = 0;
    this.waiting = [];
    // Starts the shared client on the first worker turn of an instance that
    // did not boot on DSH (a worker-only instance starts no process at boot).
    this.ensureClient = typeof ensureClient === 'function' ? ensureClient : null;
    this.ensuring = null;
    // The one session book: lease reuse, durable task sessions and the owner
    // fence between turns. The pool keeps no session map of its own.
    this.book = book ?? new DshSessionBook({ client, logger });
    this.unsubscribeLost = typeof client.onConnectionLost === 'function'
      ? client.onConnectionLost(error => this._connectionLost(error)) : null;
    // A replacement at the idle boundary settles the leases but loses no
    // session: the book drops its entries, the ledger keeps the ids, and the
    // next turn of each task resumes its session on the new process.
    this.unsubscribeReplaced = typeof client.onProcessReplaced === 'function'
      ? client.onProcessReplaced(() => this._processReplaced()) : null;
  }

  _processReplaced() {
    // The leases the stop settled are gone; a lease whose next turn already
    // reached the new process keeps its entry. Sessions stay on disk either
    // way and are resumed by their ledger id.
    let dropped = 0;
    for (const entry of [...this.book.entries.values()]) {
      if (entry.lease.state === 'open' || entry.lease.state === 'opening') continue;
      this.book.forget(entry);
      dropped += 1;
    }
    this.logger?.info?.('dsh_worker_process_replaced', { dropped });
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
    this.unsubscribeReplaced?.();
    this.unsubscribeReplaced = null;
    await this.book.closeKind('task');
  }

  _acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }

  _release() {
    const next = this.waiting.shift();
    // The place is handed on: the waiter owns it from here, so `active` stays
    // the same. Only a released place with no waiter lowers the count.
    if (next) next(true);
    else this.active = Math.max(0, this.active - 1);
  }

  _connectionLost(error) {
    // Every lease is gone with the process; the next turn of each task starts
    // a new lease and restores the session it recorded (0.3.0 can resume in a
    // fresh process).
    this.book.lost();
    // A turn waiting for a place is woken without one: it checks the client
    // state when it enters and returns, and must not release a place it never
    // held (that underflowed the optional cap). The admitted turns still hold
    // theirs and release them when their requests fail with the loss.
    for (const wait of this.waiting.splice(0)) wait(false);
    this.logger?.warn?.('dsh_worker_connection_lost', { error: error?.message ?? String(error) });
  }

  // Bring the shared client up before a turn leases it, and let the daemon
  // re-check a migration it has not accepted yet (a client can be running
  // while its settings migration still refuses). Concurrent turns share one
  // check; the daemon's ensure is a no-op once the client is ready.
  async _ensureStarted() {
    if (!this.ensureClient) return;
    this.ensuring ??= Promise.resolve().then(() => this.ensureClient()).finally(() => { this.ensuring = null; });
    await this.ensuring;
  }

  // The open lease of a task's current session, restoring that session when
  // the process has not seen it yet. The turn also claims the task's ledger
  // row, so a late write from an older turn cannot replace this one.
  async _leaseFor({ task, policy, authority }) {
    const scope = taskScope(task.id);
    // Once the ledger has a row for this task it is authoritative, including
    // an empty session after a failed turn; only a task from before the ledger
    // falls back to its row's native_session projection.
    const record = this.book.taskSession(task.id);
    const wanted = record ? record.sessionId ?? null : task.native_session ?? null;
    const cached = this.book.entry(scope, task.id);
    // Reuse only the session the task still points at: after a failed turn
    // the task records none, and its next turn must start a new session.
    if (cached?.lease.state === 'open' && wanted && cached.sessionId === wanted) {
      const claim = this.book.claimTask(task.id, cached.attempt);
      return { lease: cached.lease, entry: cached, claim, reused: true, restored: true };
    }
    if (cached) await this.book.close(cached);
    const entry = this.book.createLease(
      scope, task.id, dshWorkerSpec({ config: this.config, task, policy, authority }),
    );
    const claim = this.book.claimTask(task.id, entry.attempt);
    try {
      if (wanted) await entry.lease.resume(wanted);
      else await entry.lease.open();
    } catch (error) {
      await this.book.close(entry);
      // A session DSH no longer has is not a failed task: the turn starts a new
      // session from the task record (the caller clears the checkpoint).
      if (wanted && isDshSessionLost(error)) {
        this.book.clearTask(claim);
        const missing = new Error(`dsh session ${wanted} does not exist`);
        missing.sessionLost = true;
        throw missing;
      }
      // Any other failure is passing: keep the published checkpoint so the
      // next turn resumes it once the process serves again. A row this claim
      // created for a pre-ledger task is not a checkpoint: drop it so the
      // task's native_session projection stays the resume target.
      this.book.releaseTaskClaim(claim);
      throw error;
    }
    this.book.adopt(entry, entry.lease.sessionId);
    return { lease: entry.lease, entry, claim, reused: false, restored: Boolean(wanted) };
  }

  async _turn({ task, prompt, authority, policy, model, effort, onSession, control }) {
    const admitted = await this._acquire();
    try {
      if (control.stopped) return { text: '', error: 'stopped' };
      if (!admitted) {
        // A connection loss woke this turn without handing it a place: the
        // process it was queued for is gone. It never runs without a place.
        return { text: '', error: 'dsh connection lost while the turn waited for a place', connectionLost: true };
      }
      // A stopped client is a process that is gone (or being restarted): the
      // same passing failure as a lost connection, not the task's verdict.
      // Caller-supplied ensureClient runs on every turn, not only while the
      // client is stopped: a client can be running while its settings
      // migration still refuses, and the daemon must check it before work.
      if (this.ensureClient) {
        try {
          await this._ensureStarted();
        } catch (error) {
          if (control.stopped) return { text: '', error: 'stopped' };
          return {
            text: '', error: `dsh client failed to start: ${error?.message ?? String(error)}`,
            connectionLost: isDshConnectionLost(error) || !this.client.running,
          };
        }
        if (control.stopped) return { text: '', error: 'stopped' };
      }
      if (!this.client.running) {
        return { text: '', error: `dsh client is ${this.client.stateName ?? 'stopped'}`, connectionLost: true };
      }
      let opened;
      try {
        opened = await this._leaseFor({ task, policy, authority });
        const { lease } = opened;
        // A reused session keeps the MCP closure its creation decorated, but
        // the token in it was revoked when the previous turn ended. Hand the
        // live session this turn's token before its first request.
        await lease.setAuthority(authority);
      } catch (error) {
        if (opened) {
          // The turn never sent an input. A row this turn's claim created is
          // not a checkpoint: release it so a pre-ledger projection stays the
          // resume target. A lease holding a recorded session stays open so
          // the next turn can retry its authority; releasing it would seal the
          // session in DSH and wedge the task. Only a fresh session with
          // nothing recorded is closed.
          this.book.releaseTaskClaim(opened.claim);
          if (isDshConnectionLost(error)) this.book.forget(opened.entry);
          else if (!opened.reused && !opened.restored) await this.book.close(opened.entry);
        }
        if (error.sessionLost) return { text: '', error: error.message, sessionLost: true };
        return { text: '', error: error?.message ?? String(error), connectionLost: isDshConnectionLost(error) };
      }
      // A stop that arrived while the session was being opened sends no input.
      if (control.stopped) {
        // Drop the claim row this turn created so a pre-ledger projection stays
        // the resume target. Keep a lease that holds a recorded session open:
        // releasing it would seal the session in DSH. A fresh session with
        // nothing recorded is closed.
        this.book.releaseTaskClaim(opened.claim);
        if (!opened.reused && !opened.restored) await this.book.close(opened.entry);
        return { text: '', error: 'stopped' };
      }
      return await this._run({ task, ...opened, prompt, model, effort, onSession, control });
    } finally {
      if (admitted) this._release();
    }
  }

  async _run({ task, lease, entry, claim, prompt, model, effort, onSession, control }) {
    const state = dshTurnState({ sessionId: lease.sessionId });
    // The lease's continuity tracker was created before bind/open; the turn
    // listener only feeds the reducer. Losses observed before this turn are
    // adopted by noteTurnStart and fail this turn with the rest.
    const stream = lease.eventStream ?? null;
    stream?.noteTurnStart?.();
    const off = lease.onNotification(({ method, params }) => {
      // S1: OVSA events only; gaps/status were handled by the lease tracker and
      // native `session.event` never reaches a listener.
      if (method === DSH_OVSA_NOTIFICATIONS.event) applyDshTurnEvent(state, params);
    });
    // `knownOutcome` is the verdict a caller already took: the success path
    // needs it before `finish` is reached (`outcome.error`, `failure`), and
    // computing the terminal verdict twice per turn is pure duplicate work.
    const finish = (error = null, extra = {}, knownOutcome = null) => {
      // Take the stream losses before detaching the listener: an unexplained
      // jump, a gap, or a duplicate observed during the turn (or pending from
      // before it) becomes this turn's explicit error. A stopped turn keeps its
      // control-flow verdict and carries the losses as metadata.
      const eventsLost = stream?.takeEventsLost?.() ?? [];
      off();
      const gapError = dshEventsLostError(eventsLost);
      if (eventsLost.length > 0) {
        this.logger?.warn?.('dsh_worker_events_lost', { sessionId: lease.sessionId, eventsLost });
      }
      // A gap verdict overrides completed/max-tokens and any other terminal
      // reason: never report a turn with missing events as a success.
      const outcome = gapError || !knownOutcome
        ? dshTurnOutcome(state, { eventsLost })
        : knownOutcome;
      const extras = eventsLost.length > 0
        ? { ...extra, eventsLost: true, eventsLostRanges: eventsLost }
        : { ...extra };
      // A daemon stop keeps its control-flow verdict; every other failure with
      // lost events is reported as the stream gap (failure-first), including an
      // unconfirmed input and a process that died afterwards: the lost events
      // are why the turn is not replayed, and `connectionLost` still tells the
      // ledger to keep the recorded session for the next turn.
      if (gapError && error !== 'stopped') {
        error = gapError.message;
      }
      // 'stopped' is a daemon shutdown: the task keeps the session it is in.
      if (error && error !== 'stopped') {
        if (extras.connectionLost === true) {
          // The process died, not the session: keep the session the ledger
          // records and drop the dead lease without releasing it. A row this
          // claim created for a pre-ledger task is not a checkpoint, so it is
          // released and the projection stays the resume target. The retry
          // resumes the recorded session in the fresh process.
          this.book.releaseTaskClaim(claim);
          this.book.forget(entry);
        } else {
          // A turn that failed records no session to resume: clear the ledger
          // under this turn's claim, so a newer turn's write is never undone.
          // A gap failure takes this path: the process is healthy, but the turn
          // is not reusable and the next turn starts a new session.
          this.book.clearTask(claim);
          void this.book.close(entry);
        }
      } else if (!error) {
        this.book.publishTask(claim, {
          sessionId: state.nativeSession ?? lease.sessionId,
          policyHash: null,
        });
      } else if (!promptSent) {
        // A stopped turn that never sent its input does not change the ledger's
        // resume target: release only the empty row this turn's claim created.
        this.book.releaseTaskClaim(claim);
      }
      return {
        text: state.text,
        nativeSession: state.nativeSession,
        usage: state.usage,
        error,
        truncated: outcome.truncated,
        ...(error && error !== 'stopped' && outcome.failure ? { failure: outcome.failure } : {}),
        ...extras,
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
        // finish() prefers the gap message when events were lost; otherwise the
        // accepted input is not proven consumed and the turn fails unconfirmed.
        return finish('dsh did not confirm consumption of accepted input', { unconfirmed: true });
      }
      const outcome = dshTurnOutcome(state);
      return finish(outcome.error?.message ?? null, {
        ...(outcome.failure ? { failure: outcome.failure } : {}),
      }, outcome);
    } catch (error) {
      if (cancellation.requested) { await cancellation.promise; return finish('stopped'); }
      const lost = isDshConnectionLost(error);
      // The session the lease was resumed onto is gone (the bridge answers
      // `unknown SDK session:` as SESSION_NOT_FOUND): the task starts a new
      // session from its record instead of failing for good.
      const sessionLost = !lost && isDshSessionLost(error);
      return finish(
        `dsh ${lost ? 'connection lost' : sessionLost ? 'session lost' : 'turn failed'}: ${error?.message ?? String(error)}`,
        {
          nativeSession: state.nativeSession ?? lease.sessionId,
          ...(lost ? { connectionLost: true } : {}),
          ...(sessionLost ? { sessionLost: true } : {}),
        },
      );
    }
  }
}
