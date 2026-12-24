// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The implicit invariants of the v2 DSH adapter (SPEC §5), each with the check
// that backs it in `dsh-invariants.md`:
//
//   CL  DshSessionClient lifecycle (start/stop/recycle/sealed)
//   LS  SessionLease state machine (new/opening/open/failed/lost/sealed)
//   BT  bind/abandon idempotency and the attempt fence (the plugin's bind table)
//   SB  router/task session ledger owner claim
//   AU  authority refresh per turn
//   TR  turn reducer: one terminal verdict, usage quality, the wait loop
//   EV  event routing: sessionId filter and order
//   WP  worker pool admission (default unlimited, optional cap)
//   SE  settings endpoint lifecycle
//   RS  connection loss and the restart budget
//
// The nine former `COUNTEREXAMPLE` tests now assert the fixed semantics (see
// dsh-counterexample-fix-report.md): they pin the correct behaviour so a
// regression fails them. A `BOUNDARY` test pins a gap whose impact is argued to
// be nil with today's wiring. Nothing here spawns a real `dsh`.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { DshSessionClient, SessionLease } from '../src/dsh-client.mjs';
import {
  DSH_BRIDGE_DAEMON_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, DSH_ERROR_CODES,
  DSH_METHODS, DSH_MODULES_SERVICE, DSH_NOTIFICATIONS, DSH_PROTOCOL, DSH_SESSION_ABANDON_METHOD,
  DSH_SESSION_BIND_METHOD, DSH_SESSION_RELEASE_METHOD, DSH_SESSION_SERVICE,
} from '../src/dsh-contract.mjs';
import { apply as applySessionsPlugin } from '../src/dsh-plugin/index.mjs';
import {
  DSH_WORKER_MAX_CONCURRENCY, DshWorkerPool, dshWorkerConcurrency,
} from '../src/dsh-worker.mjs';
import { DshSessionBook, routerScope, taskScope } from '../src/dsh-session-book.mjs';
import {
  DSH_TERMINAL_KINDS, applyDshTurnEvent, dshTurnOutcome, dshTurnState, dshTurnTerminal,
  markDshEntryObserved, waitForDshTurn,
} from '../src/dsh-turn.mjs';
import {
  DSH_OVSA_EVENT_TYPES, DSH_OVSA_NOTIFICATIONS, DshEventStream,
} from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';
import {
  dshSettingsEndpointPath, ensureDshSettingsApi, readDshSettingsEndpoint, startDshSettingsApi,
} from '../src/dsh-settings-api.mjs';
import { Store } from '../src/store.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const bindSpec = (over = {}) => ({
  role: 'router', owner: 'router', policy: 'policy text', cwd: '/tmp', skillDirs: [],
  socketPath: '/tmp/ovsa-invariants.sock', authority: 'token-1', ...over,
});
const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A seeded generator, so a failure names the seed that found it.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// A fake child process: only the surface DshSessionClient._spawn touches.
//
// `pid = 0` makes `terminateProcessTree` a no-op (`if (!child?.pid) return`), so
// a test decides when the process reports its exit. That is not a convenience:
// a real child killed by `_close` reports `exit` on a later macrotask, which is
// exactly the window the CL4/EV3 counterexamples are about.
// ---------------------------------------------------------------------------
function fakeChild({ behavior = {} } = {}) {
  const child = new EventEmitter();
  child.pid = 0;
  child.exitCode = null;
  child.signalCode = null;
  child.writes = [];
  child.stdin = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.kill = (signal) => child.exit(null, signal ?? 'SIGTERM');
  child.exit = (code = 0, signal = null) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  child.writeFrame = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
  child.answer = (frame) => {
    const respond = (result) => child.writeFrame({ jsonrpc: '2.0', id: frame.id, result });
    if (behavior.onFrame?.(frame, respond, child) === true) return;
    if (frame.method === DSH_METHODS.hello) {
      if (behavior.hello === 'incompatible') {
        respond({ bridge: 'not-the-ovsa-bridge', version: 1, methods: [] });
      } else {
        respond({
          bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION,
          protocol: DSH_PROTOCOL,
          methods: [...DSH_BRIDGE_DAEMON_METHODS],
          capabilities: {
            events: frame.params?.capabilities?.events === true ? [...DSH_OVSA_EVENT_TYPES] : [],
            rawEvents: false,
          },
          ...(behavior.helloExtra ?? {}),
        });
      }
      return;
    }
    if (frame.method === DSH_METHODS.shutdown) {
      respond({});
      if (behavior.exitOnShutdown !== false) {
        if (behavior.shutdownDelayMs) setTimeout(() => child.exit(0, null), behavior.shutdownDelayMs);
        else child.exit(0, null);
      }
      return;
    }
    respond(behavior.answer ?? {});
  };
  child.stdin.write = (text) => {
    for (const line of String(text).split('\n').filter(Boolean)) {
      const frame = JSON.parse(line);
      child.writes.push(frame);
      child.answer(frame);
    }
    return true;
  };
  return child;
}

function clientHarness(t, { behaviors = [{}], recycleSealedSessions, recycleIdleMs, timeouts = {} } = {}) {
  const spawned = [];
  const losses = [];
  const client = new DshSessionClient({
    launch: { bin: 'fake-dsh', args: [], cwd: '/tmp', env: {} },
    handshake: {},
    timeouts: {
      startTimeoutMs: 300, controlTimeoutMs: 300, releaseTimeoutMs: 300, recycleGraceMs: 100, ...timeouts,
    },
    spawnChild: () => {
      const child = fakeChild({ behavior: behaviors[spawned.length] ?? {} });
      spawned.push(child);
      return child;
    },
    ...(recycleSealedSessions === undefined ? {} : { recycleSealedSessions }),
    ...(recycleIdleMs === undefined ? {} : { recycleIdleMs }),
  });
  client.onConnectionLost((error) => losses.push(error));
  t.after(async () => { await client.stop({ graceMs: 20 }).catch(() => {}); });
  return { client, spawned, losses };
}

// One child's request log, by method.
const methods = (child) => child.writes.filter((frame) => frame.method).map((frame) => frame.method);

describe('client lifecycle (CL)', () => {
  it('CL1: concurrent starts share one process; a start on a running client is a no-op', async (t) => {
    const { client, spawned } = clientHarness(t);
    await Promise.all([client.start(), client.start()]);
    assert.equal(spawned.length, 1, 'two starts spawned one process');
    assert.equal(client.stateName, 'running');
    assert.equal(await client.start(), client);
    assert.equal(spawned.length, 1, 'a running start does not spawn again');
  });

  it('CL2: an unexpected exit reports one loss, fails every lease, and refuses new ones', async (t) => {
    const { client, spawned, losses } = clientHarness(t);
    await client.start();
    const lease = client.lease(bindSpec());
    await lease.open();
    spawned[0].emit('error', new Error('pipe broke'));
    spawned[0].exit(1, null);
    await tick();
    assert.equal(losses.length, 1, 'error and exit of one child are one loss');
    assert.equal(client.stateName, 'stopped');
    assert.equal(lease.state, 'lost');
    assert.equal(client.sessionCount, 0);
    assert.throws(() => client.lease(bindSpec()), /dsh client is stopped/);
  });

  it('CL3: stop() is an expected exit: no loss handler runs and every lease is settled', async (t) => {
    const { client, losses } = clientHarness(t);
    await client.start();
    const lease = client.lease(bindSpec());
    await lease.open();
    const { sealed } = await client.stop();
    assert.equal(sealed, 0, 'stop() reports the sealed sessions still resident, not the live lease');
    assert.equal(losses.length, 0, 'an expected exit reports no loss');
    assert.equal(client.stateName, 'stopped');
    assert.equal(lease.state, 'lost', 'stop() settles live leases like a loss');
  });

  it('CL4: a previous child’s late exit does not close the replacement connection', async (t) => {
    const { client, spawned, losses } = clientHarness(t, { behaviors: [{ hello: 'incompatible' }, {}] });
    await assert.rejects(client.start(), /incompatible DSH SDK bridge/);
    await client.start();
    assert.equal(client.stateName, 'running');
    assert.equal(spawned.length, 2);
    // The first start's _close sent SIGKILL; a real child's exit is delivered
    // afterwards, when `this.child` is already the second process. It is the
    // first process's event and must not take the replacement down.
    spawned[0].exit(1, null);
    spawned[0].emit('error', new Error('late pipe error'));
    await tick();
    assert.equal(client.stateName, 'running', 'the stale exit left the healthy process alone');
    assert.equal(losses.length, 0, 'and reported no loss');
    assert.equal(client.child, spawned[1], 'the replacement process is the one attached');
    // The replacement’s own exit is still a loss: the guard drops stale events,
    // never the live connection’s.
    spawned[1].exit(1, null);
    await tick();
    assert.equal(client.stateName, 'stopped');
    assert.equal(losses.length, 1, 'the live child’s exit is the only loss');
  });

  it('CL5: a recycle in flight does not restart the client after stop() resolved', async (t) => {
    const { client, spawned, losses } = clientHarness(t, {
      recycleSealedSessions: 0, behaviors: [{ shutdownDelayMs: 25 }, {}],
    });
    await client.start();
    const seed = client.lease(bindSpec());
    await seed.release(); // a lease that never opened still commits the recycle
    await delay(5);
    assert.equal(client.stateName, 'stopping', 'the recycle owns the stop half');
    await client.stop();
    assert.equal(client.stateName, 'stopped');
    await delay(120);
    assert.equal(client.stateName, 'stopped', 'the recycle did not start a process after stop() resolved');
    assert.equal(spawned.length, 1, 'no second process was spawned');
    assert.equal(losses.length, 0, 'and no loss was reported');
    // A stopped client still starts on an explicit request.
    await client.start();
    assert.equal(client.stateName, 'running');
    assert.equal(spawned.length, 2);
  });

  it('CL6: an open but idle lease no longer holds the process', async (t) => {
    const { client, spawned } = clientHarness(t, { recycleSealedSessions: 1, behaviors: [{}, {}] });
    await client.start();
    const live = client.lease(bindSpec());
    await live.open();
    const seeded = client.lease(bindSpec());
    await seeded.release();
    await delay(120);
    assert.equal(spawned.length, 2, 'the idle boundary recycles with a session still leased');
    assert.equal(live.state, 'lost', 'the lease the stop settled is reported as gone');
    // Its session is not lost: a new lease resumes it on the new process by id.
    const again = client.lease(bindSpec());
    const resumed = await again.resume(live.sessionId);
    assert.equal(resumed.sessionId, live.sessionId);
    assert.equal(client.sessionCount, 1);
  });

  it('BOUNDARY CL7: releasing a never-bound lease counts as a sealed resident session', async (t) => {
    const { client, spawned } = clientHarness(t);
    await client.start();
    const lease = client.lease(bindSpec());
    await lease.release();
    assert.equal(lease.state, 'sealed');
    assert.equal(client.sealedCount, 1, 'the sealed counter includes a session DSH never had');
    assert.equal(client.sessionCount, 0);
    assert.equal(methods(spawned[0]).filter((method) => method === DSH_SESSION_RELEASE_METHOD).length, 0,
      'no release request was sent');
  });

  it('CL8: a turn in flight holds the process; its end opens the boundary', async (t) => {
    const { client, spawned } = clientHarness(t, { recycleSealedSessions: 1, behaviors: [{}, {}] });
    await client.start();
    const live = client.lease(bindSpec());
    await live.open();
    live.noteTurnStart();
    const sealed = client.lease(bindSpec());
    await sealed.release();
    await delay(60);
    assert.equal(spawned.length, 1, 'a turn in flight holds the process');
    live.takeEventsLost(); // the turn's outcome was taken: nothing is in flight
    await delay(120);
    assert.equal(spawned.length, 2, 'the boundary opens once the turn has ended');
    assert.equal(live.state, 'lost');
  });

  it('CL11: a recycle does not wait for the wire to drain, and the caller retries', async (t) => {
    const { client, spawned } = clientHarness(t, {
      recycleSealedSessions: 1,
      behaviors: [{
        onFrame: (frame) => {
          // A control request the process never answers: it is on the wire when
          // the boundary is crossed.
          if (frame.method === 'session/prompt') return true;
          return false;
        },
      }, {}],
    });
    await client.start();
    const busy = client.lease(bindSpec());
    await busy.open();
    const call = busy.request('session/prompt', { contentBlocks: [{ type: 'text', text: 'x' }] })
      .then(() => null, error => error);
    await delay(50);
    assert.equal(client.peer.pending.size, 1, 'the request is waiting for its answer');
    const seed = client.lease(bindSpec());
    await seed.release();
    await delay(150);
    assert.equal(spawned.length, 2, 'a busy wire does not keep the process resident for ever');
    const cut = await call;
    assert.equal(cut?.code, DSH_ERROR_CODES.connectionLost,
      'the cut request is the loss the caller already retries');
  });

  it('CL9: a recycle reports a replacement, never a connection loss', async (t) => {
    const { client, losses } = clientHarness(t, { recycleSealedSessions: 1, behaviors: [{}, {}] });
    const replaced = [];
    client.onProcessReplaced(() => replaced.push(true));
    await client.start();
    const seed = client.lease(bindSpec());
    await seed.release();
    await delay(120);
    assert.deepEqual(replaced, [true], 'the recycle told the owners it replaced the process');
    assert.deepEqual(losses, [], 'a deliberate recycle is not a loss');
  });

  it('CL10: a process idle past the window is recycled below the sealed count', async (t) => {
    const { client, spawned } = clientHarness(t, {
      recycleSealedSessions: 100, recycleIdleMs: 60, behaviors: [{}, {}],
    });
    await client.start();
    const lease = client.lease(bindSpec());
    await lease.open();
    await delay(250);
    assert.equal(spawned.length, 2, 'the idle window recycled the process');
    assert.equal(client.child, spawned[1], 'the process is the replacement');
    assert.equal(lease.state, 'lost');
    assert.equal(client.sealedCount, 0, 'the replacement starts with no remnants');
  });
});

// ---------------------------------------------------------------------------
// SessionLease over a stub client: the real state machine, no process.
// ---------------------------------------------------------------------------
class StubLeaseClient {
  constructor({ responder = null } = {}) {
    this.leases = new Map();
    this.sealed = new Set();
    this.running = true;
    this.stateName = 'running';
    this.logger = null;
    this.timeouts = { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 };
    this.calls = [];
    this.responder = responder ?? (() => ({}));
  }

  lease(spec) {
    const lease = new SessionLease(this, spec, randomUUID());
    this.leases.set(lease.sessionId, lease);
    return lease;
  }

  request(method, params) { return this._call(method, params); }

  _call(method, params) {
    this.calls.push({ method, params });
    return Promise.resolve(this.responder(method, params));
  }

  // The real client's rekey, kept identical on purpose (resume's fence).
  _rekey(lease, sessionId) {
    if (this.leases.has(sessionId)) throw new Error(`dsh session ${sessionId} already has a live lease`);
    this.leases.delete(lease.sessionId);
    lease._sessionId = sessionId;
    this.leases.set(sessionId, lease);
  }

  _sealed(lease) {
    this.leases.delete(lease.sessionId);
    this.sealed.add(lease.sessionId);
  }

  // The client's `_settle`: a lost connection fails every live lease.
  settle(error = Object.assign(new Error('dsh client is stopped'), { code: DSH_ERROR_CODES.connectionLost })) {
    const live = [...this.leases.values()];
    this.leases.clear();
    this.sealed.clear();
    for (const lease of live) lease._lost(error);
  }
}

const LEASE_STATES = Object.freeze(['new', 'opening', 'open', 'failed', 'lost', 'sealed']);
const LEASE_OPS = Object.freeze(['open', 'resume', 'release', 'authority', 'request', 'settle', 'failBind']);

async function runLeaseOp(client, lease, op) {
  try {
    if (op === 'open') await lease.open();
    else if (op === 'resume') await lease.resume('persisted-session');
    else if (op === 'release') await lease.release();
    else if (op === 'authority') await lease.setAuthority(`token-${randomUUID().slice(0, 8)}`);
    else if (op === 'request') await lease.request(DSH_METHODS.wait, {});
    else if (op === 'settle') client.settle();
    else if (op === 'failBind') client.failNextBind = true;
  } catch {
    // A refused operation is part of the state machine; the invariants below
    // are asserted after it exactly like after a successful one.
  }
}

function assertLeaseInvariants(client, lease) {
  assert.ok(LEASE_STATES.includes(lease.state), `lease state ${lease.state} is outside the machine`);
  const registered = client.leases.get(lease.sessionId) === lease;
  if (lease.state === 'open') assert.ok(registered, 'an open lease is registered for dispatch');
  if (['failed', 'lost', 'sealed'].includes(lease.state)) {
    assert.ok(!client.leases.has(lease.sessionId), `a ${lease.state} lease is not registered`);
  }
  for (const [sessionId, entry] of client.leases) {
    assert.equal(entry.sessionId, sessionId, 'the registry key is the lease’s session id');
  }
  const binds = client.calls.filter((call) => call.method === DSH_SESSION_BIND_METHOD);
  const abandons = client.calls.filter((call) => call.method === DSH_SESSION_ABANDON_METHOD);
  for (const call of abandons) assert.equal(call.params.attempt, lease.attempt, 'abandon carries the lease attempt');
  assert.ok(abandons.length === 0 || binds.length > 0, 'an abandon always follows a bind attempt');
  assert.ok(binds.length <= 2, 'a bind is retried at most once per lease');
}

function makeStubLease(options = {}) {
  const client = new StubLeaseClient({
    responder: (method) => {
      if (client.failNextBind && method === DSH_SESSION_BIND_METHOD) {
        client.failNextBind = false;
        throw new Error('bind refused');
      }
      return options.responder?.(method, client) ?? {};
    },
  });
  const lease = client.lease(bindSpec());
  return { client, lease };
}

describe('lease state machine (LS)', () => {
  it('LS1: the reachable state set is closed and every stable state is reachable', async () => {
    const seen = new Set();
    const queue = [[]];
    while (queue.length > 0) {
      const seq = queue.shift();
      const { client, lease } = makeStubLease();
      for (const op of seq) await runLeaseOp(client, lease, op);
      assertLeaseInvariants(client, lease);
      seen.add(lease.state);
      if (seq.length < 3) for (const op of LEASE_OPS) queue.push([...seq, op]);
    }
    for (const state of ['new', 'failed', 'lost', 'sealed']) {
      assert.ok(seen.has(state), `state ${state} is reachable`);
    }
    assert.ok([...seen].every((state) => LEASE_STATES.includes(state)));
    assert.ok(!seen.has('opening'), 'opening is an inside-an-await state, never observed between operations');
  });

  it('LS2: a seeded sequence search keeps state, registry and attempt invariants', async () => {
    for (let round = 0; round < 60; round += 1) {
      const { client, lease } = makeStubLease();
      const rng = mulberry32(0x5eed0000 + round);
      for (let step = 0; step < 8; step += 1) {
        const op = LEASE_OPS[Math.floor(rng() * LEASE_OPS.length)];
        await runLeaseOp(client, lease, op);
        assertLeaseInvariants(client, lease);
      }
    }
  });

  it('LS3: open()/resume() are only legal from new; a second one is refused', async () => {
    const { lease } = makeStubLease();
    await lease.open();
    assert.equal(lease.state, 'open');
    await assert.rejects(lease.open(), /cannot open while open/);
    await assert.rejects(lease.resume('other'), /cannot resume while open/);
  });

  it('LS4: a bind whose answer timed out is retried with the same attempt, then not abandoned', async () => {
    let binds = 0;
    const client = new StubLeaseClient({
      responder: (method) => {
        if (method === DSH_SESSION_BIND_METHOD) {
          binds += 1;
          if (binds === 1) {
            const error = new Error('dsh rpc timed out: ovsa/session/bind');
            error.rpcTimeout = true;
            throw error;
          }
        }
        return {};
      },
    });
    const lease = client.lease(bindSpec());
    await lease.open();
    const frames = client.calls.filter((call) => call.method === DSH_SESSION_BIND_METHOD);
    assert.equal(frames.length, 2, 'the lost answer is retried exactly once');
    assert.equal(frames[0].params.attempt, frames[1].params.attempt, 'the retry reuses the attempt');
    assert.equal(frames[1].params.attempt, lease.attempt);
    assert.equal(client.calls.filter((call) => call.method === DSH_SESSION_ABANDON_METHOD).length, 0);
  });

  it('LS5: a bind that never answered is rolled back; a refused bind is never abandoned', async () => {
    const timeout = new StubLeaseClient({
      responder: (method) => {
        if (method === DSH_SESSION_BIND_METHOD) {
          const error = new Error('dsh rpc timed out: ovsa/session/bind');
          error.rpcTimeout = true;
          throw error;
        }
        return {};
      },
    });
    const timedOut = timeout.lease(bindSpec());
    await assert.rejects(timedOut.open(), /timed out/);
    assert.equal(timedOut.state, 'failed');
    const abandons = timeout.calls.filter((call) => call.method === DSH_SESSION_ABANDON_METHOD);
    assert.equal(abandons.length, 1, 'the uncertain bind is abandoned');
    assert.equal(abandons[0].params.attempt, timedOut.attempt);

    const refused = new StubLeaseClient({
      responder: (method) => {
        if (method === DSH_SESSION_BIND_METHOD) throw new Error('session already exists');
        return {};
      },
    });
    const refusedLease = refused.lease(bindSpec());
    await assert.rejects(refusedLease.open(), /already exists/);
    assert.equal(refused.calls.filter((call) => call.method === DSH_SESSION_ABANDON_METHOD).length, 0,
      'a refused bind may belong to another retry and is never rolled back');
  });

  it('LS6: release() during open() is final, and open() rejects instead of resurrecting the lease', async () => {
    let openGate;
    const client = new StubLeaseClient({
      responder: (method) => {
        if (method === DSH_METHODS.workingDirectoryGet) {
          return new Promise((resolve) => { openGate = resolve; });
        }
        return {};
      },
    });
    const lease = client.lease(bindSpec());
    const opening = lease.open();
    await tick();
    assert.equal(lease.state, 'opening');
    await lease.release();
    assert.equal(lease.state, 'sealed', 'release() moved the lease to its terminal state');
    openGate({ cwd: '/tmp' });
    await assert.rejects(opening, /sealed while opening/);
    assert.equal(lease.state, 'sealed', 'the resolved open() did not overwrite sealed');
    assert.equal(client.leases.size, 0, 'and the lease is not in the dispatch table');
    assert.equal(client.sealed.size, 1, 'while it counts as a sealed session');
    const abandons = client.calls.filter((call) => call.method === DSH_SESSION_ABANDON_METHOD);
    assert.equal(abandons.length, 1, 'the bind made by the aborted open is rolled back');
    assert.equal(abandons[0].params.attempt, lease.attempt);
    // A later connection loss leaves the terminal state where it is.
    client.settle();
    assert.equal(lease.state, 'sealed', 'a sealed lease stays sealed across the loss of its process');
    await assert.rejects(lease.setAuthority('token-2'), /is sealed/);
    assert.equal(client.calls.some((call) => call.method === 'ovsa/session/authority'), false,
      'the sealed lease sends no authority request');
  });

  it('BOUNDARY LS7: resume() onto an id that already has a live lease leaves this lease registered', async () => {
    const { client, lease: first } = makeStubLease();
    await first.open();
    const second = client.lease(bindSpec());
    await assert.rejects(second.resume(first.sessionId), /already has a live lease/);
    assert.equal(second.state, 'new', 'a refused rekey leaves the lease new');
    assert.equal(client.leases.get(second.sessionId), second, 'and still registered under its provisional id');
    await second.release();
    assert.ok(!client.leases.has(second.sessionId), 'release cleans it up');
  });
});

// ---------------------------------------------------------------------------
// The plugin's bind table, driven for real through a fake DSH context.
// ---------------------------------------------------------------------------
async function sessionsPlugin() {
  const provided = {};
  const modules = {
    createMcpToolDefinition: () => ({}), skillFilesystem: { apply() {} },
    events: { isSubscribed: () => false, notify: () => ({ ok: false, reason: 'not_subscribed' }) },
  };
  const ctx = {
    get: (name) => (name === DSH_MODULES_SERVICE ? modules : undefined),
    provide: (name, service) => { provided[name] = service; },
    on: () => {},
  };
  await applySessionsPlugin(ctx);
  assert.ok(provided[DSH_SESSION_SERVICE], 'the plugin provided its bind table');
  return provided[DSH_SESSION_SERVICE];
}

const workerSpec = (over = {}) => bindSpec({ role: 'worker', owner: 'task:1', ...over });

describe('bind/abandon idempotency and the attempt fence (BT)', () => {
  it('BT1: one live bind per id; a same-attempt retry is reused, another attempt is refused', async () => {
    const sessions = await sessionsPlugin();
    assert.deepEqual(sessions.bind({ sessionId: 's1', attempt: 'A', spec: workerSpec() }), { sessionId: 's1', role: 'worker' });
    assert.deepEqual(sessions.bind({ sessionId: 's1', attempt: 'A', spec: workerSpec() }),
      { sessionId: 's1', role: 'worker', reused: true });
    assert.throws(() => sessions.bind({ sessionId: 's1', attempt: 'A', spec: workerSpec({ cwd: '/other' }) }),
      /conflicts with its bound spec/);
    assert.throws(() => sessions.bind({ sessionId: 's1', attempt: 'B', spec: workerSpec() }),
      /already bound/);
  });

  it('BT2: an abandon is fenced by the attempt and tombstones the abandoned one', async () => {
    const sessions = await sessionsPlugin();
    sessions.bind({ sessionId: 's2', attempt: 'A', spec: workerSpec() });
    assert.deepEqual(await sessions.abandon('s2', 'old-attempt'), { sessionId: 's2', abandoned: false, stale: true });
    assert.equal(sessions.size, 1, 'a stale abandon leaves the newer bind in place');
    assert.deepEqual(await sessions.abandon('s2', 'A'), { sessionId: 's2', abandoned: true });
    assert.equal(sessions.size, 0);
    assert.throws(() => sessions.bind({ sessionId: 's2', attempt: 'A', spec: workerSpec() }),
      /was abandoned/, 'the tombstone refuses the late retry');
    assert.ok(sessions.bind({ sessionId: 's2', attempt: 'B', spec: workerSpec() }), 'a fresh attempt may bind');
  });

  it('BT3: release is idempotent and monotonic; a sealed record refuses every bind', async () => {
    const sessions = await sessionsPlugin();
    sessions.bind({ sessionId: 's3', attempt: 'A', spec: workerSpec() });
    const first = sessions.release('s3');
    const second = sessions.release('s3');
    assert.equal(first, second, 'release returns the same sealing promise');
    assert.deepEqual(await first, { sealed: true });
    assert.throws(() => sessions.bind({ sessionId: 's3', attempt: 'A', spec: workerSpec() }), /is sealed/);
    assert.throws(() => sessions.bind({ sessionId: 's3', attempt: 'B', spec: workerSpec() }), /already bound/);
    assert.throws(() => sessions.setAuthority({ sessionId: 's3', authority: 't' }), /is sealed/);
  });

  it('BOUNDARY BT4: the tombstone table is bounded, so a very late abandoned attempt can bind again', async () => {
    const sessions = await sessionsPlugin();
    // Eight attempts per session are remembered; the ninth evicts the first.
    for (let index = 0; index < 9; index += 1) await sessions.abandon('late-id', `attempt-${index}`);
    assert.throws(() => sessions.bind({ sessionId: 'late-id', attempt: 'attempt-8', spec: workerSpec() }),
      /was abandoned/, 'the newest tombstone still refuses its attempt');
    assert.ok(sessions.bind({ sessionId: 'late-id', attempt: 'attempt-0', spec: workerSpec() }),
      'the evicted attempt reserved the id again');
  });

  it('BT5: setAuthority moves the one endpoint object every MCP closure reads', async () => {
    const sessions = await sessionsPlugin();
    sessions.bind({ sessionId: 's4', attempt: 'A', spec: workerSpec({ authority: 'token-1' }) });
    const record = sessions.get('s4');
    const endpoint = record.endpoint;
    assert.equal(endpoint.authority, 'token-1');
    assert.deepEqual(sessions.setAuthority({ sessionId: 's4', authority: 'token-2' }), { sessionId: 's4', authority: 'current' });
    assert.equal(endpoint.authority, 'token-2', 'the endpoint captured by the closure moved');
    assert.equal(record.endpoint, endpoint, 'the endpoint object is shared, not replaced');
    assert.throws(() => sessions.setAuthority({ sessionId: 's4', authority: ' ' }), /non-empty authority/);
  });
});

// ---------------------------------------------------------------------------
// The durable ledger's owner claim.
// ---------------------------------------------------------------------------
function ledgerStore(t) {
  const dir = tempDir(t, 'ovsa-invariants-ledger-');
  const store = new Store(path.join(dir, 'state.sqlite3'), quietLogger);
  t.after(() => store.close());
  return store;
}

describe('router/task session ledger owner claim (SB)', () => {
  it('SB1: only the current owner writes; a stale claim can neither publish nor clear', (t) => {
    const store = ledgerStore(t);
    const book = new DshSessionBook({ client: { lease: () => ({}) }, store, logger: quietLogger });
    const first = book.claimTask('task-sb1', 'owner-A');
    assert.ok(first.created);
    assert.equal(book.publishTask(first, { sessionId: 'session-A' }), true);
    const second = book.claimTask('task-sb1', 'owner-B');
    assert.ok(!second.created);
    assert.equal(book.publishTask(first, { sessionId: 'stale-A' }), false, 'a stale publish changes nothing');
    assert.equal(book.clearTask(first), false, 'a stale clear changes nothing');
    assert.equal(store.getScopedSession('task:task-sb1').sessionId, 'session-A');
    assert.equal(book.publishTask(second, { sessionId: 'session-B' }), true);
    assert.equal(store.getScopedSession('task:task-sb1').sessionId, 'session-B');
    assert.equal(book.clearTask(second), true);
    assert.equal(store.getScopedSession('task:task-sb1').sessionId, null);
  });

  it('SB2: a claim is monotonic in generation and keeps the row it did not create', (t) => {
    const store = ledgerStore(t);
    const book = new DshSessionBook({ client: { lease: () => ({}) }, store, logger: quietLogger });
    const first = book.claimTask('task-sb2', 'owner-A');
    assert.ok(first.created);
    const second = book.claimTask('task-sb2', 'owner-B');
    const third = book.claimTask('task-sb2', 'owner-C');
    assert.ok(first.generation < second.generation && second.generation < third.generation, 'generation increases');
    assert.ok(!second.created && !third.created, 'only the first claim creates the row');
    assert.equal(book.releaseTaskClaim(second), false, 'releaseTaskClaim leaves a row it did not create');
    assert.ok(store.getScopedSession('task:task-sb2'), 'the row still exists');
  });

  it('SB3: releaseTaskClaim deletes only the row that claim created', (t) => {
    const store = ledgerStore(t);
    const book = new DshSessionBook({ client: { lease: () => ({}) }, store, logger: quietLogger });
    const created = book.claimTask('task-sb3', 'owner-A');
    assert.ok(created.created);
    assert.equal(book.releaseTaskClaim(created), true);
    assert.equal(store.getScopedSession('task:task-sb3'), null);
    const existing = book.claimTask('task-sb3', 'owner-B');
    book.publishTask(existing, { sessionId: 'session-B' });
    const later = book.claimTask('task-sb3', 'owner-C');
    assert.equal(book.releaseTaskClaim(later), false, 'a claim over an existing row is not released by deleting it');
    assert.equal(store.getScopedSession('task:task-sb3').sessionId, 'session-B');
  });

  it('SB4: a seeded claim/publish/clear interleaving keeps the last claim authoritative', (t) => {
    const store = ledgerStore(t);
    const book = new DshSessionBook({ client: { lease: () => ({}) }, store, logger: quietLogger });
    const owners = ['owner-A', 'owner-B', 'owner-C'];
    let current = null;
    let expected = null;
    const rng = mulberry32(0xc0ffee);
    for (let step = 0; step < 90; step += 1) {
      const owner = owners[Math.floor(rng() * owners.length)];
      const action = rng();
      if (action < 0.4 || current === null) {
        current = book.claimTask('task-sb4', owner);
        if (expected?.sessionId === null) expected = null; // a claim never changes the session fields
      } else if (action < 0.75) {
        const sessionId = `session-${owner}-${step}`;
        const applied = book.publishTask(current, { sessionId });
        assert.equal(applied, current.owner === store.getScopedSession('task:task-sb4').owner);
        if (applied) expected = { sessionId };
      } else {
        const applied = book.clearTask(current);
        assert.equal(applied, current.owner === store.getScopedSession('task:task-sb4').owner);
        if (applied) expected = { sessionId: null };
      }
      const row = store.getScopedSession('task:task-sb4');
      assert.equal(row.owner, current.owner, 'the current claim owns the row');
      if (expected) assert.equal(row.sessionId, expected.sessionId, 'only the owner’s write is visible');
    }
  });

  it('BOUNDARY SB5: the owner fence is per lease attempt, so two turns on one lease share it', (t) => {
    const store = ledgerStore(t);
    const book = new DshSessionBook({ client: { lease: () => ({}) }, store, logger: quietLogger });
    const turnOne = book.claimTask('task-sb5', 'same-attempt');
    book.publishTask(turnOne, { sessionId: 'session-1' });
    const turnTwo = book.claimTask('task-sb5', 'same-attempt');
    assert.equal(book.publishTask(turnOne, { sessionId: 'session-late' }), true,
      'a reused-lease turn’s late write passes the fence');
    assert.equal(book.publishTask(turnTwo, { sessionId: 'session-2' }), true);
    assert.equal(store.getScopedSession('task:task-sb5').sessionId, 'session-2');
    // The assumption that makes this safe: the scheduler runs one turn per task.
    const routerBook = book;
    assert.equal(routerBook.entriesOf(taskScope('task-sb5')).length, 0, 'the registry is process-only');
    assert.deepEqual(routerScope(), { kind: 'router', taskId: null, key: 'router' });
  });
});

// ---------------------------------------------------------------------------
// Worker session reuse across turns and a stop: the ledger row is the resume
// target, and a stop is supposed to keep it.
// ---------------------------------------------------------------------------
describe('worker session reuse and stop (SR)', () => {
  it('SR1: a successful turn publishes its session; the next turn resumes it on one lease', async (t) => {
    const store = ledgerStore(t);
    const client = workerClient();
    const { start } = workerPool(t, { client, store });
    const first = await start({}, { authority: 'token-1' });
    assert.equal(first.error, null);
    assert.equal(store.getScopedSession('task:task-1').sessionId, first.nativeSession);
    const second = await start({ native_session: first.nativeSession }, { authority: 'token-2' });
    assert.equal(second.error, null);
    assert.equal(client.leases.length, 1, 'the turn reused the task’s lease');
    assert.equal(client.leases[0].sessionId, first.nativeSession);
    assert.deepEqual(client.leases[0].calls.filter((call) => ['open', 'resume'].includes(call)),
      ['open'], 'the open lease was never reopened or resumed');
  });

  it('SR2: a connection lost mid-turn keeps the recorded session, and the retry resumes it', async (t) => {
    const store = ledgerStore(t);
    const client = workerClient();
    const { start } = workerPool(t, { client, store });
    const first = await start({}, { authority: 'token-1' });
    assert.equal(first.error, null);
    const session = first.nativeSession;
    // Turn two reuses the lease; the process dies after the prompt was accepted.
    client.leases[0].failPrompt = client.lostError();
    const lost = await start({ native_session: session }, { authority: 'token-2' });
    assert.equal(lost.connectionLost, true, 'a lost connection is classified transient');
    assert.equal(lost.nativeSession, session, 'the result still names the session it was in');
    const row = store.getScopedSession('task:task-1');
    assert.equal(row.sessionId, session,
      'the lost turn keeps the checkpoint so the retry can resume it');
    // The daemon restarts the client and the scheduler retries the turn: the
    // ledger still records the session, so the retry restores it on the new
    // process instead of starting a new session.
    client.running = true;
    client.stateName = 'running';
    const retry = await start({ native_session: session }, { authority: 'token-3' });
    assert.equal(retry.error, null);
    assert.equal(retry.nativeSession, session, 'the retry restored the recorded session');
    assert.equal(client.leases.length, 2, 'the dead lease was replaced');
    assert.equal(client.leases.at(-1).calls.includes('resume'), true,
      'it resumed the recorded session');
    assert.equal(client.leases.at(-1).calls.includes('open'), false);
    assert.equal(store.getScopedSession('task:task-1').sessionId, session);
  });

  it('SR3: a stop while the lease is opening leaves no claim row to shadow a pre-ledger projection', async (t) => {
    const store = ledgerStore(t);
    const client = workerClient({ holdOpen: true });
    const { start, startHandle } = workerPool(t, { client, store });
    // A task from before the ledger: its resume target is the task row, and the
    // first claim creates the (empty) ledger row for it.
    const handle = startHandle({ native_session: 'pre-ledger-session' }, { authority: 'token-1' });
    await tick();
    assert.ok(store.getScopedSession('task:task-1'), 'the claim created the ledger row');
    assert.equal(store.getScopedSession('task:task-1').sessionId, null);
    // A daemon shutdown arrives between the lease opening and its first input.
    handle.stop();
    client.leases[0].resolveOpen();
    const stopped = await handle.done;
    assert.equal(stopped.error, 'stopped', 'the turn reports a stop, not a failure');
    assert.equal(store.getScopedSession('task:task-1'), null,
      'the empty claim row is released so it cannot shadow the projection');
    // The lease that restored the projection is not sealed by the stop; the
    // next turn reuses it and the projection stays the resume target.
    assert.equal(client.leases[0].calls.includes('release'), false, 'the restored session was not sealed');
    client.blockOpen = false;
    const next = await start({ native_session: 'pre-ledger-session' }, { authority: 'token-2' });
    assert.equal(next.error, null);
    assert.equal(next.nativeSession, 'pre-ledger-session', 'the projection was resumed');
    assert.equal(client.leases.length, 1, 'the restored lease was kept for the next turn');
    assert.equal(client.leases[0].sessionId, 'pre-ledger-session');
    assert.equal(client.leases[0].calls.includes('resume'), true);
    assert.equal(client.leases[0].calls.includes('open'), false);
    assert.equal(store.getScopedSession('task:task-1').sessionId, 'pre-ledger-session');
  });
});

// ---------------------------------------------------------------------------
// The worker pool: lease reuse, per-turn authority, admission.
// ---------------------------------------------------------------------------
function workerClient({ holdPrompt = false, sealOnRelease = false, holdOpen = false } = {}) {
  const lostHandlers = new Set();
  const sealedSessions = new Set();
  let leaseCount = 0;
  let openGate = null;
  const client = {
    running: true,
    stateName: 'running',
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    leases: [],
    sealedSessions,
    blockOpen: holdOpen,
    lease(spec) {
      leaseCount += 1;
      const lease = {
        index: leaseCount,
        spec,
        sessionId: `session-${randomUUID()}`,
        attempt: `attempt-${randomUUID()}`,
        state: 'new',
        authority: spec.authority,
        notifications: new Set(),
        calls: [],
        failAuthority: null,
        failPrompt: null,
        promptStarted: false,
        resolveOpen: () => { openGate?.(); openGate = null; },
        async open() {
          if (client.blockOpen) await new Promise((resolve) => { openGate = resolve; });
          this.state = 'open';
          this.calls.push('open');
          return { sessionId: this.sessionId, cwd: spec.cwd };
        },
        async resume(sessionId) {
          if (client.blockOpen) await new Promise((resolve) => { openGate = resolve; });
          if (sealedSessions.has(sessionId)) throw new Error(`OVSA session ${sessionId} is already bound`);
          this.state = 'open';
          this.sessionId = sessionId;
          if (this.eventStream) this.eventStream.sessionId = sessionId;
          this.calls.push('resume');
          return { sessionId };
        },
        async release() {
          this.state = 'sealed';
          this.calls.push('release');
          if (sealOnRelease) sealedSessions.add(this.sessionId);
        },
        async setAuthority(authority) {
          if (this.failAuthority) {
            this.calls.push('authority:failed');
            throw this.failAuthority;
          }
          if (this.authority === authority) return { authority };
          this.calls.push(`authority:${authority}`);
          this.authority = authority;
          return { authority };
        },
        request(method, params) {
          this.calls.push(method);
          if (method === DSH_METHODS.prompt) {
            if (this.failPrompt) {
              const failure = this.failPrompt;
              this.failPrompt = null;
              this.calls.push('prompt:failed');
              return Promise.reject(failure);
            }
            const messageId = `message-${randomUUID()}`;
            this.promptId = messageId;
            this.promptStarted = true;
            const finish = () => {
              this.emit({ type: 'user/message', data: { id: messageId } });
              this.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
              return { messageId };
            };
          if (holdPrompt) return new Promise((resolve, reject) => {
            this.resolvePrompt = () => { this.promptDone = true; resolve(finish()); };
            this.rejectPrompt = (error) => { this.promptDone = true; reject(error); };
          });
            return Promise.resolve().then(finish);
          }
          if (method === DSH_METHODS.wait) return Promise.resolve({});
          return Promise.resolve({});
        },
        onNotification(fn) {
          this.notifications.add(fn);
          return () => this.notifications.delete(fn);
        },
        eventStream: new DshEventStream(),
        emit(event) {
          // The wire layer allocates the OVSA seq before mapping; the fake does
          // the same so continuity sees the dense 1,2,3… stream.
          const type = event.type;
          const seq = (this.ovsaSeq = (this.ovsaSeq ?? 0) + 1);
          const params = {
            sessionId: this.sessionId, seq, sourceSeq: seq,
            turnId: type === 'user/message' ? null : 1,
            type, payload: ovsaPayload(type, event.data ?? event.payload ?? {}),
          };
          if (!this.eventStream.observeEvent(params)) return;
          for (const fn of this.notifications) {
            fn({ method: DSH_OVSA_NOTIFICATIONS.event, params });
          }
        },
      };
      lease.eventStream.sessionId = lease.sessionId;
      client.leases.push(lease);
      return lease;
    },
    onConnectionLost(fn) { lostHandlers.add(fn); return () => lostHandlers.delete(fn); },
    lose(message = 'dsh exited (code 1, signal null)') {
      const error = Object.assign(new Error(message), {
        code: DSH_ERROR_CODES.connectionLost, name: 'DshConnectionLostError',
      });
      client.running = false;
      client.stateName = 'stopped';
      // The real client closes its peer: requests still waiting fail with the
      // lost connection, and the leases are gone with the process.
      for (const lease of client.leases) {
        lease.state = 'lost';
        lease.rejectPrompt?.(error);
        lease.rejectPrompt = null;
      }
      for (const fn of lostHandlers) fn(error);
      return error;
    },
    lostError(message = 'dsh exited (code 1, signal null)') {
      return Object.assign(new Error(message), {
        code: DSH_ERROR_CODES.connectionLost, name: 'DshConnectionLostError',
      });
    },
  };
  return client;
}

function workerPool(t, { client, limit, store = null }) {
  const dir = tempDir(t, 'ovsa-invariants-worker-');
  const config = {
    dataDir: path.join(dir, 'data'),
    workspace: path.join(dir, 'workspace'),
    actionSocketPath: path.join(dir, 'data', 'actions.sock'),
    sendTimeoutMs: 5_000,
  };
  fs.mkdirSync(config.workspace, { recursive: true });
  const book = new DshSessionBook({ client, store, logger: quietLogger });
  const pool = new DshWorkerPool({ client, config, ...(limit === undefined ? {} : { limit }), book });
  t.after(async () => { await pool.close(); });
  const task = (over = {}) => ({ id: 'task-1', workdir: config.workspace, native_session: null, turns: 1, ...over });
  const startHandle = (taskFields, { prompt = 'p', authority = 'token-1', policy = 'policy' } = {}) =>
    pool.start({ task: task(taskFields), prompt, authority, policy, model: null, effort: null });
  const start = (taskFields, options = {}) => startHandle(taskFields, options).done;
  return { pool, dir, config, task, start, startHandle };
}

describe('authority refresh per turn (AU)', () => {
  it('AU1: a reused lease takes the turn’s authority before its first input; a new lease binds it', async (t) => {
    const client = workerClient();
    const { start } = workerPool(t, { client });
    const first = await start({}, { authority: 'token-1' });
    assert.equal(first.error, null);
    const second = await start({ native_session: first.nativeSession }, { authority: 'token-2' });
    assert.equal(second.error, null);
    const lease = client.leases[0];
    assert.equal(client.leases.length, 1, 'the turn reused the task’s lease');
    assert.deepEqual(lease.calls.filter((call) => call === DSH_METHODS.prompt).length, 2);
    assert.ok(lease.calls.includes('authority:token-2'), 'the second turn refreshed the token');
    const authorityAt = lease.calls.indexOf('authority:token-2');
    const prompts = lease.calls.flatMap((call, index) => (call === DSH_METHODS.prompt ? [index] : []));
    assert.ok(authorityAt >= 0 && authorityAt < prompts[1], 'the refresh precedes the second prompt');
    assert.equal(lease.authority, 'token-2');
  });

  it('AU2: the same token sends no authority request', async (t) => {
    const client = workerClient();
    const { start } = workerPool(t, { client });
    const first = await start({}, { authority: 'token-1' });
    const second = await start({ native_session: first.nativeSession }, { authority: 'token-1' });
    assert.equal(second.error, null);
    assert.equal(client.leases[0].calls.filter((call) => call.startsWith('authority:')).length, 0,
      'an unchanged token is a no-op');
  });

  it('AU3: a failed authority refresh keeps the resumable session and the next turn retries it', async (t) => {
    const store = ledgerStore(t);
    const client = workerClient({ sealOnRelease: true });
    const { start } = workerPool(t, { client, store });
    const first = await start({}, { authority: 'token-1' });
    assert.equal(first.error, null);
    const session = first.nativeSession;
    // Turn two: the lease is reused, so the plugin closure must take the new
    // token; the bridge call times out (or is refused) and the turn fails.
    client.leases[0].failAuthority = Object.assign(new Error('dsh rpc timed out: ovsa/session/authority'), { rpcTimeout: true });
    const second = await start({ native_session: session }, { authority: 'token-2' });
    assert.match(second.error, /timed out/);
    assert.equal(second.connectionLost, false);
    const row = store.getScopedSession('task:task-1');
    assert.equal(row.sessionId, session, 'the ledger still records the session it can resume');
    // A failed refresh is passing, not the session's verdict: the reused lease
    // stays open, no release seals it, and the next turn retries the refresh.
    assert.equal(client.leases.length, 1, 'the reused lease was not replaced');
    assert.equal(client.leases[0].state, 'open', 'the session stays open');
    assert.equal(client.leases[0].calls.includes('release'), false, 'no release was sent');
    assert.equal(client.sealedSessions.size, 0, 'the session was not sealed');
    client.leases[0].failAuthority = null;
    const third = await start({ native_session: session }, { authority: 'token-3' });
    assert.equal(third.error, null, 'the next turn retried the refresh and ran');
    assert.equal(third.nativeSession, session);
    assert.equal(client.leases.length, 1, 'it reused the same lease');
    assert.equal(client.leases[0].calls.includes('authority:token-3'), true);
    assert.equal(store.getScopedSession('task:task-1').sessionId, session);
    const fourth = await start({ native_session: session }, { authority: 'token-4' });
    assert.equal(fourth.error, null);
    assert.equal(client.leases.length, 1);
  });

  it('AU4: a worker turn never sends a prompt on an unrefreshed lease', async (t) => {
    const client = workerClient();
    const { start } = workerPool(t, { client });
    const first = await start({}, { authority: 'token-1' });
    await start({ native_session: first.nativeSession }, { authority: 'token-2' });
    assert.equal(client.leases.length, 1, 'the second turn reused the lease');
    const lease = client.leases[0];
    const prompts = lease.calls.flatMap((call, index) => (call === DSH_METHODS.prompt ? [index] : []));
    assert.equal(prompts.length, 2);
    assert.equal(lease.calls.slice(0, prompts[0]).filter((call) => call.startsWith('authority:')).length, 0,
      'the first turn’s token is already in the bind spec');
    assert.deepEqual(lease.calls.slice(prompts[0] + 1, prompts[1]).filter((call) => call.startsWith('authority:')),
      ['authority:token-2'], 'the reused lease refreshed exactly once before the second prompt');
  });
});

// ---------------------------------------------------------------------------
// Turn reducer: one terminal verdict, usage quality, the bounded wait loop.
// ---------------------------------------------------------------------------
const event = (type, payload = {}) => ({ type, payload });
const assistant = (content, usage = null) => event('assistant/message', {
  text: content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
  reasoning: content.filter(block => block.type === 'reasoning').map(block => block.text).join('\n'),
  ...(usage ? { usage } : {}),
});
const turnEnd = (kind) => event('turn/end', { reason: { kind } });
const usageStep = (usage) => event('assistant/message', { text: 'x', usage });

describe('turn reducer (TR)', () => {
  it('TR1: the terminal verdict is one value from a closed vocabulary; a fork is not a verdict', () => {
    for (const kind of ['completed', 'max-tokens', 'aborted', 'error', 'budget-exceeded']) {
      const turn = dshTurnState();
      applyDshTurnEvent(turn, turnEnd(kind));
      const { terminal } = dshTurnOutcome(turn);
      assert.ok(DSH_TERMINAL_KINDS.includes(terminal.kind), `${kind} maps to a terminal kind`);
    }
    const forked = dshTurnState();
    applyDshTurnEvent(forked, turnEnd('forked'));
    applyDshTurnEvent(forked, turnEnd('forked'));
    assert.equal(forked.reason, null, 'a forked turn/end is not a terminal reason');
    assert.equal(forked.forked, 2);
    assert.equal(dshTurnTerminal(forked).kind, 'error', 'without a verdict the outcome is an error, never a success');
  });

  it('TR2: text is the last non-empty assistant text; reasoning accumulates', () => {
    const turn = dshTurnState();
    applyDshTurnEvent(turn, assistant([{ type: 'text', text: 'first' }, { type: 'reasoning', text: 'r1' }]));
    applyDshTurnEvent(turn, assistant([{ type: 'tool_use', id: 'c1', name: 'mcp__core__x', input: '{}' }]));
    applyDshTurnEvent(turn, assistant([{ type: 'text', text: '' }, { type: 'reasoning', text: 'r2' }]));
    applyDshTurnEvent(turn, assistant([{ type: 'text', text: 'last' }]));
    assert.equal(turn.text, 'last');
    assert.equal(turn.reasoning, 'r1\nr2');
  });

  it('TR3: usage is monotone; a missing cache reading voids the cache subset for the whole turn', () => {
    const turn = dshTurnState();
    applyDshTurnEvent(turn, usageStep({ inputTokens: 10, cacheReadTokens: 4, outputTokens: 2, reasoningTokens: 1 }));
    applyDshTurnEvent(turn, usageStep({ inputTokens: 5, cacheReadTokens: 2, outputTokens: 1 }));
    assert.deepEqual(turn.usage, { inputTokens: 21, cachedInputTokens: 6, outputTokens: 3, reasoningTokens: 1 });
    applyDshTurnEvent(turn, usageStep({ inputTokens: 7, outputTokens: 1 }));
    assert.equal(turn.usage.cachedInputTokens, undefined, 'the unknown subset is removed, not zeroed');
    assert.equal(turn.usage.inputTokens, 28);
    applyDshTurnEvent(turn, usageStep({ inputTokens: 3, cacheReadTokens: 3, outputTokens: 1 }));
    assert.equal(turn.usage.cachedInputTokens, undefined, 'a later reading cannot restore what was voided');
    assert.equal(turn.usage.inputTokens, 34);
    assert.ok(turn.usage.outputTokens >= 4);
  });

  it('TR4: an error event never overrides a turn/end; it only speaks when no verdict arrived', () => {
    const withVerdict = dshTurnState();
    applyDshTurnEvent(withVerdict, event('error', { message: 'stream exploded' }));
    applyDshTurnEvent(withVerdict, turnEnd('completed'));
    assert.equal(dshTurnTerminal(withVerdict).kind, 'completed');
    assert.equal(dshTurnTerminal(withVerdict).error, null);

    const noVerdict = dshTurnState();
    applyDshTurnEvent(noVerdict, event('error', { message: 'stream exploded' }));
    const terminal = dshTurnTerminal(noVerdict);
    assert.equal(terminal.kind, 'error');
    assert.match(terminal.error.message, /stream exploded/);
  });

  it('TR5: only a reported user message consumes an accepted input', () => {
    const turn = dshTurnState();
    const entry = { id: 'message-1', observed: false };
    assert.equal(markDshEntryObserved(turn, entry), false);
    applyDshTurnEvent(turn, event('user/message', { id: 'message-other' }));
    assert.equal(markDshEntryObserved(turn, entry), false, 'another message is not this input’s proof');
    applyDshTurnEvent(turn, event('user/message', { id: 'message-1' }));
    assert.equal(markDshEntryObserved(turn, entry), true);
    assert.equal(markDshEntryObserved(turn, entry), true, 'observing is idempotent');
  });

  it('TR6: the wait loop is bounded by maxUnconfirmed and maxForked', async () => {
    const unconfirmed = dshTurnState();
    let waits = 0;
    const result = await waitForDshTurn({
      request: async () => { waits += 1; },
      sessionId: 'session-1',
      turn: unconfirmed,
      entries: [{ id: 'message-1', observed: false, sent: Promise.resolve() }],
    });
    assert.deepEqual([result.status, waits], ['unconfirmed', 3], 'three waits then an explicit unconfirmed verdict');

    const forked = dshTurnState();
    forked.forked = 1;
    let forkedWaits = 0;
    const forkedResult = await waitForDshTurn({
      request: async () => { forkedWaits += 1; },
      sessionId: 'session-1',
      turn: forked,
      entries: [],
    });
    assert.deepEqual([forkedResult.status, forkedWaits], ['idle', 3], 'three waits then an idle without a verdict');
    assert.equal(dshTurnTerminal(forked).kind, 'error', 'the caller still gets an error, not a success');
  });

  it('TR7: a steer accepted while waiting restarts the wait without consuming its budget', async () => {
    const turn = dshTurnState();
    const entries = [{ id: 'message-1', observed: false, sent: Promise.resolve(null) }];
    let waits = 0;
    const result = await waitForDshTurn({
      request: async () => {
        waits += 1;
        if (waits === 1) entries.push({ id: 'message-2', observed: false, sent: Promise.resolve(null) });
        if (waits === 2) turn.seen.add('message-1');
        if (waits === 3) turn.seen.add('message-2');
      },
      sessionId: 'session-1',
      turn,
      entries,
    });
    assert.equal(result.status, 'idle');
    assert.equal(waits, 3, 'the first wait is repeated for the steer, then both inputs are confirmed');
  });
});

// ---------------------------------------------------------------------------
// Event routing on a real client: the sessionId filter and order.
// ---------------------------------------------------------------------------
describe('event routing (EV)', () => {
  it('EV1: a lease receives only OVSA events for its own session', async (t) => {
    const { client, spawned } = clientHarness(t);
    await client.start();
    const lease = client.lease(bindSpec());
    const seen = [];
    lease.onNotification(({ method, params }) => seen.push([method, params.type ?? params.status ?? null]));
    const push = (frames) => spawned[0].stdout.emit('data', frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
    const sessionEvent = (sessionId, seq, type) => ({
      jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.event,
      params: { sessionId, seq, sourceSeq: seq, turnId: 1, type, payload: { id: `m-${type}` } },
    });
    push([sessionEvent(lease.sessionId, 1, 'user/message')]);
    push([sessionEvent('another-session', 1, 'assistant/message')]);
    // Native notifications are S1-ignored: no lease may reduce them.
    push([{
      jsonrpc: '2.0', method: DSH_NOTIFICATIONS.subagentStarted,
      params: { parentSessionId: lease.sessionId, childSessionId: 'child-1' },
    }]);
    push([{ jsonrpc: '2.0', method: DSH_NOTIFICATIONS.sessionStatus,
      params: { sessionId: lease.sessionId, status: 'running' } }]);
    push([sessionEvent(lease.sessionId, 2, 'turn/end')]);
    await tick();
    assert.deepEqual(seen, [
      [DSH_OVSA_NOTIFICATIONS.event, 'user/message'],
      [DSH_OVSA_NOTIFICATIONS.event, 'turn/end'],
    ], 'foreign sessions and native notifications are dropped; order is the read order');
  });

  it('EV2: a sealed session’s frames are dropped, and one throwing handler does not stop the rest', async (t) => {
    const { client, spawned } = clientHarness(t);
    await client.start();
    const lease = client.lease(bindSpec());
    const received = [];
    lease.onNotification(() => { throw new Error('handler failed'); });
    lease.onNotification(({ params }) => received.push(params.type));
    const frame = (sessionId, seq, type) => JSON.stringify({
      jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.event,
      params: { sessionId, seq, sourceSeq: seq, turnId: 1, type, payload: {} },
    });
    spawned[0].stdout.emit('data', `${frame(lease.sessionId, 1, 'event-1')}\n`);
    await tick();
    assert.deepEqual(received, ['event-1'], 'the second handler still saw the event');
    await lease.release();
    spawned[0].stdout.emit('data', `${frame(lease.sessionId, 2, 'after-release')}\n`);
    await tick();
    assert.deepEqual(received, ['event-1'], 'a released session’s frames are not delivered');
  });

  it('EV3: a stale child’s stdout never reaches the replacement peer', async (t) => {
    const { client, spawned } = clientHarness(t, {
      recycleSealedSessions: 0,
      behaviors: [{}, { onFrame: (frame, respond) => {
        // The new process never answers the catalogue call, so the request stays
        // pending and its id can be spoofed by the dead process.
        if (frame.method === DSH_METHODS.models) return true;
        return false;
      } }],
    });
    await client.start();
    const seed = client.lease(bindSpec());
    await seed.release();
    await delay(120);
    assert.equal(client.running, true);
    assert.equal(spawned.length, 2);
    const pending = client.request(DSH_METHODS.models, {});
    const ids = [...client.peer.pending.keys()];
    assert.equal(ids.length, 1);
    // The first child was killed by _close but its pipe can still deliver a
    // frame after the replacement peer was installed. The frame belongs to the
    // dead process and must be dropped, not settle the live peer's request.
    spawned[0].writeFrame({ jsonrpc: '2.0', id: ids[0], result: { stale: true } });
    await tick();
    assert.equal(client.peer.pending.has(ids[0]), true,
      'the stale frame did not settle the live request');
    // The live process’s own answer still settles it.
    spawned[1].writeFrame({ jsonrpc: '2.0', id: ids[0], result: { fresh: true } });
    assert.deepEqual(await pending, { fresh: true }, 'the replacement peer answers its own request');
  });
});

// ---------------------------------------------------------------------------
// Worker pool admission.
// ---------------------------------------------------------------------------
describe('worker pool admission (WP)', () => {
  it('WP1: no cap by default; a configured cap is clamped to 16', () => {
    assert.equal(dshWorkerConcurrency({}), Number.POSITIVE_INFINITY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 0 }), Number.POSITIVE_INFINITY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: -3 }), Number.POSITIVE_INFINITY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 2.5 }), Number.POSITIVE_INFINITY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 6 }), 6);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 40 }), DSH_WORKER_MAX_CONCURRENCY);
  });

  it('WP2: the default pool admits every turn; the scheduler’s slots are the gate', async (t) => {
    const client = workerClient({ holdPrompt: true });
    const { pool, start } = workerPool(t, { client });
    assert.equal(pool.limit, Number.POSITIVE_INFINITY);
    for (let index = 0; index < 6; index += 1) void start({ id: `task-${index}` });
    await tick();
    assert.equal(pool.running, 6, 'the pool itself queues nothing');
    assert.equal(pool.queued, 0);
  });

  it('WP3: with a configured cap the pool hands a place on in FIFO order and never exceeds it', async (t) => {
    const client = workerClient({ holdPrompt: true });
    const { pool, start } = workerPool(t, { client, limit: 2 });
    const done = [];
    for (let index = 0; index < 5; index += 1) done.push(start({ id: `task-${index}` }));
    await tick();
    assert.deepEqual([pool.running, pool.queued], [2, 3]);
    assert.equal(client.leases.length, 2, 'only admitted turns own a lease');
    client.leases[0].resolvePrompt();
    await tick();
    assert.deepEqual([pool.running, pool.queued], [2, 2], 'a finished turn hands its place to the first waiter');
    assert.equal(client.leases.length, 3);
    for (const lease of [...client.leases]) lease.resolvePrompt?.();
    await tick();
    await tick();
    assert.equal(pool.queued <= 2, true);
  });

  it('WP4: a connection loss wakes queued turns without underflowing the slot counter', async (t) => {
    const client = workerClient({ holdPrompt: true });
    const { pool, start } = workerPool(t, { client, limit: 1 });
    void start({ id: 'task-0' });
    for (let index = 1; index < 4; index += 1) void start({ id: `task-${index}` });
    await tick();
    assert.deepEqual([pool.running, pool.queued], [1, 3]);
    client.lose();
    await delay(20);
    assert.equal(pool.running, 0, 'the admitted turn released its place; the woken turns held none');
    assert.equal(pool.queued, 0, 'the queue is drained by the loss');
    // The shared client is restarted by the daemon on demand; the counter that
    // caps the pool is exact again, so the cap still holds.
    client.running = true;
    client.stateName = 'running';
    const live = () => client.leases.filter((lease) => lease.promptStarted && !lease.promptDone).length;
    const before = client.leases.length;
    for (let index = 10; index < 14; index += 1) {
      void start({ id: `task-${index}` });
    }
    await tick();
    assert.equal(client.leases.length - before, 1, 'the cap of 1 admitted one turn');
    assert.equal(live(), 1, 'exactly one prompt is in flight');
    assert.equal(pool.running, 1, 'the counter agrees with the live turns');
    assert.equal(pool.queued, 3, 'the remaining turns wait for a place');
  });
});

// ---------------------------------------------------------------------------
// Settings endpoint lifecycle.
// ---------------------------------------------------------------------------
describe('settings endpoint lifecycle (SE)', () => {
  it('SE1: concurrent ensures for one data directory start one endpoint', async () => {
    const dataDir = path.join(os.tmpdir(), `ovsa-invariants-endpoint-${randomUUID()}`);
    let starts = 0;
    const client = { request: async () => ({}) };
    const start = async ({ client: bound }) => {
      starts += 1;
      await delay(5);
      return { client: bound, closed: false, close: async () => {} };
    };
    const [first, second] = await Promise.all([
      ensureDshSettingsApi({ current: null, client, config: { dataDir }, start }),
      ensureDshSettingsApi({ current: null, client, config: { dataDir }, start }),
    ]);
    assert.equal(starts, 1);
    assert.equal(first, second);
  });

  it('BOUNDARY SE2: an in-flight ensure hands a second client the first client’s endpoint', async () => {
    const dataDir = path.join(os.tmpdir(), `ovsa-invariants-endpoint-${randomUUID()}`);
    const clientA = { request: async () => ({ a: true }) };
    const clientB = { request: async () => ({ b: true }) };
    const start = async ({ client: bound }) => {
      await delay(5);
      return { client: bound, closed: false, close: async () => {} };
    };
    const [first, second] = await Promise.all([
      ensureDshSettingsApi({ current: null, client: clientA, config: { dataDir }, start }),
      ensureDshSettingsApi({ current: null, client: clientB, config: { dataDir }, start }),
    ]);
    assert.equal(second, first, 'the second caller joined the in-flight start');
    assert.equal(second.client, clientA, 'so its endpoint speaks through the first client, not its own');
  });

  it('SE3: a replaced client gets a fresh endpoint; a closed one is rebuilt', async (t) => {
    const dataDir = tempDir(t, 'ovsa-invariants-endpoint-');
    const started = [];
    const start = async ({ client: bound }) => {
      const handle = { client: bound, closed: false, close: async () => { handle.closed = true; } };
      started.push(handle);
      return handle;
    };
    const clientA = { request: async () => ({}) };
    const clientB = { request: async () => ({}) };
    const first = await ensureDshSettingsApi({ current: null, client: clientA, config: { dataDir }, start });
    const again = await ensureDshSettingsApi({ current: first, client: clientA, config: { dataDir }, start });
    assert.equal(again, first, 'the same live client keeps its endpoint');
    const replaced = await ensureDshSettingsApi({ current: first, client: clientB, config: { dataDir }, start });
    assert.notEqual(replaced, first);
    assert.equal(first.closed, true, 'the previous endpoint was closed first');
    assert.equal(replaced.client, clientB);
  });

  it('SE4: closing an endpoint removes only its own discovery document', async (t) => {
    const dataDir = tempDir(t, 'ovsa-invariants-endpoint-');
    const endpoint = await startDshSettingsApi({
      client: { request: async () => ({}) },
      config: { dataDir },
    });
    t.after(async () => { await endpoint.close(); });
    const file = dshSettingsEndpointPath(dataDir);
    assert.equal(readDshSettingsEndpoint({ dataDir }).port, endpoint.port);
    // A newer daemon on the same data directory published its own document.
    fs.writeFileSync(file, JSON.stringify({
      version: 1, pid: process.pid, port: 9, token: 'f'.repeat(64), startedAt: Date.now(),
    }));
    await endpoint.close();
    assert.ok(fs.existsSync(file), 'the newer daemon’s document survives');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'f'.repeat(64));
  });
});

// ---------------------------------------------------------------------------
// Connection loss and the restart budget.
// ---------------------------------------------------------------------------
describe('connection loss and the restart budget (RS)', () => {
  it('RS1: the client restarts on demand without a budget; the once-only rule is the daemon’s policy', async (t) => {
    const { client, spawned, losses } = clientHarness(t, { behaviors: [{}, {}, {}, {}] });
    await client.start();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      spawned.at(-1).exit(1, null);
      await tick();
      assert.equal(client.stateName, 'stopped');
      await client.start(); // what `dshClientReady` does on the next lease
      assert.equal(client.stateName, 'running');
    }
    assert.equal(losses.length, 3, 'every loss is reported');
    assert.equal(spawned.length, 4, 'and nothing in the client bounds the restarts');
    // The single-restart rule lives in daemon.mjs's onConnectionLost handler
    // (`dshRestarts >= 1`); it is not an invariant of the client.
  });
});
