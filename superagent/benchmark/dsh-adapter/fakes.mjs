// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// In-memory stand-ins for the three things the DSH adapter talks to in
// production: a `dsh` child on a pipe, a `DshSessionClient` (as seen by the
// lease transport and the worker pool), and the daemon store (as seen by the
// session book). None of them runs a model, a tool or a real process: they
// answer protocol frames and record what the adapter sent, so a benchmark
// number is our code's CPU and nothing else.

import { EventEmitter } from 'node:events';
import { DSH_BRIDGE_DAEMON_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_VERSION } from '../../packages/daemon/src/dsh-contract.mjs';

export const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** The `superagent/hello` reply a compatible bridge gives. */
export function helloReply() {
  return {
    bridge: DSH_BRIDGE_ID,
    version: DSH_BRIDGE_VERSION,
    methods: [...DSH_BRIDGE_DAEMON_METHODS],
    provider: 'bench',
    model: 'model',
  };
}

/**
 * The answers a benchmark child gives. Every entry is `(frame) => reply`; the
 * reply is `{ result }` (undefined = do not answer, the caller holds it).
 * A scenario overrides one entry to hold a request open or inject an error.
 */
export function defaultDshAnswers() {
  return {
    'superagent/hello': () => ({ result: helloReply() }),
    initialize: () => ({ result: {} }),
    'ovsa/session/bind': () => ({ result: { sealed: false } }),
    'ovsa/session/abandon': () => ({ result: { sealed: false } }),
    'ovsa/session/authority': () => ({ result: { authority: 'bench' } }),
    'ovsa/session/release': () => ({ result: { sealed: true } }),
    'session/resume': () => ({ result: {} }),
    'session/working-directory/get': () => ({ result: { cwd: '/bench/workspace' } }),
    'session/steer': () => ({ result: { messageId: 'm-bench' } }),
    'session/prompt': () => ({ result: { messageId: 'm-bench' } }),
    'session/cancel': () => ({ result: {} }),
    'session/wait': () => ({ result: {} }),
    'superagent/session/model/select': (frame) => ({ result: { provider: 'bench', model: 'model' } }),
    'superagent/llm/models': () => ({
      result: { providers: [{ provider: 'bench', models: [{ id: 'model', name: 'Bench Model' }] }] },
    }),
    'superagent/llm/model/info': () => ({ result: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } }),
    'superagent/settings/describe': () => ({ result: {} }),
    'superagent/settings/mutate': () => ({ result: {} }),
    shutdown: () => ({ result: {} }),
  };
}

/**
 * One fake `dsh` child: the three streams the client attaches to, a `pid`, and
 * `exit()`. `stdin.write` parses the NDJSON frame(s) the client wrote and emits
 * the answer on stdout synchronously, which is how a local pipe behaves when
 * the child is already waiting on the frame.
 *
 * An `answer` that returns `undefined` means the scenario owns that request: it
 * can answer later with `child.send({jsonrpc:'2.0', id, result})`, which is how
 * a held-open `session/wait` or a late notification is modelled.
 */
export function createScriptedChild({ answer = {}, log = null } = {}) {
  const child = new EventEmitter();
  child.pid = 424_242;
  child.exitCode = null;
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  stdout.setEncoding = () => {};
  stderr.setEncoding = () => {};
  Object.assign(child, { stdin, stdout, stderr });
  let closed = false;
  const requests = [];
  const frameWaiters = [];
  const notifyFrame = (frame) => {
    for (const waiter of frameWaiters.splice(0)) {
      if (waiter.method === frame.method) waiter.resolve(frame);
      else frameWaiters.push(waiter);
    }
  };
  // Resolves with the next request frame of `method` the child receives.
  child.whenRequest = (method) => new Promise((resolve) => { frameWaiters.push({ method, resolve }); });

  child.send = (frame) => {
    if (closed) return;
    stdout.emit('data', `${JSON.stringify(frame)}\n`);
  };
  child.sendRaw = (text) => {
    if (closed) return;
    stdout.emit('data', text);
  };
  child.requests = requests;
  stdin.write = (text) => {
    for (const line of String(text).split('\n')) {
      if (!line) continue;
      const frame = JSON.parse(line);
      requests.push(frame);
      log?.push(frame);
      notifyFrame(frame);
      const handler = answer[frame.method] ?? defaultDshAnswers()[frame.method];
      const reply = handler?.(frame);
      if (reply && frame.id !== undefined) {
        child.send({
          jsonrpc: '2.0',
          id: frame.id,
          ...(reply.error ? { error: reply.error } : { result: reply.result ?? null }),
        });
      }
    }
    return true;
  };
  stdin.end = () => {};
  child.exit = (code = 0, signal = null) => {
    if (closed) return;
    closed = true;
    child.exitCode = code;
    child.emit('exit', code, signal);
  };
  return child;
}

/**
 * The `DshSessionClient` surface that `DshLeaseTransport`, `DshWorkerPool` and
 * the session book use, without a process behind it. `answer(method, params)`
 * may return `{ result }` / `{ error }` / `{ pending: true }` (the promise is
 * resolved by `settle()`), or nothing for the default.
 */
export function createFakeLeaseClient({ answer = null, logger = quietLogger } = {}) {
  const leases = [];
  const calls = [];
  const held = [];
  const lost = new Set();
  // A promise the scenario awaits instead of spinning: resolved as soon as a
  // request is held open (a `session/wait` a turn ends on).
  let heldWaiters = [];
  const notifyHeld = () => { for (const resolve of heldWaiters.splice(0)) resolve(); };
  const client = {
    logger,
    running: true,
    starting: false,
    stateName: 'running',
    handshake: { provider: 'bench', model: 'model' },
    timeouts: { startTimeoutMs: 10_000, controlTimeoutMs: 10_000, releaseTimeoutMs: 10_000, recycleGraceMs: 100 },
    onConnectionLost(fn) { lost.add(fn); return () => { lost.delete(fn); }; },
    lease(spec) {
      const lease = new FakeLease(client, spec, `lease-${leases.length + 1}`);
      leases.push(lease);
      return lease;
    },
    request(method, params = {}, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      const override = answer?.(method, params);
      if (override?.pending) {
        return new Promise((resolve, reject) => {
          held.push({ resolve, reject });
          notifyHeld();
        });
      }
      if (override?.error) return Promise.reject(override.error);
      if (override) return Promise.resolve(override.result ?? null);
      return Promise.resolve(defaultClientAnswer(method, params));
    },
    settle(index = 0, value = {}) {
      const pending = held.splice(index, 1)[0];
      pending?.resolve(value);
      return Boolean(pending);
    },
    /** Resolve once at least `count` requests are held open. */
    async whenHeld(count = 1) {
      while (held.length < count) await new Promise((resolve) => { heldWaiters.push(resolve); });
    },
    lose(error) {
      client.running = false;
      for (const lease of leases) lease._lost(error);
      for (const fn of lost) fn(error);
    },
  };
  return { client, leases, calls, held, lost };
}

function defaultClientAnswer(method, params) {
  switch (method) {
    case 'superagent/session/model/select': return { provider: 'bench', model: 'model' };
    case 'superagent/llm/models': return { providers: [{ provider: 'bench', models: [{ id: 'model', name: 'model' }] }] };
    case 'superagent/llm/model/info': return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
    case 'session/working-directory/get': return { cwd: '/bench/workspace' };
    case 'session/steer': return { messageId: 'm-bench' };
    case 'session/prompt': return { messageId: 'm-bench' };
    case 'ovsa/session/release': return { sealed: true };
    case 'ovsa/session/bind': return { sealed: false };
    default: return {};
  }
}

export class FakeLease {
  constructor(client, spec, sessionId) {
    this.client = client;
    this.spec = spec;
    this.sessionId = sessionId;
    this.attempt = `attempt-${sessionId}`;
    this.authority = spec?.authority ?? '';
    this.state = 'new';
    this.notifications = new Set();
  }

  async open() {
    this.state = 'opening';
    await this.client.request('ovsa/session/bind', { sessionId: this.sessionId, spec: this.spec });
    const result = await this.client.request('session/working-directory/get', { sessionId: this.sessionId });
    this.state = 'open';
    return { sessionId: this.sessionId, cwd: result?.cwd ?? this.spec?.cwd };
  }

  async resume(sessionId) {
    this.sessionId = sessionId;
    this.state = 'opening';
    await this.client.request('ovsa/session/bind', { sessionId, spec: this.spec });
    await this.client.request('session/resume', { sessionId });
    this.state = 'open';
    return { sessionId };
  }

  request(method, params = {}, timeoutMs = this.client.timeouts.controlTimeoutMs) {
    return this.client.request(method, params, timeoutMs);
  }

  async setAuthority(authority) {
    if (this.authority === authority) return { authority };
    await this.client.request('ovsa/session/authority', { sessionId: this.sessionId, authority });
    this.authority = authority;
    return { authority };
  }

  onNotification(fn) {
    this.notifications.add(fn);
    return () => { this.notifications.delete(fn); };
  }

  notify(frame) {
    for (const fn of this.notifications) fn(frame);
  }

  async release() {
    if (this.state === 'sealed' || this.state === 'lost') return;
    this.state = 'sealed';
    await this.client.request('ovsa/session/release', { sessionId: this.sessionId });
  }

  _lost(error) {
    this.state = 'lost';
    this.lastError = error;
  }
}

/**
 * The daemon store surface the session book uses, in memory. `claimScopedSession`
 * answers a claim whose `created` is true until the first publish; that is what
 * makes a first-turn row deletable and a published one authoritative.
 */
export function createFakeStore() {
  const rows = new Map();
  let claims = 0;
  return {
    rows,
    claimCount: () => claims,
    getScopedSession(scopeKey) { return rows.get(scopeKey) ?? null; },
    claimScopedSession({ scopeKey, owner }) {
      claims += 1;
      return { scopeKey, owner, created: !rows.has(scopeKey), epoch: 1 };
    },
    publishScopedSession(claim, { sessionId }) {
      if (!claim) return false;
      rows.set(claim.scopeKey, { sessionId, runtime: 'dsh', policyHash: null, epoch: 0 });
      return true;
    },
    clearScopedSession(claim) {
      if (!claim) return false;
      rows.set(claim.scopeKey, { sessionId: null });
      return true;
    },
    deleteOwnedScopedSession({ scopeKey }) {
      return rows.delete(scopeKey);
    },
    deleteScopedSession(scopeKey) {
      return rows.delete(scopeKey);
    },
  };
}
