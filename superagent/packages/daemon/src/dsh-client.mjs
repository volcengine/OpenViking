// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's DSH connection: one `dsh --profile sdk-preset` process per data
// directory, many sessions on it. The native SDK server creates and resumes
// sessions, so this side only binds a session's role first and seals it with
// `ovsa/session/release`. A sealed session stays resident, so the process is
// recycled at an idle boundary once enough of them accumulate; a running turn
// is never interrupted.

import { randomUUID } from 'node:crypto';
import { dshInvocation } from '../../../managed-dsh.cjs';
import { spawn, spawnDetached, terminateProcessTree } from './platform/index.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';
import {
  DSH_BRIDGE_DAEMON_METHODS, DSH_SESSION_AUTHORITY_METHOD, DSH_SESSION_RELEASE_METHOD,
  bridgeHelloSupports, isDshNotReady, retryDshNotReady,
} from './dsh-runtime.mjs';

// The SDK frame limit (SPEC §5.1): a transcript may be large, but a partially
// read line is still bounded locally.
const DSH_MAX_FRAME_BYTES = 16_000_000;
// Sealed sessions that may stay resident before the process is recycled (D3).
const DSH_RECYCLE_SEALED_SESSIONS = 64;
const STDERR_TAIL_BYTES = 4_000;
const TERMINATE_GRACE_MS = 2_000;

/**
 * A failure meaning "this process is gone", never a request-level error: every
 * live input is lost and the session must be rebuilt against a new process.
 */
export class DshConnectionLostError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'DshConnectionLostError';
    this.code = 'DSH_CONNECTION_LOST';
  }
}

function connectionLost(code, signal) {
  return new DshConnectionLostError(`dsh exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
}

function closedError(state) {
  const error = new Error(`dsh client is ${state}`);
  error.code = 'DSH_CLIENT_NOT_RUNNING';
  return error;
}

function tail(text, limit = STDERR_TAIL_BYTES) {
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function delay(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

// One process, shared by every session of this data directory. A lost
// connection ends every lease and is reported once through `onConnectionLost`.
export class DshSessionClient {
  /**
   * @param options.launch - `{ bin, args, cwd, env }` for the process.
   * @param options.handshake - `initialize` parameters (cwd, provider, model, ...).
   * @param options.timeouts - per-phase bounds in milliseconds.
   * @param options.recycleSealedSessions - sealed sessions that trigger a recycle.
   * @param options.spawnChild - injectable spawn for tests.
   */
  constructor({
    launch, handshake = {}, logger = null, timeouts = {}, recycleSealedSessions = DSH_RECYCLE_SEALED_SESSIONS,
    spawnChild = spawn,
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
    this.state = 'stopped';
    this.child = null;
    this.peer = null;
    this.serverInfo = null;
    this.leases = new Map();
    this.sealed = new Set();
    this.lostHandlers = new Set();
    this.serverRequestHandler = null;
    this.stderrText = '';
    this.queue = Promise.resolve();
    this.expectedExit = false;
    this.recycling = null;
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

  /** The last DSH stderr text, for a local error message only. */
  stderrTail() { return this.stderrText; }

  /**
   * Register a handler for a process that goes away without `stop()` asking.
   * @returns an unsubscribe function.
   */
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
    return this._serial(async () => {
      if (this.state === 'running') return this;
      if (this.state === 'starting') throw new Error('dsh client is already starting');
      this.state = 'starting';
      try {
        this._spawn();
        await this._handshake();
        this.sealed.clear();
        this.stderrText = '';
        this.state = 'running';
        return this;
      } catch (error) {
        this._teardown();
        this.state = 'stopped';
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
    this.child = child;
    this.expectedExit = false;
    // Only the private pipe carries the protocol; a diagnostic must never
    // reach a visible log (SPEC §5.7.5), so stderr is kept for local context.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('error', () => {});
    child.stderr.on('data', chunk => { this.stderrText = tail(`${this.stderrText}${chunk}`); });
    this.peer = new JsonRpcPeer({
      write: text => child.stdin.write(text),
      label: 'dsh',
      logger: this.logger,
      idPrefix: 'dsh',
      maxFrameBytes: DSH_MAX_FRAME_BYTES,
      defaultTimeoutMs: this.timeouts.controlTimeoutMs,
      onMessage: frame => this._dispatch(frame),
      onOverflow: error => this._lost(new DshConnectionLostError(error.message)),
    });
    child.stdout.on('data', chunk => this.peer?.read(chunk));
    child.once('error', error => this._lost(error instanceof DshConnectionLostError
      ? error : new DshConnectionLostError(`dsh failed: ${error.message}`, { cause: error })));
    child.once('exit', (code, signal) => this._lost(connectionLost(code, signal)));
    this.exitPromise = new Promise(resolve => child.once('exit', resolve));
  }

  async _handshake() {
    const hello = await this._call('superagent/hello', {}, this.timeouts.startTimeoutMs);
    if (!bridgeHelloSupports(hello, DSH_BRIDGE_DAEMON_METHODS)) {
      throw new Error('incompatible DSH SDK bridge: ovsa/session/bind and ovsa/session/release are required');
    }
    const handshake = { approvalRequests: true, ...this.handshake };
    await this._call('initialize', handshake, this.timeouts.startTimeoutMs);
    this.serverInfo = hello;
    return hello;
  }

  // One request on this connection, with the bridge's NOT_READY window retried.
  _call(method, params, timeoutMs) {
    if (!this.peer) throw closedError(this.state);
    return retryDshNotReady(
      () => this.peer.request(method, params, timeoutMs),
      { ceilingMs: Math.min(3_000, timeoutMs) },
    );
  }

  /**
   * One non-session request on this connection (settings, catalogue, bind).
   * @param params - JSON-RPC params.
   * @returns the result.
   */
  request(method, params = {}, timeoutMs = this.timeouts.controlTimeoutMs) {
    if (this.state !== 'running') return Promise.reject(closedError(this.state));
    return this._call(method, params, timeoutMs);
  }

  /**
   * A session bound to one role. The caller opens or resumes it.
   * @param spec - the BindSpec (role/owner/policy/cwd/skillDirs/socketPath/authority).
   * @returns the lease; it is registered until released.
   */
  lease(spec) {
    if (this.state !== 'running') throw closedError(this.state);
    if (!spec || typeof spec !== 'object') throw new TypeError('dsh lease requires a bind spec');
    const lease = new SessionLease(this, spec, randomUUID());
    this.leases.set(lease.sessionId, lease);
    return lease;
  }

  async _bind(sessionId, spec) {
    await this._call('ovsa/session/bind', { sessionId, spec }, this.timeouts.startTimeoutMs);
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
      const reply = frame.method === 'approval/request'
        ? { result: { outcome: 'rejected' } }
        : { error: { code: -32601, message: 'Unsupported unattended request' } };
      try { this.peer?.respond(frame.id, reply); } catch {}
      try { this.serverRequestHandler?.(frame); } catch {}
      return;
    }
    if (typeof frame.method !== 'string') return;
    const params = frame.params ?? {};
    const sessionId = frame.method === 'subagent.started' || frame.method === 'subagent.finished'
      ? params.parentSessionId
      : params.sessionId;
    const lease = typeof sessionId === 'string' ? this.leases.get(sessionId) : undefined;
    lease?._notify(frame);
  }

  _lost(error) {
    const child = this.child;
    if (!child) return;
    // A child that already exited keeps its exit event; this runs once.
    this.child = null;
    this._teardownPeer(error);
    terminateProcessTree(child, 'SIGKILL');
    const expected = this.expectedExit;
    this.state = 'stopped';
    const live = [...this.leases.values()];
    this.leases.clear();
    this.sealed.clear();
    this.recycling = null;
    for (const lease of live) lease._lost(error);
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

  _teardown() {
    const child = this.child;
    this.child = null;
    this._teardownPeer(new DshConnectionLostError('dsh client stopped'));
    if (child) terminateProcessTree(child, 'SIGKILL');
  }

  /**
   * Ask the process to drain, then end its tree; every lease is marked lost.
   * @param options.graceMs - budget for `shutdown` to end the process.
   */
  stop({ graceMs = this.timeouts.recycleGraceMs } = {}) {
    return this._serial(async () => {
      if (this.state === 'stopped') return;
      const child = this.child;
      this.state = 'stopping';
      this.expectedExit = true;
      if (this.peer && child) {
        await this._call('shutdown', {}, graceMs).catch(() => {});
        if (!await this._waitForExit(graceMs)) {
          terminateProcessTree(child, 'SIGTERM');
          if (!await this._waitForExit(TERMINATE_GRACE_MS)) {
            terminateProcessTree(child, 'SIGKILL');
            await this._waitForExit(TERMINATE_GRACE_MS);
          }
        }
      }
      const live = [...this.leases.values()];
      this.leases.clear();
      const sealed = [...this.sealed];
      this.sealed.clear();
      this.child = null;
      this._teardownPeer(new DshConnectionLostError('dsh client stopped'));
      this.state = 'stopped';
      this.expectedExit = false;
      const error = new DshConnectionLostError('dsh client stopped');
      for (const lease of live) lease._lost(error);
      return { sealed: sealed.length };
    });
  }

  _waitForExit(timeoutMs) {
    if (!this.exitPromise) return Promise.resolve(true);
    return Promise.race([this.exitPromise.then(() => true), delay(timeoutMs).then(() => false)]);
  }

  _sealed(lease) {
    this.leases.delete(lease.sessionId);
    this.sealed.add(lease.sessionId);
    void this._recycleIfIdle();
  }

  // The idle boundary: no live lease, no request in flight, enough remnants.
  async _recycleIfIdle() {
    if (this.state !== 'running' || this.recycling) return null;
    if (this.leases.size > 0 || this.sealed.size < this.recycleSealedSessions) return null;
    if (this.peer?.pending.size) return null;
    this.recycling = (async () => {
      try {
        await this.stop({ graceMs: this.timeouts.recycleGraceMs });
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

/**
 * One bound session on a shared client. `open()` creates and `resume()`
 * restores; the bind precedes either call, so the plugin knows the role before
 * the first turn composes.
 */
class SessionLease {
  constructor(client, spec, sessionId) {
    this.client = client;
    this.spec = spec;
    this._sessionId = sessionId;
    // The token the session's MCP closure carries; `setAuthority` moves it.
    this.authority = spec.authority;
    this.state = 'new';
    this.notifications = new Set();
  }

  get sessionId() { return this._sessionId; }

  /**
   * Create the session: bind, then let the working-directory request create it.
   * @returns `{ sessionId, cwd }`.
   */
  async open() {
    this._assertNew('open');
    this.state = 'opening';
    try {
      await this.client._bind(this._sessionId, this.spec);
      const result = await this.client._call(
        'session/working-directory/get', { sessionId: this._sessionId }, this.client.timeouts.startTimeoutMs,
      );
      this.state = 'open';
      return { sessionId: this._sessionId, cwd: result?.cwd ?? this.spec.cwd };
    } catch (error) {
      this.state = error.code === 'DSH_CONNECTION_LOST' ? 'lost' : 'failed';
      this.client.leases.delete(this._sessionId);
      throw error;
    }
  }

  /**
   * Restore an existing session; its preset comes from the session log.
   * @param sessionId - a persisted session identity.
   * @param options.permissionMode - optional permission preset.
   * @returns `{ sessionId }`.
   */
  async resume(sessionId, { permissionMode } = {}) {
    this._assertNew('resume');
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('dsh resume requires a non-empty sessionId');
    this.client._rekey(this, sessionId);
    this.state = 'opening';
    try {
      await this.client._bind(sessionId, this.spec);
      await this.client._call('session/resume', {
        sessionId, ...(permissionMode === undefined ? {} : { permissionMode }),
      }, this.client.timeouts.startTimeoutMs);
      this.state = 'open';
      return { sessionId };
    } catch (error) {
      this.state = error.code === 'DSH_CONNECTION_LOST' ? 'lost' : 'failed';
      this.client.leases.delete(sessionId);
      throw error;
    }
  }

  /**
   * Point the reused session at the authority token of its current turn. The
   * MCP closure still reads the bind's endpoint, and the previous turn's token
   * is revoked, so refresh it before the turn's first prompt.
   * @param authority - the token minted for the turn.
   * @returns `{ authority }`.
   */
  async setAuthority(authority) {
    if (typeof authority !== 'string' || authority.trim() === '') {
      throw new TypeError('dsh session authority must be a non-empty string');
    }
    if (this.state !== 'open') {
      const error = new Error(`dsh session ${this._sessionId} is ${this.state}`);
      error.code = 'DSH_SESSION_NOT_OPEN';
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

  /**
   * One session-scoped request; the session id is filled in here.
   * @param method - a `session/*` or `superagent/session/*` method.
   * @param params - its params, without `sessionId`.
   */
  request(method, params = {}, timeoutMs = this.client.timeouts.controlTimeoutMs) {
    if (this.state !== 'open') {
      const error = new Error(`dsh session ${this._sessionId} is ${this.state}`);
      error.code = 'DSH_SESSION_NOT_OPEN';
      return Promise.reject(error);
    }
    const scoped = method.startsWith('session/') || method.startsWith('superagent/session/');
    const body = scoped && params.sessionId === undefined ? { sessionId: this._sessionId, ...params } : params;
    return this.client.request(method, body, timeoutMs);
  }

  /**
   * Notifications of this session and its subagents. `fn({ method, params })`.
   * @returns an unsubscribe function.
   */
  onNotification(fn) {
    if (typeof fn !== 'function') throw new TypeError('onNotification requires a function');
    this.notifications.add(fn);
    return () => { this.notifications.delete(fn); };
  }

  _notify(frame) {
    for (const fn of this.notifications) {
      try { fn({ method: frame.method, params: frame.params ?? {} }); } catch (error) {
        this.client.logger?.warn?.('dsh_notification_handler_failed', { error: error.message });
      }
    }
  }

  _lost(error) {
    this.state = 'lost';
    this.lastError = error;
  }

  /**
   * Seal the session: its guard refuses from now on and descendants drain.
   * Idempotent; the session stays resident until a recycle.
   */
  async release({ timeoutMs } = {}) {
    if (this.state === 'sealed' || this.state === 'lost') return;
    if (this.state !== 'open' && this.state !== 'opening') {
      this.state = 'sealed';
      this.client._sealed(this);
      return;
    }
    this.state = 'sealed';
    try {
      await this.client.request(DSH_SESSION_RELEASE_METHOD, { sessionId: this._sessionId },
        timeoutMs ?? this.client.timeouts.releaseTimeoutMs);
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

/**
 * The `RuntimeTransport` for DSH sessions (SPEC §5.3): the engine drives one
 * lease through start/write/stop and reads frames from `onStdout`.
 */
export class SessionLeaseTransport {
  /**
   * @param client - a running `DshSessionClient`.
   * @param options.spec - the bind spec of the session this transport owns.
   * @param options.resumeSessionId - restore this session instead of opening one.
   */
  constructor(client, { spec, resumeSessionId = null } = {}) {
    this.client = client;
    this.spec = spec;
    this.resumeSessionId = resumeSessionId;
    this.lease = null;
    this.stdoutHandlers = new Set();
    this.exitHandlers = new Set();
    this.started = false;
    this._unsubscribeLost = null;
  }

  get sessionId() { return this.lease?.sessionId ?? null; }

  get running() { return this.started && this.lease?.state === 'open' && this.client.running; }

  get starting() { return this.started && (this.client.starting || this.lease?.state === 'opening'); }

  /**
   * Acquire the lease, then create or restore its session.
   * @param launch - `{ resumeSessionId }` overrides the constructor's.
   * @param handshake - `{ model }` selects the session route after open/resume.
   * @returns `{ sessionId, cwd?, model? }`.
   */
  async start(launch = {}, handshake = {}) {
    if (this.started) throw new Error('dsh lease transport already started');
    this.started = true;
    this.lease = this.client.lease(this.spec);
    this._unsubscribeLost = this.client.onConnectionLost(error => this._exit(error));
    const resumeSessionId = launch.resumeSessionId ?? this.resumeSessionId;
    const opened = resumeSessionId
      ? await this.lease.resume(resumeSessionId)
      : await this.lease.open();
    this.lease.onNotification(frame => this._emit(frame));
    let model;
    if (handshake.model) {
      const slash = handshake.model.indexOf('/');
      model = slash > 0
        ? { provider: handshake.model.slice(0, slash), model: handshake.model.slice(slash + 1) }
        : { provider: 'deepseek-official', model: handshake.model };
      await this.lease.request('superagent/session/model/select', {
        ...model, ...(handshake.effort ? { reasoningEffort: handshake.effort } : {}),
      }, this.client.timeouts.startTimeoutMs);
    }
    return { ...opened, ...(model ? { model: `${model.provider}/${model.model}` } : {}) };
  }

  /**
   * One encoded JSON-RPC frame from the engine's peer; a request's answer comes
   * back on `onStdout`, a notification is sent without one.
   */
  write(text, timeoutMs) {
    if (!this.lease || this.lease.state !== 'open') throw new Error('dsh lease transport is not open');
    let frame;
    try { frame = JSON.parse(text); } catch { throw new Error('dsh lease transport received a malformed frame'); }
    if (!frame || typeof frame.method !== 'string') return;
    if (frame.id === undefined) {
      this.lease.request(frame.method, frame.params ?? {}, timeoutMs).catch(() => {});
      return;
    }
    this.lease.request(frame.method, frame.params ?? {}, timeoutMs)
      .then(result => this._emit({ jsonrpc: '2.0', id: frame.id, result: result === undefined ? null : result }))
      .catch(error => this._emit({
        jsonrpc: '2.0', id: frame.id,
        error: {
          code: Number.isSafeInteger(error.code) ? error.code : -32603,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      }));
  }

  /** `fn(text)` for every frame this session produced, one line each. */
  onStdout(fn) {
    this.stdoutHandlers.add(fn);
    return () => { this.stdoutHandlers.delete(fn); };
  }

  /** `fn(error)` once when the connection or the session is gone. */
  onExit(fn) {
    this.exitHandlers.add(fn);
    return () => { this.exitHandlers.delete(fn); };
  }

  _emit(frame) {
    const text = `${JSON.stringify(frame)}\n`;
    for (const fn of this.stdoutHandlers) {
      try { fn(text); } catch (error) { this.client.logger?.warn?.('dsh_transport_stdout_failed', { error: error.message }); }
    }
  }

  _exit(error) {
    for (const fn of this.exitHandlers) {
      try { fn(error); } catch {}
    }
  }

  async stop() {
    if (!this.started) return;
    this.started = false;
    this._unsubscribeLost?.();
    this._unsubscribeLost = null;
    await this.lease?.release();
    this.lease = null;
  }
}
