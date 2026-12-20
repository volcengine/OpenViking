// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's DSH session book: one place that says which session belongs to
// a scope and which lease currently holds it.
//
// A scope is either the router's one global session (`router`) or one worker
// task (`task:<id>`). The durable part lives in `store.session_ledger` and is
// changed only through an owner claim, so a replaced runtime or a finished
// turn cannot write its session back. The process part is a registry of the
// live leases; the client's own map stays a dispatch table only.
//
// The book imports no DSH process code: it is the daemon side of the same
// bind contract the plugin implements.

const ROUTER_KEY = 'router';

/** The router's one session scope. */
export function routerScope() {
  return Object.freeze({ kind: 'router', taskId: null, key: ROUTER_KEY });
}

/** One worker task's session scope; the id is stable across rounds. */
export function taskScope(taskId) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new TypeError('a task session scope needs a non-empty task id');
  }
  if (taskId.includes('\u0000')) throw new TypeError('a task id cannot contain a NUL byte');
  return Object.freeze({ kind: 'task', taskId, key: `task:${taskId}` });
}

function registryKey(scope, owner) {
  return `${scope.key}\u0000${owner}`;
}

export class DshSessionBook {
  /**
   * @param options.client - the running `DshSessionClient`.
   * @param options.store - the daemon store; without it the book is process-only.
   * @param options.logger
   */
  constructor({ client, store = null, logger = null } = {}) {
    if (!client || typeof client.lease !== 'function') {
      throw new TypeError('a DSH session book needs a session client');
    }
    this.client = client;
    this.store = store;
    this.logger = logger;
    // scope key + owner -> { scope, owner, lease, attempt, sessionId }
    this.entries = new Map();
  }

  // ---- the live registry ----------------------------------------------------

  /**
   * Create and register one lease. `owner` is the writer's identity, not the
   * scope: during /new an old and a staged router share the `router` scope and
   * must both keep a lease.
   */
  createLease(scope, owner, spec) {
    if (!scope?.key) throw new TypeError('a DSH session book needs a scope');
    if (typeof owner !== 'string' || owner === '') throw new TypeError('a DSH session book needs an owner');
    const key = registryKey(scope, owner);
    if (this.entries.has(key)) throw new Error(`scope ${scope.key} already has a live lease for ${owner}`);
    const lease = this.client.lease(spec);
    const entry = {
      scope, owner, lease, attempt: lease.attempt ?? lease.sessionId ?? null, sessionId: lease.sessionId,
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** The lease registered for a scope and owner, if any. */
  entry(scope, owner) {
    return this.entries.get(registryKey(scope, owner)) ?? null;
  }

  /** Every live entry of a scope (two routers can coexist during /new). */
  entriesOf(scope) {
    return [...this.entries.values()].filter(entry => entry.scope.key === scope.key);
  }

  /** The open()/resume() answered: remember which session this lease serves. */
  adopt(entry, sessionId) {
    if (!entry) return null;
    entry.sessionId = sessionId;
    return entry;
  }

  /** Release one entry and forget it; a lost connection already settled it. */
  async close(entry) {
    if (!entry) return;
    const key = registryKey(entry.scope, entry.owner);
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    await entry.lease.release().catch((error) => {
      this.logger?.warn?.('dsh_session_book_release_failed', {
        scope: entry.scope.key, error: error?.message ?? String(error),
      });
    });
  }

  /** Drop every registry entry: the client has already marked them lost. */
  lost() {
    this.entries.clear();
  }

  /** Forget one entry without releasing it: its process already took it. */
  forget(entry) {
    if (!entry) return;
    const key = registryKey(entry.scope, entry.owner);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  /** Release every live lease of one scope kind (the worker pool's tasks). */
  async closeKind(kind) {
    const entries = [...this.entries.values()].filter(entry => entry.scope.kind === kind);
    for (const entry of entries) this.entries.delete(registryKey(entry.scope, entry.owner));
    await Promise.allSettled(entries.map(entry => entry.lease.release()));
  }

  // ---- the durable task ledger ---------------------------------------------

  /** The task's durable session row, or null when it has none yet. */
  taskSession(taskId) {
    return this.store?.getScopedSession?.(taskScope(taskId).key) ?? null;
  }

  /**
   * Take this turn's write authority for a task. The previous owner's later
   * writes fail the compare-and-set, so a stale turn cannot clear or replace a
   * session a newer turn owns.
   */
  claimTask(taskId, owner) {
    if (!this.store?.claimScopedSession) return null;
    if (typeof owner !== 'string' || owner === '') return null;
    const scope = taskScope(taskId);
    return this.store.claimScopedSession({
      scopeKey: scope.key, kind: scope.kind, taskId: scope.taskId, owner,
    });
  }

  /** Publish the session a successful turn ran in. */
  publishTask(claim, { sessionId, runtime = 'dsh', policyHash = null, epoch = 0 }) {
    if (!claim) return false;
    return this.store.publishScopedSession(claim, {
      sessionId, runtime, policyHash, epoch, sessionReady: true, syncedThroughSeq: 0,
    });
  }

  /** A failed turn records nothing to resume; `stopped` never calls this. */
  clearTask(claim) {
    if (!claim) return false;
    return this.store.clearScopedSession(claim);
  }

  /**
   * Undo a claim whose lease never ran. Only the row this claim created is
   * deleted: a pre-ledger task keeps its projection as the resume target, and
   * a row an earlier claim owns is left for its own lifecycle.
   */
  releaseTaskClaim(claim) {
    if (!claim?.created) return false;
    return this.store?.deleteOwnedScopedSession?.({ scopeKey: claim.scopeKey, owner: claim.owner }) ?? false;
  }

  /**
   * Retire a task scope wholesale, e.g. when the task moves to another
   * runtime: its dsh session must not be resumed if it ever comes back.
   */
  forgetTask(taskId) {
    return this.store?.deleteScopedSession?.(taskScope(taskId).key) ?? false;
  }
}
