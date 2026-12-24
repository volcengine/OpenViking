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
import {
  DSH_OVSA_EVENT_TYPES, DSH_OVSA_NOTIFICATIONS, DshEventStream,
} from './dsh-event-stream.mjs';

const OVSA_NOTIFICATION_METHODS = new Set(Object.values(DSH_OVSA_NOTIFICATIONS));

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
    helloMismatch = 'incompatible DSH SDK bridge: bridge v5 with protocol ovsa-session/1 and the ovsa/session/bind, abandon and release methods are required',
    killOnTimeout = false, onSpawn = null, subscribeEvents = initialize, recycleIdleMs = 0,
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
    this.recycleScheduled = false;
    // Time-based recycling: a process that has been idle this long with
    // sessions resident is replaced even below the sealed-count threshold, so
    // memory from long-lived worker/router sessions stays bounded. 0 disables.
    this.recycleIdleMs = Number.isFinite(recycleIdleMs) && recycleIdleMs > 0 ? recycleIdleMs : 0;
    this.idleTimer = null;
    this.lastActivityAt = Date.now();
    this.spawnChild = spawnChild;
    this.initialize = initialize;
    // S1: the daemon client subscribes to OVSA events in its hello. The
    // short-lived control client does not consume events, so it keeps the
    // default-off hello (an empty `capabilities.events` must not fail it).
    this.subscribeEvents = subscribeEvents === true;
    this.eventCapabilities = [];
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
    this.replacedHandlers = new Set();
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

  /**
   * A handler for a process the client replaced on purpose (the idle recycle).
   * The leases it settled are gone; their sessions stay recorded and are
   * resumed by id on the new process. Unlike a loss, nothing failed.
   */
  onProcessReplaced(fn) {
    if (typeof fn !== 'function') throw new TypeError('onProcessReplaced requires a function');
    this.replacedHandlers.add(fn);
    return () => { this.replacedHandlers.delete(fn); };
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
        this.lastActivityAt = Date.now();
        this._armIdleSweep();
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
    const helloRequest = this._call(
      DSH_METHODS.hello,
      this.subscribeEvents ? { capabilities: { events: true } } : {},
      this.timeouts.startTimeoutMs,
    );
    // The loader-failure branch never settles on success; keep its eventual
    // rejection from becoming an unhandled one when hello answers first.
    helloRequest.catch(() => {});
    const hello = this.loadFailure ? await Promise.race([helloRequest, this.loadFailure]) : await helloRequest;
    if (!bridgeHelloSupports(hello, this.helloMethods)) {
      const error = new Error(this.helloMismatch);
      error.code = DSH_ERROR_CODES.protocolUnsupported;
      throw error;
    }
    const events = hello?.capabilities?.events;
    this.eventCapabilities = Array.isArray(events) ? events.filter(type => typeof type === 'string') : [];
    if (this.subscribeEvents) {
      const missing = DSH_OVSA_EVENT_TYPES.filter(type => !this.eventCapabilities.includes(type));
      if (missing.length > 0) {
        // A subscribed bridge that cannot advertise the five translated event
        // types would leave the daemon reducing a turn with no events at all;
        // fail the start instead of running silently blind.
        const error = new Error(
          'incompatible DSH SDK bridge: hello did not advertise the required OVSA events '
          + `(missing: ${missing.join(', ')}; got: ${JSON.stringify(events ?? null)})`,
        );
        error.code = DSH_ERROR_CODES.protocolUnsupported;
        throw error;
      }
    }
    if (this.initialize) await this._call(DSH_METHODS.initialize, { approvalRequests: true, ...this.handshake }, this.timeouts.startTimeoutMs);
    this.loadFailure = null;
    this.serverInfo = hello;
    return hello;
  }

  // One request on this connection, with the bridge's NOT_READY window retried.
  // The peer is pinned for the whole retry: a process that replaces this
  // connection during the backoff has a new bind table, and a request carrying
  // only a session id (release, abandon) could close a session it restored.
  async _call(method, params, timeoutMs) {
    const peer = this.peer;
    if (!peer) throw closedError(this.state);
    this.lastActivityAt = Date.now();
    try {
      return await retryDshNotReady(
        () => {
          if (this.peer !== peer) {
            throw new DshConnectionLostError(`dsh process was replaced while retrying ${method}`);
          }
          return peer.request(method, params, timeoutMs);
        },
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
    lease._forget();
    lease._sessionId = sessionId;
    lease.eventStream.sessionId = sessionId;
    this.leases.set(sessionId, lease);
  }

  _dispatch(frame) {
    this.lastActivityAt = Date.now();
    // A frame can be what closes the boundary (a turn's end, a lease settling),
    // so an attempt the boundary was not yet open for is retried here.
    if (this.sealed.size >= this.recycleSealedSessions) this._maybeRecycle();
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
    // S1: only OVSA notifications are routed to a lease. Native `session.event`,
    // `session.status`, `subagent.*` and anything else are ignored (the
    // subscribed bridge filters them; this is the daemon's second guard, so a
    // native event can never be reduced twice or crash the client).
    if (!OVSA_NOTIFICATION_METHODS.has(frame.method)) return;
    const params = frame.params ?? {};
    const sessionId = params.sessionId;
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
    this._clearIdleSweep();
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
  // serialization point (a turn may have started since the decision) and it
  // leaves `stopRequested` alone.
  _stop({ graceMs = this.timeouts.recycleGraceMs, recycle = false, ready = null } = {}) {
    return this._serial(async () => {
      if (this.state === 'stopped') return;
      if (recycle && !(ready ?? (() => this._recycleReady()))()) return null;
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

  // The idle boundary as it must hold when the recycle actually runs: no turn
  // in flight. A leased session may stay open (it is resumed by its id on the
  // process that replaces this one), and a control request may be in flight:
  // it fails with the same connection-lost answer a lost process gives, which
  // its caller already retries. Waiting for an empty wire would leave a busy
  // pool (a tenant with turns back to back) resident below the threshold for
  // ever, which is what the D3 bound exists to prevent.
  _recycleReady() {
    return this.state === 'running'
      && this.sealed.size >= this.recycleSealedSessions
      && !this._turnsInFlight();
  }

  /** A turn is open on a lease: its outcome has not been taken yet. */
  _turnsInFlight() {
    for (const lease of this.leases.values()) if (lease.eventStream?.inTurn === true) return true;
    return false;
  }

  /** Resident sessions, sealed or still leased: what an idle process holds. */
  get residentCount() { return this.leases.size + this.sealed.size; }

  // The time-based boundary: nothing ran for `recycleIdleMs` while the process
  // still holds sessions. It does not wait for the sealed count.
  _idleRecycleDue(now = Date.now()) {
    if (!this.recycleIdleMs) return false;
    if (this.state !== 'running' || this.peer?.pending.size) return false;
    if (this._turnsInFlight()) return false;
    if (this.residentCount === 0) return false;
    return now - this.lastActivityAt >= this.recycleIdleMs;
  }

  _armIdleSweep() {
    if (!this.recycleIdleMs || this.idleTimer) return;
    // Check a few times per window, bounded so a long window costs nothing and
    // a short one (tests) still fires promptly.
    const period = Math.max(10, Math.min(30_000, Math.floor(this.recycleIdleMs / 2)));
    this.idleTimer = setInterval(() => {
      if (this._idleRecycleDue()) void this._recycleIfIdle('idle');
    }, period);
    this.idleTimer.unref?.();
  }

  _clearIdleSweep() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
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
    lease._forget();
    // The session is a remnant only if no newer lease now holds the id: that
    // one is live, so counting it as sealed would also let the idle recycle
    // treat a live session as a candidate.
    if (!this.leases.has(lease.sessionId)) this.sealed.add(lease.sessionId);
    this._maybeRecycle();
  }

  // A sealed session or a finished turn may have opened the recycle window;
  // the check is deferred so a turn's own bookkeeping settles first. It is
  // cheap when the threshold is not reached (`_recycleIfIdle`'s first guard).
  _maybeRecycle() {
    if (this.state !== 'running' || this.sealed.size < this.recycleSealedSessions) return;
    // One attempt per event-loop turn: a frame that arrives while an attempt is
    // already queued does not need a second one.
    if (this.recycleScheduled) return;
    this.recycleScheduled = true;
    const timer = setTimeout(() => {
      this.recycleScheduled = false;
      void this._recycleIfIdle();
    }, 0);
    timer.unref?.();
  }

  // The boundary: either enough sealed remnants or a process that sat idle long
  // enough, with no turn in flight either way.
  async _recycleIfIdle(kind = 'sealed') {
    const ready = kind === 'idle'
      ? () => this._idleRecycleDue()
      : () => this._recycleReady();
    if (this.recycling || !ready()) return null;
    this.recycling = (async () => {
      try {
        const stopped = await this._stop({
          graceMs: this.timeouts.recycleGraceMs, recycle: true, ready,
        });
        // A lease handed out between the decision and the stop aborted it (the
        // re-check returned null); a stop() requested meanwhile also wins over
        // the restart, so the client stays down until someone starts it again.
        if (!stopped || this.stopRequested || this.state !== 'stopped') return false;
        await this.start();
        // The leases the stop settled are gone, but their sessions are on disk:
        // tell the book and the transports so they re-lease by id when needed.
        this._replaced();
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

  _replaced() {
    for (const fn of this.replacedHandlers) {
      try { fn(); } catch (error) {
        this.logger?.warn?.('dsh_replaced_handler_failed', { error: error?.message ?? String(error) });
      }
    }
  }
}

// One bound session on a shared client; the bind precedes open or resume.
export class SessionLease {
  constructor(client, spec, sessionId) {
    this.client = client;
    this.spec = spec;
    this._sessionId = sessionId;
    // The continuity tracker is created with the lease, before bind/open and
    // independently of any turn listener: open/resume notifications and events
    // arriving while no turn is open are still observed here.
    this.eventStream = new DshEventStream({ sessionId });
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
        this._forget();
        // release() already sealed the session; abandon also rolls back a bind
        // that landed after the release request, and is attempt-fenced.
        if (bound || (bindAttempted && error?.rpcTimeout === true)) await this._abandon(error);
        throw error;
      }
      if (this.state === 'lost') throw error;
      this.state = isDshConnectionLost(error) ? 'lost' : 'failed';
      this._forget();
      // A timeout may have applied the bind before the answer was lost; the
      // plugin's abandon is idempotent, so roll that uncertainty back too. A
      // refused bind (validation, duplicate) is never abandoned: that record
      // may belong to the retry this one collided with.
      if (bound || (bindAttempted && error?.rpcTimeout === true)) await this._abandon(error);
      throw error;
    }
  }

  // Drop this lease's registry entry only while the id still maps to it: an
  // attempt that settles late must not unregister the lease that took its id.
  _forget() {
    if (this.client.leases.get(this.sessionId) === this) this.client.leases.delete(this.sessionId);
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

  /** Open a turn window on this lease; pending losses belong to the turn. */
  noteTurnStart() { return this.eventStream.noteTurnStart(); }

  /** Close the turn window; later losses are pending for the next turn. */
  noteTurnEnd() {
    const lost = this.eventStream.noteTurnEnd();
    this.client._maybeRecycle?.();
    return lost;
  }

  /** Hand the turn's (and any pending) losses to the caller and clear them. */
  takeEventsLost() {
    const lost = this.eventStream.takeEventsLost();
    this.client._maybeRecycle?.();
    return lost;
  }

  _notify(frame) {
    const method = frame?.method;
    const params = frame?.params ?? {};
    // S1: native notifications are not part of the OVSA stream. Ignore them
    // here as well as in `_dispatch`; a lease must never reduce a native event.
    if (method !== DSH_OVSA_NOTIFICATIONS.event
      && method !== DSH_OVSA_NOTIFICATIONS.status
      && method !== DSH_OVSA_NOTIFICATIONS.gap) return;
    // A frame addressed to another session must neither advance this stream's
    // continuity state nor reach its listeners.
    if (params.sessionId !== this._sessionId) return;
    if (method === DSH_OVSA_NOTIFICATIONS.event) {
      // Duplicate/out-of-order events are recorded and withheld, never passed
      // to a reducer that could apply the same text or tool effect twice.
      if (!this.eventStream.observeEvent(params)) return;
    } else if (method === DSH_OVSA_NOTIFICATIONS.gap) {
      // A gap explains lost seqs; it is tracker input, not a reducer event.
      this.eventStream.observeGap(params);
      return;
    }
    // The frame the client already parsed is handed on as it is: a transport
    // that can route structured frames avoids re-encoding it, and the JSON-RPC
    // envelope stays intact for a trace. Only a missing `params` is defaulted,
    // as `{ method, params }` promised.
    const event = frame.params == null ? { ...frame, params: {} } : frame;
    let failed = false;
    for (const fn of this.notifications) {
      try { fn(event); } catch (error) {
        if (method === DSH_OVSA_NOTIFICATIONS.event) failed = true;
        this.client.logger?.warn?.('dsh_notification_handler_failed', { error: error.message });
      }
    }
    if (failed) this.eventStream.recordProcessingFailure(params.seq);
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
