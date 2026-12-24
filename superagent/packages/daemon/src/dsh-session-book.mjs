// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's DSH session book: which session belongs to a scope and which
// lease holds it. The durable part (`store.session_ledger`) changes only through
// an owner claim, so a replaced runtime or a finished turn cannot write its
// session back; the process part is the registry of live leases.

import { randomUUID } from 'node:crypto';

const ROUTER_KEY = 'router';

export function routerScope() {
  return Object.freeze({ kind: 'router', taskId: null, key: ROUTER_KEY });
}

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
// `store` absent means the book is process-only.
  constructor({ client, store = null, logger = null } = {}) {
    if (!client || typeof client.lease !== 'function') {
      throw new TypeError('a DSH session book needs a session client');
    }
    this.client = client;
    this.store = store;
    this.logger = logger;
    this.entries = new Map();
  }

// must both keep a lease.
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

  entry(scope, owner) {
    return this.entries.get(registryKey(scope, owner)) ?? null;
  }

  entriesOf(scope) {
    return [...this.entries.values()].filter(entry => entry.scope.key === scope.key);
  }

  adopt(entry, sessionId) {
    if (!entry) return null;
    entry.sessionId = sessionId;
    return entry;
  }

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

  lost() {
    this.entries.clear();
  }

  forget(entry) {
    if (!entry) return;
    const key = registryKey(entry.scope, entry.owner);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  // A task leaves DSH: seal the leases it holds and forget the row, so the
  // session is not kept resident for a task that no longer runs here.
  async releaseTask(taskId) {
    const scope = taskScope(taskId);
    const entries = this.entriesOf(scope);
    for (const entry of entries) this.entries.delete(registryKey(entry.scope, entry.owner));
    this.forgetTask(taskId);
    await Promise.allSettled(entries.map(entry => entry.lease.release()));
    return entries.length;
  }

  async closeKind(kind) {
    const entries = [...this.entries.values()].filter(entry => entry.scope.kind === kind);
    for (const entry of entries) this.entries.delete(registryKey(entry.scope, entry.owner));
    await Promise.allSettled(entries.map(entry => entry.lease.release()));
  }

  taskSession(taskId) {
    return this.store?.getScopedSession?.(taskScope(taskId).key) ?? null;
  }

// writes fail the compare-and-set, so a stale turn cannot clear or replace a
  claimTask(taskId, owner) {
    if (!this.store?.claimScopedSession) return null;
    if (typeof owner !== 'string' || owner === '') return null;
    const scope = taskScope(taskId);
    return this.store.claimScopedSession({
      scopeKey: scope.key, kind: scope.kind, taskId: scope.taskId, owner,
    });
  }

  publishTask(claim, { sessionId, runtime = 'dsh', policyHash = null, epoch = 0 }) {
    if (!claim) return false;
    return this.store.publishScopedSession(claim, {
      sessionId, runtime, policyHash, epoch, sessionReady: true, syncedThroughSeq: 0,
    });
  }

// A failed turn records nothing to resume; `stopped` never calls this.
  clearTask(claim) {
    if (!claim) return false;
    return this.store.clearScopedSession(claim);
  }

// Undo a claim whose lease never ran: only the row this claim created is
  releaseTaskClaim(claim) {
    if (!claim?.created) return false;
    return this.store?.deleteOwnedScopedSession?.({ scopeKey: claim.scopeKey, owner: claim.owner }) ?? false;
  }

// runtime: its dsh session must not be resumed if it ever comes back.
  forgetTask(taskId) {
    return this.store?.deleteScopedSession?.(taskScope(taskId).key) ?? false;
  }

  // A task's fixed Worker policy changed: the session recorded under the old
  // policy must not be resumed. Claim the row under a fresh owner and clear
  // its session (owner CAS), leaving the authoritative empty row a failed
  // turn leaves: the next turn opens a new session, and a late write from the
  // old owner cannot put the retired session back.
  resetTask(taskId, owner = `policy:${randomUUID()}`) {
    const claim = this.claimTask(taskId, owner);
    if (!claim) return false;
    return this.clearTask(claim);
  }
}
