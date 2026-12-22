// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the durable session ledger's crash windows (SPEC §5.9):
// a pre-ledger projection stays the resume target until a turn really runs,
// a restart re-owns the router row, a downgrade is reconciled on open, the
// native handle stays paired with the ledger session, and a task moving off
// DSH retires its session.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { DshSessionBook } from '../src/dsh-session-book.mjs';
import { DshWorkerPool } from '../src/dsh-worker.mjs';
import { checkProperty, dropOne } from './fixtures/dsh-property-gen.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

const quiet = Object.freeze({
  debug() {}, info() {}, warn() {}, error() {}, child() { return this; },
});

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let sequence = 0;
  return {
    dir,
    // A fresh database per case (and per reopen): checks never share rows.
    file: () => {
      sequence += 1;
      return path.join(dir, `state-${sequence}.sqlite3`);
    },
    open: (file) => new Store(file, quiet),
  };
}

// A worker client whose resume/open/setAuthority failures are scripted per turn.
function scriptedWorkerClient() {
  let counter = 0;
  const client = {
    running: true,
    stateName: 'running',
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    leases: [],
    lostHandlers: new Set(),
    failResume: null,
    failAuthority: null,
    loseOnOpen: false,
    resumed: [],
    lease(spec) {
      counter += 1;
      const lease = {
        spec,
        sessionId: `session-${counter}`,
        attempt: `attempt-${counter}`,
        authority: spec.authority,
        state: 'new',
        releases: 0,
        prompts: [],
        notifications: new Set(),
        ovsaSeq: 0,
        async open() {
          if (client.loseOnOpen) { lease.state = 'lost'; throw Object.assign(new Error('dsh exited (code 1, signal null)'), { code: 'DSH_CONNECTION_LOST' }); }
          lease.state = 'open';
          return { sessionId: lease.sessionId, cwd: spec.cwd };
        },
        async resume(id) {
          client.resumed.push(id);
          if (client.failResume) { lease.state = 'failed'; throw client.failResume; }
          lease.sessionId = id;
          lease.state = 'open';
          return { sessionId: id };
        },
        async setAuthority(authority) {
          if (client.failAuthority) throw client.failAuthority;
          lease.authority = authority;
          return { authority };
        },
        request(method, params) {
          if (method === 'session/prompt') {
            lease.prompts.push({ authority: lease.authority, text: params.contentBlocks[0].text });
            lease.emit({ type: 'user/message', data: { id: `m-${lease.prompts.length}` } });
            lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
            lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
            return Promise.resolve({ messageId: `m-${lease.prompts.length}` });
          }
          return Promise.resolve();
        },
        onNotification(fn) { lease.notifications.add(fn); return () => lease.notifications.delete(fn); },
        emit(event) {
          const type = event.type;
          const seq = ++lease.ovsaSeq;
          const params = {
            sessionId: lease.sessionId, seq, sourceSeq: seq,
            turnId: type === 'user/message' ? null : 1,
            type, payload: ovsaPayload(type, event.data ?? event.payload ?? {}),
          };
          if (!lease.eventStream.observeEvent(params)) return;
          for (const fn of lease.notifications) fn({ method: DSH_OVSA_NOTIFICATIONS.event, params });
        },
        async release() { lease.releases += 1; lease.state = 'sealed'; },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      client.leases.push(lease);
      return lease;
    },
    onConnectionLost(fn) { client.lostHandlers.add(fn); return () => client.lostHandlers.delete(fn); },
  };
  return client;
}

const poolConfig = { workspace: '/tmp/w', dataDir: '/tmp/prop-data', actionSocketPath: '/tmp/prop-data/a.sock' };

// ---- pre-ledger checkpoint vs ledger row ------------------------------------

const TURN_OUTCOMES = ['success', 'transientResume', 'transientAuthority', 'sessionLost', 'connectionLost', 'stopped'];

function checkpointCase(rng, run) {
  // Two seeded crash-window cases: a pre-ledger projection whose first turn
  // reports the session gone (the ledger row becomes authoritative and empty)
  // must be followed by a fresh session, not by the stale projection.
  if (run === 0) return { preLedger: true, outcomes: ['sessionLost', 'success'] };
  if (run === 1) return { preLedger: true, outcomes: ['sessionLost', 'transientResume'] };
  const outcomes = [];
  const length = rng.int(1, 4);
  for (let i = 0; i < length; i += 1) outcomes.push(rng.pick(TURN_OUTCOMES));
  return { preLedger: rng.bool(0.5), outcomes };
}

test('property: a pre-ledger checkpoint survives until a turn really runs', async (t) => {
  const { open, file } = tempStore(t);
  await checkProperty({
    name: 'pre-ledger checkpoint across failures',
    seed: 0xc4ec0000,
    runs: 30,
    gen: checkpointCase,
    shrink: (input) => [
      ...dropOne(input.outcomes).map((outcomes) => ({ ...input, outcomes })),
      { ...input, preLedger: true },
    ],
    async check({ preLedger, outcomes }) {
      const store = open(file());
      try {
        const projection = 'projection-session';
        const task = { id: 't1', runtime: 'dsh', native_session: preLedger ? projection : null,
          workdir: '/tmp/w/t1', turns: 1 };
        if (!preLedger) {
          const seed = store.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'seed-turn' });
          store.publishScopedSession(seed, { sessionId: 'seed-session' });
        }
        // The resume target the book says is authoritative right now: the
        // ledger row if there is one (even an empty one), else the projection
        // for a task from before the ledger.
        const currentTarget = () => {
          const row = store.getScopedSession('task:t1');
          return row ? row.sessionId ?? null : task.native_session ?? null;
        };
        let expectedTarget = currentTarget();

        for (let index = 0; index < outcomes.length; index += 1) {
          const outcome = outcomes[index];
          // Each turn runs on a fresh process, as after a DSH restart: the
          // resume path is what decides whether the checkpoint survives.
          const client = scriptedWorkerClient();
          const book = new DshSessionBook({ client, store });
          const pool = new DshWorkerPool({ client, config: poolConfig, book });
          const current = { ...task, native_session: preLedger ? projection : null, turns: index + 1 };
          // A resume-path failure needs something to resume: with no target the
          // turn opens a fresh session and the scripted failure never fires.
          const resuming = expectedTarget !== null;
          if (resuming && outcome === 'transientResume') client.failResume = new Error('dsh is temporarily unavailable');
          if (outcome === 'transientAuthority') client.failAuthority = new Error('authority endpoint unavailable');
          if (resuming && outcome === 'sessionLost') {
            client.failResume = new Error(`session "${expectedTarget}" does not exist`);
          }
          if (resuming && outcome === 'connectionLost') {
            client.failResume = Object.assign(new Error('dsh exited (code 1, signal null)'), { code: 'DSH_CONNECTION_LOST' });
          } else if (!resuming && outcome === 'connectionLost') {
            client.loseOnOpen = true;
          }
          // The outcome the turn will really take.
          const effective = (outcome === 'transientResume' || outcome === 'sessionLost') && !resuming
            ? 'success' : outcome;

          const handle = pool.start({ task: current, prompt: `p${index}`,
            authority: `tok-${index}`, policy: 'P' });
          if (outcome === 'stopped') handle.stop();
          const result = await handle.done;
          const row = store.getScopedSession('task:t1');
          // The resume target is the book's answer, not a stale projection: an
          // empty authoritative row must open a fresh session, never resume the
          // task's old projection. A stopped turn never acquires a lease.
          if (outcome === 'stopped') {
            assert.deepEqual(client.resumed, [], 'a stopped turn resumes nothing');
          } else if (expectedTarget === null) {
            assert.deepEqual(client.resumed, [], 'an empty authoritative row opens a new session');
          } else {
            assert.deepEqual(client.resumed, [expectedTarget], 'the turn resumes the authoritative target');
          }

          if (effective === 'success') {
            assert.equal(result.error, null, `turn ${index} succeeded`);
            assert.equal(row?.sessionId, result.nativeSession, 'a successful turn publishes its session');
            expectedTarget = result.nativeSession;
            if (preLedger && index === 0) {
              assert.equal(result.nativeSession, projection, 'the pre-ledger projection is what the first turn resumed');
            }
          } else if (effective === 'sessionLost') {
            assert.equal(result.sessionLost, true, 'a vanished session is a sessionLost result');
            assert.equal(row?.sessionId ?? null, null, 'the vanished session leaves an empty authoritative row');
            expectedTarget = null;
          } else if (effective === 'transientResume' || outcome === 'transientAuthority') {
            assert.ok(result.error, 'the turn reports its failure');
            assert.equal(Boolean(result.sessionLost), false, 'a passing failure is not a lost session');
            assert.equal(currentTarget(), expectedTarget,
              'a passing failure keeps whatever checkpoint was authoritative before');
          } else if (effective === 'connectionLost') {
            assert.equal(result.connectionLost, true, 'a lost connection is reported as such');
            assert.equal(currentTarget(), expectedTarget, 'a lost connection keeps the checkpoint');
          } else {
            assert.equal(result.error, 'stopped');
            assert.equal(currentTarget(), expectedTarget, 'a stopped turn never clears a checkpoint');
          }
          // A pre-ledger task's first claim must not shadow its projection:
          // after any turn that did not publish, the target is still the
          // projection, never an empty authoritative row.
          if (preLedger && expectedTarget === projection) {
            assert.equal(store.getScopedSession('task:t1')?.sessionId ?? projection, projection);
          }
          await pool.close();
        }
      } finally {
        store.close();
      }
    },
  });
});

// ---- router boot re-own + downgrade reconcile -------------------------------

function bootCase(rng) {
  const epochs = rng.int(1, 4);
  return { epochs, downgrade: rng.bool(0.5), clearOnDowngrade: rng.bool(0.4) };
}

test('property: a restarted generation owns the router row and reconciles a downgrade', async (t) => {
  const { open, file } = tempStore(t);
  await checkProperty({
    name: 'router boot re-own and downgrade reconcile',
    seed: 0xb0070000,
    runs: 24,
    gen: bootCase,
    shrink: (input) => [{ ...input, epochs: 1, downgrade: false, clearOnDowngrade: false }],
    async check({ epochs, downgrade, clearOnDowngrade }) {
      const dbFile = file();
      let store = open(dbFile);
      try {
        let lastSession = null;
        let epoch = 1;
        for (let generation = 1; generation <= epochs; generation += 1) {
          const token = `token-${generation}`;
          const cognition = store.initializeCognition('dsh', token);
          epoch = cognition.epoch;
          if (lastSession) {
            // A fresh daemon generation publishes the session it inherited.
            assert.equal(store.publishOwnedSession({
              runtime: 'dsh', authorityToken: token, sessionId: lastSession,
              policyHash: 'policy', epoch,
            }), true, 'the new generation owns the row it inherited');
            assert.equal(store.advanceOwnedSessionAcceptance({
              runtime: 'dsh', authorityToken: token, sessionId: lastSession,
              epoch, acceptedThroughSeq: generation * 3,
            }), true, 'the acceptance watermark persists after a restart');
            assert.equal(store.markOwnedSessionUnresumable({
              runtime: 'dsh', authorityToken: token, sessionId: lastSession, epoch,
            }), true, 'a mid-turn stop can demote after a restart');
            assert.equal(store.getGlobalSession().sessionReady, false);
            // Re-publish so the next generation inherits a ready session. The
            // native handle belongs to the session it was published with, so a
            // new publish without one never pairs a stale handle.
            assert.equal(store.publishOwnedSession({
              runtime: 'dsh', authorityToken: token, sessionId: lastSession,
              policyHash: 'policy', epoch, nativeSessionId: `native-${generation}-again`,
            }), true);
            assert.equal(store.getNativeSessionId(), `native-${generation}-again`);
          }
          const sessionId = `router-${generation}`;
          assert.equal(store.publishOwnedSession({
            runtime: 'dsh', authorityToken: token, sessionId, policyHash: 'policy', epoch,
            nativeSessionId: `native-${generation}`,
          }), true);
          assert.equal(store.getGlobalSession().sessionId, sessionId);
          assert.equal(store.getNativeSessionId(), `native-${generation}`,
            'the native handle mirrors the ledger session');
          lastSession = sessionId;

          // A stale token from an earlier generation cannot write back.
          if (generation > 1) {
            assert.equal(store.publishOwnedSession({
              runtime: 'dsh', authorityToken: `token-${generation - 1}`, sessionId: 'stale',
              policyHash: 'policy', epoch,
            }), false, 'a dead generation cannot publish over the new one');
            assert.equal(store.markOwnedSessionUnresumable({
              runtime: 'dsh', authorityToken: `token-${generation - 1}`, sessionId, epoch,
            }), false, 'a dead generation cannot demote the new one');
            assert.equal(store.getGlobalSession().sessionId, sessionId);
          }
          if (generation < epochs) {
            store.close();
            if (downgrade) {
              // A 0.5.8 daemon knows nothing of the ledger: it writes meta only.
              const raw = new Store(dbFile, quiet);
              raw.db.prepare("DELETE FROM session_ledger WHERE scope_key = 'router'").run();
              if (clearOnDowngrade) {
                raw.db.prepare("DELETE FROM meta WHERE key IN ('global_session_id','global_session_runtime','global_policy_hash','global_session_ready')").run();
              }
              raw.close();
            }
            store = open(dbFile);
            if (downgrade) {
              const migrated = store.getScopedSession('router');
              if (clearOnDowngrade) {
                assert.equal(migrated?.sessionId ?? null, null, 'a downgrade that cleared the session is reconciled');
                lastSession = null;
              } else {
                assert.equal(migrated?.sessionId, lastSession,
                  'a downgrade that wrote only meta is reconciled into the ledger on open');
              }
            }
          }
        }
      } finally {
        store.close();
      }
    },
  });
});

// ---- forgetTask retires a scope ---------------------------------------------

test('property: retiring a task scope resets its generation and never resumes the old id', async (t) => {
  const { open, file } = tempStore(t);
  await checkProperty({
    name: 'forgetTask retirement',
    seed: 0xf069e000,
    runs: 20,
    gen: (rng) => ({ claims: rng.int(1, 4), retire: rng.bool(0.7), sessionId: rng.string('abc', 1, 4) }),
    shrink: (input) => [{ ...input, claims: 1 }],
    async check({ claims, retire, sessionId }) {
      const store = open(file());
      try {
        const book = new DshSessionBook({ client: { lease() { throw new Error('no lease'); } }, store });
        let lastClaim = null;
        for (let i = 0; i < claims; i += 1) {
          lastClaim = book.claimTask('t1', `turn-${i}`);
          assert.equal(book.publishTask(lastClaim, { sessionId: `${sessionId}-${i}` }), true);
        }
        assert.equal(book.taskSession('t1').sessionId, `${sessionId}-${claims - 1}`);
        if (!retire) return;
        assert.equal(book.forgetTask('t1'), true);
        assert.equal(book.taskSession('t1'), null, 'a retired scope has no row');
        const again = book.claimTask('t1', 'turn-again');
        assert.equal(again.generation, 1, 'a retired scope starts a fresh generation');
        assert.equal(again.created, true);
        assert.equal(book.publishTask(again, { sessionId: 'fresh' }), true);
        assert.equal(book.taskSession('t1').sessionId, 'fresh');
      } finally {
        store.close();
      }
    },
  });
});
