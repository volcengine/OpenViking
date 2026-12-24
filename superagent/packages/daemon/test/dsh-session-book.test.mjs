// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one session ledger and the lease registry over it: a router scope and
// one scope per task, each changed only by its current owner.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { DshSessionBook, routerScope, taskScope } from '../src/dsh-session-book.mjs';
import { removeTempDir } from './safe-rm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function fakeClient() {
  const client = {
    leases: [],
    lease(spec) {
      const attempt = `attempt-${client.leases.length + 1}`;
      const lease = {
        spec, attempt, sessionId: `session-${client.leases.length + 1}`,
        state: 'new', released: 0,
        async open() { lease.state = 'open'; return { sessionId: lease.sessionId }; },
        async resume(sessionId) { lease.sessionId = sessionId; lease.state = 'open'; return { sessionId }; },
        async release() { lease.released += 1; lease.state = 'sealed'; },
      };
      client.leases.push(lease);
      return lease;
    },
  };
  return client;
}

describe('session scopes', () => {
  it('keys the router once and every task by its stable id', () => {
    assert.deepEqual(routerScope(), { kind: 'router', taskId: null, key: 'router' });
    assert.deepEqual(taskScope('t12'), { kind: 'task', taskId: 't12', key: 'task:t12' });
    assert.notEqual(taskScope('t12').key, taskScope('t13').key);
    assert.throws(() => taskScope(''), /non-empty task id/);
    assert.throws(() => taskScope('a\u0000b'), /NUL/);
  });
});

describe('the durable ledger', () => {
  let directory;
  let store;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-session-book-'));
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
  });

  afterEach(() => {
    try { store.close(); } catch {}
    removeTempDir(directory);
  });

  it('publishes each scope under its own owner and keeps the scopes apart', () => {
    const router = store.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'runtime-a' });
    assert.equal(router.generation, 1);
    assert.equal(store.publishScopedSession(router, {
      sessionId: 'router-session', runtime: 'dsh', policyHash: 'policy', epoch: 1,
    }), true);

    const taskA = store.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'attempt-a' });
    const taskB = store.claimScopedSession({ scopeKey: 'task:t2', kind: 'task', taskId: 't2', owner: 'attempt-b' });
    assert.equal(store.publishScopedSession(taskA, { sessionId: 'shared-id' }), true);
    assert.equal(store.publishScopedSession(taskB, { sessionId: 'shared-id' }), true);

    assert.equal(store.getGlobalSession().sessionId, 'router-session');
    assert.equal(store.getScopedSession('task:t1').sessionId, 'shared-id');
    assert.equal(store.getScopedSession('task:t2').sessionId, 'shared-id');
    assert.equal(store.getScopedSession('router').sessionId, 'router-session');
    // A task claim does not touch the router row, and the same native id can
    // belong to both task scopes without one overwriting the other.
    assert.equal(store.getGlobalSession().runtime, 'dsh');
    assert.equal(store.getScopedSession('task:t1').kind, 'task');
  });

  it('lets only the current owner write, so a stale turn cannot clear a newer session', () => {
    const first = store.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-1' });
    assert.equal(store.publishScopedSession(first, { sessionId: 'session-1' }), true);

    const second = store.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-2' });
    assert.equal(second.generation, 2);
    assert.equal(store.publishScopedSession(first, { sessionId: 'stale' }), false,
      'the replaced turn cannot publish');
    assert.equal(store.clearScopedSession(first), false,
      'the replaced turn cannot clear');
    assert.equal(store.getScopedSession('task:t1').sessionId, 'session-1');

    assert.equal(store.publishScopedSession(second, { sessionId: 'session-2' }), true);
    assert.equal(store.clearScopedSession(second), true);
    assert.equal(store.getScopedSession('task:t1').sessionId, null);
    assert.equal(store.getScopedSession('task:t1').sessionReady, false);
  });

  it('advances the acceptance watermark monotonically under the owner', () => {
    const claim = store.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'runtime-a' });
    store.publishScopedSession(claim, { sessionId: 's', runtime: 'dsh', epoch: 1 });
    assert.equal(store.advanceScopedSessionAcceptance(claim, 7), true);
    assert.equal(store.advanceScopedSessionAcceptance(claim, 4), true);
    assert.equal(store.getScopedSession('router').syncedThroughSeq, 7);
    assert.equal(store.advanceScopedSessionAcceptance({ ...claim, owner: 'gone' }, 9), false);
  });

  it('migrates the router session that used to live in meta only', () => {
    const database = path.join(directory, 'legacy.sqlite3');
    const legacy = new DatabaseSync(database);
    legacy.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
    const insert = legacy.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
    insert.run('global_session_id', 'old-session');
    insert.run('global_policy_hash', 'old-policy');
    insert.run('global_session_runtime', 'claude');
    insert.run('global_session_epoch', '4');
    insert.run('global_session_synced_through_seq', '12');
    insert.run('global_session_ready', '1');
    legacy.close();

    const migrated = new Store(database, quietLogger);
    try {
      assert.deepEqual(migrated.getGlobalSession(), {
        sessionId: 'old-session',
        policyHash: 'old-policy',
        runtime: 'claude',
        epoch: 4,
        syncedThroughSeq: 12,
        sessionReady: true,
      });
      assert.equal(migrated.getScopedSession('router').owner, 'migrated');
    } finally {
      migrated.close();
    }
  });

  it('keeps the router write fence on the cognition generation', () => {
    const cognition = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('router-1', 'policy', { epoch: cognition.epoch });
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-2',
      policyHash: 'policy', epoch: cognition.epoch,
    }), true);
    assert.equal(store.getMetaStatement.get('global_session_id')?.value, 'router-2',
      'the meta keys stay a downgrade mirror of the ledger row');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-2',
      policyHash: 'policy', epoch: cognition.epoch, nativeSessionId: 'native-2',
    }), true);
    assert.equal(store.getNativeSessionId(), 'native-2',
      'the native handle mirror belongs to the ledger session');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-0', sessionId: 'stale',
      policyHash: 'policy', epoch: cognition.epoch,
    }), false);
    assert.equal(store.getGlobalSession().sessionId, 'router-2');
    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'dsh', authorityToken: 'token-0', sessionId: 'router-2', epoch: cognition.epoch,
    }), false);
    assert.equal(store.getGlobalSession().sessionReady, true);
  });

  it('does not let a publication claim the row back from a newer owner', () => {
    const cognition = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('owned', 'policy', { epoch: cognition.epoch });
    store.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'newer-owner' });
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'stale',
      policyHash: 'policy', epoch: cognition.epoch,
    }), false, 'publication is a compare-and-set, not a re-claim');
    assert.equal(store.getGlobalSession().sessionId, 'owned');
  });

  it('re-owns the router row at boot so the next generation can publish and accept', () => {
    const first = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('router-1', 'policy', { runtime: 'dsh', epoch: first.epoch });
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-1',
      policyHash: 'policy', epoch: first.epoch,
    }), true);
    store.close();

    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const second = store.initializeCognition('dsh', 'token-2');
    assert.equal(store.getScopedSession('router').owner, 'dsh:token-2:1');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1',
      policyHash: 'policy', epoch: second.epoch,
    }), true, 'the new generation owns the row it inherited');
    assert.equal(store.advanceOwnedSessionAcceptance({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1',
      epoch: second.epoch, acceptedThroughSeq: 7,
    }), true, 'the acceptance watermark keeps persisting after a restart');
    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1', epoch: second.epoch,
    }), true, 'a mid-turn stop can still demote the session after a restart');
    assert.equal(store.getGlobalSession().sessionReady, false);
  });

  it('reconciles a downgrade that wrote only the old meta keys', () => {
    store.setGlobalSession('before', 'policy-1', { runtime: 'dsh', epoch: 1 });
    // A 0.5.8 daemon knows nothing about the ledger: it writes meta only.
    store.setMetaStatement.run('global_session_id', 'after-downgrade');
    store.setMetaStatement.run('global_policy_hash', 'policy-2');
    store.setMetaStatement.run('global_session_ready', '0');
    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.getGlobalSession().sessionId, 'after-downgrade');
    assert.equal(store.getGlobalSession().sessionReady, false);
    assert.equal(store.getScopedSession('router').owner, 'migrated');

    // A downgrade that cleared the session must not be resurrected from the row.
    store.clearGlobalSession();
    store.setMetaStatement.run('global_session_id', 'transient');
    store.setGlobalSession('row-only', 'policy-3');
    store.deleteGlobalSessionStatement.run();
    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.getGlobalSession().sessionId, null);
  });

  it('forgets a whole task scope, not just the session in it', () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client, store });
    const claim = book.claimTask('t1', 'attempt-old');
    assert.equal(book.publishTask(claim, { sessionId: 'retired' }), true);
    assert.equal(book.taskSession('t1').sessionId, 'retired');

    assert.equal(book.forgetTask('t1'), true);
    assert.equal(book.taskSession('t1'), null, 'the row is gone, so a task back on dsh starts fresh');
    const next = book.claimTask('t1', 'attempt-new');
    assert.equal(next.generation, 1, 'the next claim starts a new generation');
    assert.equal(book.taskSession('t1').sessionId, null);
  });
});

describe('the lease registry', () => {
  it('keeps a router and a task lease for the same owner apart', () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const router = book.createLease(routerScope(), 'router:1', { role: 'router' });
    const task = book.createLease(taskScope('t1'), 't1', { role: 'worker' });
    assert.equal(book.entriesOf(routerScope()).length, 1);
    assert.equal(book.entriesOf(taskScope('t1')).length, 1);
    assert.equal(book.entry(routerScope(), 'router:1'), router);
    assert.equal(book.entry(taskScope('t1'), 't1'), task);
    assert.equal(book.entry(taskScope('t2'), 't2'), null);
    assert.throws(() => book.createLease(routerScope(), 'router:1', {}), /already has a live lease/);
  });

  it('adopts the opened session and releases on close', async () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const entry = book.createLease(taskScope('t1'), 't1', {});
    await entry.lease.open();
    book.adopt(entry, 'resumed-session');
    assert.equal(entry.sessionId, 'resumed-session');
    await book.close(entry);
    assert.equal(book.entry(taskScope('t1'), 't1'), null);
    assert.equal(client.leases[0].released, 1);
  });

  it('seals the task lease and forgets its row when the task leaves dsh', async (t) => {
    const client = fakeClient();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-book-release-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    t.after(() => { store.close(); removeTempDir(directory); });
    const book = new DshSessionBook({ client, store });
    const claim = store.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-1' });
    assert.equal(store.publishScopedSession(claim, { sessionId: 'session-left' }), true);
    const entry = book.createLease(taskScope('t1'), 't1', {});
    await entry.lease.open();
    assert.equal(await book.releaseTask('t1'), 1);
    assert.equal(book.entry(taskScope('t1'), 't1'), null, 'the dead registry entry is gone');
    assert.equal(client.leases[0].released, 1, 'the lease is sealed, not left resident');
    assert.equal(book.taskSession('t1'), null, 'the row no longer names the retired session');
  });

  it('drops a lost registry without releasing a lease the process took with it', async () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const entry = book.createLease(taskScope('t1'), 't1', {});
    await entry.lease.open();
    book.lost();
    assert.equal(book.entries.size, 0);
    assert.equal(client.leases[0].released, 0);
  });

});
