// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's DSH connection: one `dsh --profile sdk-preset` process per data
// directory, many sessions on it. A sealed session stays resident, so the
// process is recycled at an idle boundary; a running turn is never interrupted.

import { randomUUID } from 'node:crypto';
import { dshInvocation } from '../../../managed-dsh.cjs';
import { spawn, spawnDetached, terminateProcessTree } from './platform/index.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';
import {
  DSH_BRIDGE_ROW_ID, DSH_ERROR_CODES, DSH_FRAME_LIMIT_BYTES, DSH_METHODS, DSH_NOTIFICATIONS,
  DSH_SESSIONS_ROW_ID, isDshConnectionLost,
} from './dsh-contract.mjs';
import {
  DSH_BRIDGE_DAEMON_METHODS, DSH_SESSION_ABANDON_METHOD, DSH_SESSION_AUTHORITY_METHOD,
  DSH_SESSION_RELEASE_METHOD,
  bridgeHelloSupports, DSH_TESTED, isDshNotReady, retryDshNotReady,
} from './dsh-runtime.mjs';

// Sealed sessions that may stay resident before the process is recycled (D3).
const DSH_RECYCLE_SEALED_SESSIONS = 64;
const TERMINATE_GRACE_MS = 2_000;
// When the loader settles, DSH prints every row that did not activate as
// `<id> (<name>): <reason>` on stderr. Without the bridge row nothing can bind
// and without the sessions plugin no role exists, so that line is the start's
// real failure instead of a start-timeout wait. Every other stderr line stays
// unread (SPEC §5.7.5).
const BRIDGE_LOAD_FAILURE = new RegExp(`^(?:${DSH_BRIDGE_ROW_ID}|${DSH_SESSIONS_ROW_ID}) \\(.+\\): \\S`);
const BRIDGE_LOAD_FAILURE_CHARS = 800;

/** This process is gone: every live input is lost and sessions must be rebuilt. */
export class DshConnectionLostError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'DshConnectionLostError';
    this.code = DSH_ERROR_CODES.connectionLost;
  }
}

function connectionLost(code, signal) {
  return new DshConnectionLostError(`dsh exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
}

function closedError(state) {
  const error = new Error(`dsh client is ${state}`);
  error.code = DSH_ERROR_CODES.clientNotRunning;
  return error;
}

function delay(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

// One process, shared by every session of this data directory. A lost
// connection ends every lease and is reported once through `onConnectionLost`.
export class DshSessionClient {
  // `initialize: false` serves the short-lived control process; `helloMethods`
  // is the bridge surface that caller needs; `onSpawn` observes the child.
  constructor({
    launch, handshake = {}, logger = null, timeouts = {}, recycleSealedSessions = DSH_RECYCLE_SEALED_SESSIONS,
    spawnChild = spawn, initialize = true, helloMethods = DSH_BRIDGE_DAEMON_METHODS,
    helloMismatch = 'incompatible DSH SDK bridge: the ovsa/session/bind, abandon and release methods are required',
    killOnTimeout = false, onSpawn = null,
  } = {}) {
    if (!launch || !Array.isArray(launch.args)) throw new Error('dsh client requires launch args');
    this.launch = launch;
    this.handshake = handshake;
    this.logger = logger;
    this.timeouts = {
      startTimeoutMs: timeouts.startTimeoutMs ?? 120_000,
      controlTimeoutMs: timeouts.controlTimeoutMs ?? 30_000,
      releaseTimeoutMs: timeouts.releaseTimeoutMs ?? 15_000,
      recycleGraceMs: timeouts.recycleGraceMs ?? 3_000,
    };
    this.recycleSealedSessions = recycleSealedSessions;
    this.spawnChild = spawnChild;
    this.initialize = initialize;
    this.helloMethods = helloMethods;
    this.helloMismatch = helloMismatch;
    this.killOnTimeout = killOnTimeout;
    this.onSpawn = onSpawn;
    this.state = 'stopped';
    this.child = null;
    this.peer = null;
    this.serverInfo = null;
    this.leases = new Map();
    this.sealed = new Set();
    this.lostHandlers = new Set();
    this.serverRequestHandler = null;
    this.queue = Promise.resolve();
    this.expectedExit = false;
    this.recycling = null;
    // Set by an explicit stop(); the idle recycle reads it before starting a
    // process again, so a stop that landed while it was draining wins.
    this.stopRequested = false;
    // Removes the listeners of the child this client last attached; a child
    // that was replaced must not settle the connection that replaced it.
    this.detachChild = null;
    this.loadFailure = null;
    this.failLoad = null;
  }

  /** 'stopped' | 'starting' | 'running' | 'stopping'. */
  get stateName() { return this.state; }

  get running() { return this.state === 'running'; }

  get starting() { return this.state === 'starting'; }

  get pid() { return this.child?.pid ?? null; }

  /** Sealed but still resident sessions, the recycle decision's input. */
  get sealedCount() { return this.sealed.size; }

  /** Open leases, sealed ones excluded. */
  get sessionCount() { return this.leases.size; }

  /** A handler for a process that goes away without `stop()` asking. */
  onConnectionLost(fn) {
    if (typeof fn !== 'function') throw new TypeError('onConnectionLost requires a function');
    this.lostHandlers.add(fn);
    return () => { this.lostHandlers.delete(fn); };
  }

  /** Observe (and answer) the server's own requests, e.g. approval prompts. */
  onServerRequest(fn) {
    if (typeof fn !== 'function') throw new TypeError('onServerRequest requires a function');
    this.serverRequestHandler = fn;
    return () => { this.serverRequestHandler = null; };
  }

  // Lifecycle changes are serialized: two starts spawn one process.
  _serial(run) {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  start() {
    // An explicit start clears a stop intent: a later explicit stop() sets it
    // again, and a recycle in flight only reads it before its own restart.
    this.stopRequested = false;
    return this._serial(async () => {
      if (this.state === 'running') return this;
      if (this.state === 'starting') throw new Error('dsh client is already starting');
      this.state = 'starting';
      // A loader row printed before the first answer rejects this promise; the
      // handshake races it against the hello request (`_handshake`).
      this.loadFailure = new Promise((_, reject) => { this.failLoad = reject; });
      this.loadFailure.catch(() => {});
      try {
        this._spawn();
        await this._handshake();
        this.sealed.clear();
        this.state = 'running';
        return this;
      } catch (error) {
        this._close(new DshConnectionLostError('dsh client stopped'));
        throw error;
      }
    });
  }

  _spawn() {
    const { bin = 'dsh', args, cwd, env } = this.launch;
    const invocation = dshInvocation(bin, args);
    const child = this.spawnChild(invocation.command, invocation.args, {
      cwd, env, shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
    });
    // The listeners below close over this child: a late exit, error, stdout
    // frame or loader line from a process already replaced must never touch the
    // process that replaced it.
    this.detachChild?.();
    this.child = child;
    this.expectedExit = false;
    const listeners = [];
    const on = (emitter, event, handler) => {
      emitter.on(event, handler);
      listeners.push(() => emitter.removeListener(event, handler));
    };
    this.detachChild = () => { for (const off of listeners.splice(0)) off(); };
    // Only the private pipe carries the protocol; stderr is drained, never logged
    // (SPEC §5.7.5).
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('error', () => {});
    // A late error on a child the client already closed must stay handled; the
    // loss listener below is detached with the child.
    child.on('error', () => {});
    let loaderPartial = '';
    on(child.stderr, 'data', (chunk) => {
      if (this.child !== child) return;
      if (this.state !== 'starting' || !this.loadFailure) { loaderPartial = ''; return; }
      const lines = `${loaderPartial}${chunk}`.split('\n');
      loaderPartial = lines.pop().slice(-BRIDGE_LOAD_FAILURE_CHARS);
      const failure = lines.map(line => line.trim()).find(line => BRIDGE_LOAD_FAILURE.test(line));
      if (!failure) return;
      this.loadFailure = null;
      this.failLoad(new Error(`DSH did not load the OVSA bridge or sessions plugin: ${failure.slice(0, BRIDGE_LOAD_FAILURE_CHARS)} (tested DSH releases: ${DSH_TESTED.join(', ')})`));
    });
    this.onSpawn?.(child);
    const peer = new JsonRpcPeer({
      write: text => child.stdin.write(text),
      label: 'dsh',
      logger: this.logger,
      idPrefix: 'dsh',
      maxFrameBytes: DSH_FRAME_LIMIT_BYTES,
      defaultTimeoutMs: this.timeouts.controlTimeoutMs,
      onMessage: frame => { if (this.child === child) this._dispatch(frame); },
      onOverflow: error => this._lost(new DshConnectionLostError(error.message), child),
    });
    this.peer = peer;
    on(child.stdout, 'data', (chunk) => {
      if (this.child !== child || this.peer !== peer) return;
      peer.read(chunk);
    });
    on(child, 'error', error => this._lost(error instanceof DshConnectionLostError
      ? error : new DshConnectionLostError(`dsh failed: ${error.message}`, { cause: error }), child));
    on(child, 'exit', (code, signal) => this._lost(connectionLost(code, signal), child));
    this.exitPromise = new Promise(resolve => child.once('exit', resolve));
  }

  async _handshake() {
    const helloRequest = this._call(DSH_METHODS.hello, {}, this.timeouts.startTimeoutMs);
    // The loader-failure branch never settles on success; keep its eventual
    // rejection from becoming an unhandled one when hello answers first.
    helloRequest.catch(() => {});
    const hello = this.loadFailure ? await Promise.race([helloRequest, this.loadFailure]) : await helloRequest;
    if (!bridgeHelloSupports(hello, this.helloMethods)) throw new Error(this.helloMismatch);
    if (this.initialize) await this._call(DSH_METHODS.initialize, { approvalRequests: true, ...this.handshake }, this.timeouts.startTimeoutMs);
    this.loadFailure = null;
    this.serverInfo = hello;
    return hello;
  }

  // One request on this connection, with the bridge's NOT_READY window retried.
  async _call(method, params, timeoutMs) {
    if (!this.peer) throw closedError(this.state);
    try {
      return await retryDshNotReady(
        () => this.peer.request(method, params, timeoutMs),
        { ceilingMs: Math.min(3_000, timeoutMs) },
      );
    } catch (error) {
      if (error?.rpcTimeout && this.killOnTimeout) terminateProcessTree(this.child, 'SIGKILL');
      throw error;
    }
  }

  /** One non-session request on this connection (settings, catalogue, bind). */
  request(method, params = {}, timeoutMs = this.timeouts.controlTimeoutMs) {
    if (this.state !== 'running') return Promise.reject(closedError(this.state));
    return this._call(method, params, timeoutMs);
  }

  /** A session bound to one role; the caller opens or resumes it. */
  lease(spec) {
    if (this.state !== 'running') throw closedError(this.state);
    if (!spec || typeof spec !== 'object') throw new TypeError('dsh lease requires a bind spec');
    const lease = new SessionLease(this, spec, randomUUID());
    this.leases.set(lease.sessionId, lease);
    return lease;
  }

  _rekey(lease, sessionId) {
    if (this.leases.has(sessionId)) throw new Error(`dsh session ${sessionId} already has a live lease`);
    this.leases.delete(lease.sessionId);
    lease._sessionId = sessionId;
    this.leases.set(sessionId, lease);
  }

  _dispatch(frame) {
    if (frame.id !== undefined && frame.method) {
      // Unattended: a permission prompt is a decline, every other request refused.
      const reply = frame.method === DSH_NOTIFICATIONS.approvalRequest
        ? { result: { outcome: 'rejected' } }
        : { error: { code: -32601, message: 'Unsupported unattended request' } };
      try { this.peer?.respond(frame.id, reply); } catch {}
      try { this.serverRequestHandler?.(frame); } catch {}
      return;
    }
    if (typeof frame.method !== 'string') return;
    const params = frame.params ?? {};
    const sessionId = frame.method === DSH_NOTIFICATIONS.subagentStarted || frame.method === DSH_NOTIFICATIONS.subagentFinished
      ? params.parentSessionId
      : params.sessionId;
    const lease = typeof sessionId === 'string' ? this.leases.get(sessionId) : undefined;
    lease?._notify(frame);
  }

  _lost(error, sourceChild) {
    // A late event from a child this client already replaced (or closed) is
    // that child's, never the live connection's.
    if (!this.child || sourceChild !== this.child) return;
    // A child that already exited keeps its exit event; this runs once.
    const expected = this.expectedExit;
    this._close(error);
    if (!expected) {
      for (const fn of this.lostHandlers) {
        try { fn(error); } catch (handlerError) { this.logger?.warn?.('dsh_loss_handler_failed', { error: handlerError.message }); }
      }
    }
  }

  _teardownPeer(error) {
    try { this.peer?.close(error); } catch {}
    this.peer = null;
  }

  // Every live lease fails with `error`; sealed ones were already released.
  _settle(error) {
    const live = [...this.leases.values()];
    this.leases.clear();
    this.sealed.clear();
    for (const lease of live) lease._lost(error);
  }

  // End the process and every lease: a lost connection, a stop, a failed start.
  _close(error) {
    const child = this.child;
    this.child = null;
    this.recycling = null;
    this.detachChild?.();
    this.detachChild = null;
    this._teardownPeer(error);
    if (child) terminateProcessTree(child, 'SIGKILL');
    this.state = 'stopped';
    this.expectedExit = false;
    this._settle(error);
  }

  /** Ask the process to drain, then end its tree; every lease is marked lost. */
  stop({ graceMs = this.timeouts.recycleGraceMs } = {}) {
    // A stop requested while a recycle is draining owns the final state: the
    // recycle checks this before it starts a process again.
    this.stopRequested = true;
    return this._stop({ graceMs });
  }

  // `recycle` is the idle boundary's own stop: it re-checks the boundary at the
  // serialization point, where a lease handed out after the decision is
  // visible, and it leaves `stopRequested` alone.
  _stop({ graceMs = this.timeouts.recycleGraceMs, recycle = false } = {}) {
    return this._serial(async () => {
      if (this.state === 'stopped') return;
      if (recycle && !this._recycleReady()) return null;
      const child = this.child;
      this.state = 'stopping';
      this.expectedExit = true;
      if (this.peer && child) {
        await this._call(DSH_METHODS.shutdown, {}, graceMs).catch(() => {});
        if (!await this._waitForExit(graceMs)) {
          terminateProcessTree(child, 'SIGTERM');
          if (!await this._waitForExit(TERMINATE_GRACE_MS)) {
            terminateProcessTree(child, 'SIGKILL');
            await this._waitForExit(TERMINATE_GRACE_MS);
          }
        }
      }
      const sealed = this.sealed.size;
      // The error only reaches a live lease or a request still waiting; with
      // neither, building it (it captures a stack) is work nothing reads.
      this._close(this.leases.size > 0 || (this.peer?.pending.size ?? 0) > 0
        ? new DshConnectionLostError('dsh client stopped') : null);
      return { sealed };
    });
  }

  // The idle boundary as it must hold when the recycle actually runs.
  _recycleReady() {
    return this.state === 'running'
      && this.leases.size === 0
      && this.sealed.size >= this.recycleSealedSessions
      && !(this.peer?.pending.size);
  }

  _waitForExit(timeoutMs) {
    if (!this.exitPromise) return Promise.resolve(true);
    // The losing timer is cleared: a stop that exits at once must not leave a
    // grace-period timer running (one per stop, held until it fires).
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      this.exitPromise.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  _sealed(lease) {
    this.leases.delete(lease.sessionId);
    this.sealed.add(lease.sessionId);
    // The recycle decision is checked here first: `_recycleIfIdle` is async and
    // on almost every release returns null at its first guard.
    if (this.leases.size === 0 && this.sealed.size >= this.recycleSealedSessions) void this._recycleIfIdle();
  }

  // The idle boundary: no live lease, no request in flight, enough remnants.
  async _recycleIfIdle() {
    if (this.recycling || !this._recycleReady()) return null;
    this.recycling = (async () => {
      try {
        const stopped = await this._stop({
          graceMs: this.timeouts.recycleGraceMs, recycle: true,
        });
        // A lease handed out between the decision and the stop aborted it (the
        // re-check returned null); a stop() requested meanwhile also wins over
        // the restart, so the client stays down until someone starts it again.
        if (!stopped || this.stopRequested || this.state !== 'stopped') return false;
        await this.start();
        return true;
      } catch (error) {
        this.logger?.warn?.('dsh_recycle_failed', { error: error.message });
        return false;
      } finally {
        this.recycling = null;
      }
    })();
    return this.recycling;
  }
}

// One bound session on a shared client; the bind precedes open or resume.
export class SessionLease {
  constructor(client, spec, sessionId) {
    this.client = client;
    this.spec = spec;
    this._sessionId = sessionId;
    // One bind/abandon pair for this attempt. A retry after a lost answer
    // carries the same id, so the plugin can tell it apart from a new attempt
    // (and refuse a bind that an abandon already rolled back).
    this.attempt = randomUUID();
    // The token the session's MCP closure carries; `setAuthority` moves it.
    this.authority = spec.authority;
    this.state = 'new';
    this.notifications = new Set();
  }

  get sessionId() { return this._sessionId; }

  /** Create the session: bind, then let the working-directory request create it. */
  async open() {
    this._assertNew('open');
    return this._begin(async () => {
      const result = await this.client._call(
        DSH_METHODS.workingDirectoryGet, { sessionId: this._sessionId }, this.client.timeouts.startTimeoutMs,
      );
      return { sessionId: this._sessionId, cwd: result?.cwd ?? this.spec.cwd };
    });
  }

  /** Restore an existing session; its preset comes from the session log. */
  async resume(sessionId, { permissionMode } = {}) {
    this._assertNew('resume');
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('dsh resume requires a non-empty sessionId');
    this.client._rekey(this, sessionId);
    return this._begin(async () => {
      await this.client._call(DSH_METHODS.resume, {
        sessionId, ...(permissionMode === undefined ? {} : { permissionMode }),
      }, this.client.timeouts.startTimeoutMs);
      return { sessionId };
    });
  }

  // Bind and create/restore share the opening/closed/failed transitions. A
  // failure after a successful bind rolls that bind back: the plugin otherwise
  // keeps the id reserved and every retry of a failed resume answers "already
  // bound" instead of "the session is gone".
  async _begin(run) {
    this.state = 'opening';
    let bound = false;
    let bindAttempted = false;
    try {
      bindAttempted = true;
      await this._bind();
      bound = true;
      const result = await run();
      // A release() (or a lost process) that arrived while this open was in
      // flight already ended the lease. A terminal state never goes back to
      // open, and the caller must not receive a lease it cannot use.
      if (this.state === 'sealed' || this.state === 'lost') throw this._terminalOpenError();
      this.state = 'open';
      return result;
    } catch (error) {
      // A terminal state reached during the open is final: overwriting it with
      // failed (or lost) would resurrect a lease the caller already released.
      if (this.state === 'sealed') {
        this.client.leases.delete(this.sessionId);
        // release() already sealed the session; abandon also rolls back a bind
        // that landed after the release request, and is attempt-fenced.
        if (bound || (bindAttempted && error?.rpcTimeout === true)) await this._abandon(error);
        throw error;
      }
      if (this.state === 'lost') throw error;
      this.state = isDshConnectionLost(error) ? 'lost' : 'failed';
      this.client.leases.delete(this.sessionId);
      // A timeout may have applied the bind before the answer was lost; the
      // plugin's abandon is idempotent, so roll that uncertainty back too. A
      // refused bind (validation, duplicate) is never abandoned: that record
      // may belong to the retry this one collided with.
      if (bound || (bindAttempted && error?.rpcTimeout === true)) await this._abandon(error);
      throw error;
    }
  }

  // The error an open/resume reports when a release or a lost connection
  // settled the lease while it was still in flight.
  _terminalOpenError() {
    if (this.state === 'lost') {
      return new DshConnectionLostError(`dsh session ${this._sessionId} was lost while opening`);
    }
    const error = new Error(`dsh session ${this._sessionId} was sealed while opening`);
    error.code = DSH_ERROR_CODES.sessionNotOpen;
    return error;
  }

  // The bind may have been applied before its answer was lost. The attempt id
  // makes the retry idempotent: the plugin answers the same record instead of
  // reserving a second one, and a concurrent rollback leaves a tombstone that
  // refuses the late call rather than resurrecting the id.
  async _bind() {
    const params = { sessionId: this._sessionId, attempt: this.attempt, spec: this.spec };
    try {
      return await this.client._call(DSH_METHODS.bind, params, this.client.timeouts.startTimeoutMs);
    } catch (error) {
      if (error?.rpcTimeout !== true) throw error;
      return this.client._call(DSH_METHODS.bind, params, this.client.timeouts.startTimeoutMs);
    }
  }

  // Best effort: the caller sees the original failure. A lost connection took
  // the whole bind table with it, so only a live process needs the request.
  async _abandon(cause) {
    if (isDshConnectionLost(cause) || !this.client.running) return;
    try {
      const answer = await this.client.request(
        DSH_SESSION_ABANDON_METHOD,
        { sessionId: this._sessionId, attempt: this.attempt },
        this.client.timeouts.releaseTimeoutMs,
      );
      // The agent already existed, so the plugin sealed the bind instead of
      // removing it: the id stays reserved until the process is recycled.
      if (answer?.sealed) {
        this.client.logger?.warn?.('dsh_bind_rollback_sealed', { sessionId: this._sessionId });
      }
    } catch (error) {
      this.client.logger?.warn?.('dsh_bind_rollback_failed', {
        sessionId: this._sessionId, error: error?.message ?? String(error),
      });
    }
  }

  // Point the reused session at this turn's token: its MCP closure still reads
  // the bind's endpoint and the previous turn's token is revoked.
  async setAuthority(authority) {
    if (typeof authority !== 'string' || authority.trim() === '') {
      throw new TypeError('dsh session authority must be a non-empty string');
    }
    if (this.state !== 'open') {
      const error = new Error(`dsh session ${this._sessionId} is ${this.state}`);
      error.code = DSH_ERROR_CODES.sessionNotOpen;
      throw error;
    }
    if (this.authority === authority) return { authority };
    await this.client.request(
      DSH_SESSION_AUTHORITY_METHOD,
      { sessionId: this._sessionId, authority },
      this.client.timeouts.controlTimeoutMs,
    );
    this.authority = authority;
    return { authority };
  }

  /** One session-scoped request; the session id is filled in here. */
  request(method, params = {}, timeoutMs = this.client.timeouts.controlTimeoutMs) {
    if (this.state !== 'open') {
      const error = new Error(`dsh session ${this._sessionId} is ${this.state}`);
      error.code = DSH_ERROR_CODES.sessionNotOpen;
      return Promise.reject(error);
    }
    const scoped = method.startsWith('session/') || method.startsWith('superagent/session/');
    const body = scoped && params.sessionId === undefined ? { sessionId: this._sessionId, ...params } : params;
    return this.client.request(method, body, timeoutMs);
  }

  /**
   * Notifications of this session and its subagents. `fn(frame)` gets the
   * parsed JSON-RPC notification the client already holds (`method`, `params`,
   * `jsonrpc`); it is shared between handlers and must be read, not changed.
   */
  onNotification(fn) {
    if (typeof fn !== 'function') throw new TypeError('onNotification requires a function');
    this.notifications.add(fn);
    return () => { this.notifications.delete(fn); };
  }

  _notify(frame) {
    // The frame the client already parsed is handed on as it is: a transport
    // that can route structured frames avoids re-encoding it, and the JSON-RPC
    // envelope stays intact for a trace. Only a missing `params` is defaulted,
    // as `{ method, params }` promised.
    const event = frame.params == null ? { ...frame, params: {} } : frame;
    for (const fn of this.notifications) {
      try { fn(event); } catch (error) {
        this.client.logger?.warn?.('dsh_notification_handler_failed', { error: error.message });
      }
    }
  }

  _lost() {
    this.state = 'lost';
  }

  /** Seal the session: its guard refuses from now on and descendants drain. */
  async release({ timeoutMs } = {}) {
    if (this.state === 'sealed' || this.state === 'lost') return;
    const live = this.state === 'open' || this.state === 'opening';
    const failed = this.state === 'failed';
    this.state = 'sealed';
    try {
      if (live) {
        await this.client.request(DSH_SESSION_RELEASE_METHOD, { sessionId: this._sessionId },
          timeoutMs ?? this.client.timeouts.releaseTimeoutMs);
      } else if (failed) {
        // A failed open/resume may have rolled back already; abandon is
        // idempotent, so retrying it here closes the window where the first
        // best-effort call was lost.
        // The attempt fence: an abandon from an older lease cannot remove a
        // newer bind for the same id.
        await this.client.request(DSH_SESSION_ABANDON_METHOD,
          { sessionId: this._sessionId, attempt: this.attempt },
          timeoutMs ?? this.client.timeouts.releaseTimeoutMs);
      }
    } catch (error) {
      // A process that is already gone has sealed everything with it; any other
      // answer is the server's refusal and the caller should see it.
      if (!(error instanceof DshConnectionLostError) && !isDshNotReady(error)) {
        this.client._sealed(this);
        throw error;
      }
    }
    this.client._sealed(this);
  }

  _assertNew(operation) {
    if (this.state !== 'new') throw new Error(`dsh session ${this._sessionId} cannot ${operation} while ${this.state}`);
  }
}
