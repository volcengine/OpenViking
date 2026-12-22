// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { assembleConversationPolicy, policyHashOf } from '../conversation-policy.mjs';
import { safeError as safe } from '../logger.mjs';
import { compatibleModelEffort, currentModelEntry, getRuntimeDefinition } from '../runtime-catalog.mjs';
import { deliveryItem, receiptIds, unstartedInfo, withFailure, withReceiptIds } from '../runtime-input.mjs';
import { NO_TRACE } from './jsonrpc-peer.mjs';
import { RuntimeProcess, probeProcess } from './runtime-process.mjs';
import { SessionLedger, inboundSeqsOf } from './session-ledger.mjs';
import { Telemetry } from './telemetry.mjs';

const START_TIMEOUT_MS = 30_000;
const START_STABILITY_MS = 250;
const CONTROL_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;

// A live turn is { prompt, steers, acknowledged, cancelling }: the prompt that
// opened it and the steers written into it since, each { prompt, taken }, where
// a prompt is what the ledger composed ({ items, body, seqs, throughSeq, ... }).
const promptsOf = (turn) => [turn.prompt, ...turn.steers.map((steer) => steer.prompt)];
const itemsOf = (prompts) => prompts.flatMap((prompt) => prompt.items);
// How far the journal is in a turn's prompts: its delivered watermark.
const throughSeqOf = (prompts) => Math.max(...prompts.map((prompt) => prompt.throughSeq));

// OV_SUPERAGENT_RUNTIME_TRACE (config.runtimeTraceFile): every frame to and
// from the CLI, one NDJSON line each, to see what a CLI really sent on a host
// where only a real run shows it. Appended synchronously, so the lines keep
// the frames' order. A trace that cannot be written stops, with one warning:
// it must not fail the frame it records, nor crash the stdout handler. A
// session frame carries the authority token (the tool server's --authority):
// the file is its owner's alone, and the token's value is left out of it.
function frameTrace(file, runtime, logger, authorityToken) {
  if (!file) return NO_TRACE;
  let failed = false;
  return (dir, frame) => {
    if (failed) return;
    const token = authorityToken();
    const line = { t: Date.now(), runtime, dir, frame: token ? frame.replaceAll(token, '<authority token>') : frame };
    try {
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch (error) {
      failed = true;
      logger.warn('runtime_trace_failed', { runtime, error: safe(error) });
    }
  };
}

// The transport every CLI driver runs in today: one child process, the
// RuntimeProcess of runtime-process.mjs, seen by the engine only through the
// seam in contract.mjs. It is made where the engine makes it (before the
// driver is attached and started), and the engine assigns the two callbacks
// before start().
export class RuntimeProcessTransport {
  constructor({ runtime, logger, cwd, startTimeoutMs, startStabilityMs, spawn, terminateProcessTree }) {
    this.onStdout = () => {};
    this.onExit = () => {};
    this.process = new RuntimeProcess({
      runtime, logger, cwd, startTimeoutMs, startStabilityMs, spawn, terminateProcessTree,
      onStdout: (chunk) => this.onStdout(chunk),
      onExit: (exit) => this.onExit(exit),
    });
  }

  get starting() { return this.process.starting; }

  get running() { return this.process.running; }

  start(launch, handshake) { return this.process.start(launch, handshake); }

  write(text) { this.process.write(text); }

  stop() { return this.process.terminate(); }

  kill(error) { this.process.kill(error); }
}

// What a turn-end callback reports for `items`. `inboundSeqs` lets a caller
// that already computed the set (the telemetry report does) hand it over
// instead of walking the inputs twice.
function outcomeOf(items, error = null, { truncated = false, inboundSeqs = null } = {}) {
  return withReceiptIds(
    withFailure({
      inboundSeqs: inboundSeqs ?? inboundSeqsOf(items),
      ...(error ? { error: safe(error) } : {}),
      ...(!error && truncated ? { truncated: true } : {}),
    }, error),
    receiptIds(items),
  );
}

/**
 * The driver contract: one CLI's protocol, as the engine uses it. A driver is
 * made once per runtime by `create<Cli>Driver({ config, logger, host, timeouts, probe })`
 * (drivers/<cli>.mjs), `timeouts` being `{ startTimeoutMs, controlTimeoutMs }` and
 * `probe(command, args, env)` one run of the CLI to its exit, resolving `{ stdout, stderr }`.
 *
 * @typedef {object} Driver
 * @property {string} id  catalog id
 * @property {string} policyVersion  part of the policy hash: a new one retires stored sessions
 * @property {string} [startHint]  what a start that fails most likely means for this CLI, added
 *   to its error
 * @property {() => Promise<void>} [preflight]  before the first launch: what a run of the CLI
 *   by itself can tell (`probe`): its version, its flags, the sign-in. Rejects with why it
 *   cannot be used
 * @property {(launch: SessionParams & {dir: string, resume: string|null}) =>
 *   {command: string, args: string[], env: object}} launch  synchronous; may write the files the
 *   command line points at under `dir`, which is this process's alone and removed with it.
 *   `resume` and the settings are what the engine will ask of this process next (`resume`,
 *   else `open`), for a CLI that takes them on its command line
 * @property {(io: {write: (text: string) => void, trace: (dir: 'out'|'in', frame: string) => void}) => void} attach
 *   a process is about to be launched; `write` puts one encoded frame on its stdin and throws when
 *   it cannot; `trace` records each frame sent and received (the driver's JsonRpcPeer takes `...io`)
 * @property {(chunk: string) => void} receive  its stdout
 * @property {(error: Error) => void} detach  it is gone: everything pending rejects with `error`,
 *   `cancel()` included, and no handle or host method is called for it afterwards
 * @property {() => Promise<{version: string, steer?: boolean}>} connect  handshake, identity,
 *   sign-in; `steer: false`: this version takes no input mid-turn, whatever the catalog declares
 * @property {(params: SessionParams) => Promise<DriverSession>} open  a fresh native session
 * @property {(sessionId: string, params: SessionParams) => Promise<DriverSession & {empty: boolean}>} resume
 *   `empty`: the transcript holds no message. Rejects with `kind: 'auth'` when the account is not
 *   signed in; any other rejection means the transcript is gone, and a fresh session takes its
 *   place: opened on this process, or with `relaunch: true` on a new one (the process was
 *   launched for that session and serves no other)
 * @property {(settings: {model: string, effort: string}) => Promise<{model: string, effort: string}|null>} applySettings
 *   '' = leave as it is; resolves with what the CLI now runs. A setting the answer does not name
 *   could not be applied now: the engine asks for it again before the next turn. Null: this
 *   process cannot take them, only a launch can; the engine gives the session a new process
 * @property {boolean} [clearsEffort=false] an empty effort resets the native override
 * @property {() => boolean} [needsReload] profile changed; applySettings returns null to relaunch
 * @property {() => Promise<object[]|null>} listModels  contract.mjs ModelEntry; null: nothing
 *   newer than the session's `models`
 * @property {(body: string, turn: TurnHandle) => void} prompt  starts a turn. Never throws: a
 *   prompt that cannot be written is `turn.ended({ error, refused: true })`
 * @property {() => boolean} canSteer  whether the protocol can take a steer right now
 * @property {(body: string, steer: SteerHandle) => void} steer  writes into the live turn
 * @property {() => Promise<void>} cancel  asks the CLI to end the turn; resolves when it will
 *   take a new prompt. May be asked twice for one turn
 *
 * @typedef {{model: string, effort: string, systemPrompt: string, authorityToken: string}} SessionParams
 *   `model`, `effort`: what the session should run, '' = the CLI's own
 * @typedef {{sessionId: string, model?: string, effort?: string, models?: object[], ready?: boolean}} DriverSession
 *   what the session runs ('' or absent = unknown) and its catalogue (absent = as it was).
 *   `ready: false`: the CLI has no transcript for the session until a prompt is acknowledged;
 *   until then it is not resumed, a fresh one takes its place
 *
 * @typedef {object} TurnHandle  made by the engine for one prompt; dead once its turn is over
 * @property {() => void} acknowledged  the CLI has the prompt in its transcript
 * @property {(outcome?: {error?: Error, refused?: boolean, truncated?: boolean}) => void} ended
 *   exactly once, and not while a steer may still be read or dropped. `refused`: turned away
 *   without running. `truncated`: the answer hit the CLI's output limit (`max-tokens`); the turn
 *   still succeeded. An `error.failure` (runtime-input.mjs turnFailure) is what the CLI reported of
 *   the model request the turn died on
 *
 * @typedef {object} SteerHandle
 * @property {() => void} taken  the CLI was seen to have the steer. Before `ended` for every steer
 *   it answered or read: one never seen taken is delivered again as the next turn
 * @property {(error: Error) => void} dropped  it will not read it, taken before or not
 *
 * `host` is `_host()` below: what happens inside a turn, for the activity log and `/status`, plus
 * `settingsChanged`, `openVikingLoaded` and `fatal`.
 *
 * A driver never touches the process: it is given `attach({write, trace, transport})`, `receive` and
 * `detach`, and the engine puts those on a `RuntimeTransport` (contract.mjs). One that owns a
 * child process (every CLI but DSH) gets `RuntimeProcessTransport`, the default; DSH, which runs
 * each session as a lease on one shared native client, is given one over its lease.
 */

// The agent runtime contract (contract.mjs) over one CLI driver: everything
// that is the same for every coding-agent CLI. A driver speaks its CLI's
// protocol and says what happened through the handles and the `host` it is
// given; what follows from it is decided here, once: the queue, the live turn
// and its steers, the settings gate, reconnect, stop, and
// every fallback. A driver holds no queue, item, seq, store or owner.
//
// The engine is in exactly one phase:
//   new           constructed, or without a process and not coming back by
//                 itself (a start that failed, the exit of a staged runtime)
//   connecting    a process is starting: handshake, session, settings
//   idle          connected, no turn; entering it runs what is queued
//   applying      the requested model or effort is being applied ahead of a turn
//   turn          a prompt is written and its turn has not ended
//   settling      the turn was abandoned and the CLI has not let go of it yet
//   reconnecting  the process exited; the next start is scheduled
//   stopped
// Only `idle` starts a turn and only `turn` steers. In every other phase but
// `stopped` an input waits in the queue.
export class SessionRuntime {
  // `createDriver({ config, logger, host, timeouts })` is one of
  // drivers/<cli>.mjs. `options` is the contract's, plus the test seams:
  // `spawn`, `terminateProcessTree`, `createTransport` (contract.mjs
  // RuntimeTransport, default RuntimeProcessTransport), the five timings, and
  // `turnWatchdog` (`{ idleMs, totalMs }`, from `config.turnWatchdog`; absent
  // or zero = off).
  constructor(config, store, logger, options, createDriver) {
    this.config = config;
    this.logger = logger;
    this.callbacks = {
      onTurnSucceeded: options.onTurnSucceeded,
      onTurnFailed: options.onTurnFailed,
      onTurnAbandoned: options.onTurnAbandoned,
      onAvailable: options.onAvailable,
      onAgentSession: options.onAgentSession,
      onAgentUsage: options.onAgentUsage,
    };
    this.processOptions = {
      spawn: options.spawn,
      terminateProcessTree: options.terminateProcessTree,
      startTimeoutMs: options.startTimeoutMs ?? START_TIMEOUT_MS,
      startStabilityMs: options.startStabilityMs ?? START_STABILITY_MS,
    };
    this.reconnectBaseMs = options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    this.reconnectCapMs = options.reconnectCapMs ?? RECONNECT_CAP_MS;
    this.controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    // A turn that stops producing output, or runs past its budget, is taken
    // down: `transport.kill`, and fallback 6 resumes the session. Off unless
    // the instance asks for it (`{ idleMs, totalMs }`, either may be absent).
    this.turnWatchdog = options.turnWatchdog ?? config.turnWatchdog ?? null;
    this.watchdog = null;

    this.driver = createDriver({
      config,
      logger,
      host: this._host(),
      timeouts: {
        startTimeoutMs: this.processOptions.startTimeoutMs,
        controlTimeoutMs: this.controlTimeoutMs,
      },
      probe: (command, args, env) => probeProcess({
        ...this.processOptions, runtime: this.runtime, cwd: config.workspace, command, args, env,
      }),
    });
    this.definition = getRuntimeDefinition(this.driver.id);
    this.runtime = this.definition.id;
    this.trace = frameTrace(config.runtimeTraceFile, this.runtime, logger, () => this.ledger.authorityToken);
    // The transport a driver runs in: a child process of its own by default.
    // A caller that shares one native client (DSH) passes one over a lease.
    this.createTransport = options.createTransport ?? (() => new RuntimeProcessTransport({
      ...this.processOptions,
      runtime: this.runtime,
      logger,
      cwd: config.workspace,
    }));
    this.capabilities = this.definition.capabilities;
    // The policy names the runtime where its shell or its turns have rules of their own.
    this.systemPrompt = assembleConversationPolicy(config, { runtime: this.runtime, logger });
    this.ledger = new SessionLedger({
      runtime: this.runtime,
      store,
      logger,
      // A stored session is resumed only under the policy it was started with.
      policyHash: policyHashOf(this.systemPrompt, config.workspace, this.driver.policyVersion),
      epoch: options.cognitionEpoch,
      authorityToken: options.authorityToken,
      published: options.sessionPersistence !== false,
      allowResume: options.allowResume !== false,
      syncedThroughSeq: options.syncedThroughSeq ?? 0,
    });
    this.telemetry = new Telemetry({ runtime: this.runtime, store, logger, sessionId: () => this.ledger.sessionId });

    // What is requested ('' = the CLI's own default, no effort override). A
    // runtime without effort control never has an override.
    this.model = options.model
      ?? store.getSetting(`${this.runtime}_model`)
      ?? options.initialModel
      ?? '';
    this.effort = this.capabilities.effortControl === 'selectable'
      ? options.effort ?? store.getSetting(`${this.runtime}_effort`) ?? config[`${this.runtime}Effort`] ?? ''
      : '';
    // What the session was last given, and what the CLI says it runs.
    this.applied = { model: '', effort: '' };
    this.sessionModel = '';
    this.sessionEffort = '';
    this.models = [];
    // The gate in flight (phase `applying`), for those who wait it out.
    this.applying = null;

    this.phase = 'new';
    this.process = null;
    this.queue = [];
    this.turn = null;
    this.backoffMs = this.reconnectBaseMs;
    this.reconnectTimer = null;
    this.stopping = null;
  }

  // ---- the contract: properties ----------------------------------------------

  get threadId() { return this.ledger.sessionId; }

  // What the CLI says it runs once it runs what is requested; where that says
  // no more than the request (or nothing yet), what the catalogue resolves the
  // request to (Claude's `sonnet` is `claude-sonnet-5-5`).
  get resolvedModel() {
    const inForce = this.model === '' || this.model === this.applied.model ? this.sessionModel : '';
    if (inForce && inForce !== this.model) return inForce;
    const listed = this.models.find((entry) => (this.model ? entry.id === this.model : entry.isDefault));
    return listed?.resolvedModel || this.model || inForce;
  }

  get state() {
    return { connected: this._connected(), activeTurn: this.turn ? 1 : 0, queued: this.queue.length };
  }

  get turnInProgress() { return this.phase === 'turn' || this.phase === 'applying'; }

  get modelWorking() { return this.telemetry.modelWorking; }

  get turnStartedAtMs() { return this.telemetry.turnStartedAtMs; }

  get sessionDescriptor() { return this.ledger.descriptor; }

  // ---- the contract: input ---------------------------------------------------

  submit(items, { admission = 'enqueue' } = {}) {
    if (this.phase === 'stopped') return { accepted: false, reason: 'stopping' };
    const idle = this.phase === 'idle';
    // A burst starts atomically: only as a turn of its own, begun now.
    if (admission === 'claim-if-idle' && !(idle && this.queue.length === 0)) {
      return { accepted: false, reason: 'busy' };
    }
    const batch = items.map(deliveryItem);
    // Never ahead of input that is already waiting.
    if (this.queue.length === 0 && this._canSteer()) this._steer(batch);
    else this.queue.push(...batch);
    this._advance();
    return { accepted: true, disposition: idle ? 'started' : 'enqueued' };
  }


  // ---- the contract: settings ------------------------------------------------

  // Desired state only. The gate applies it before the next turn starts; the
  // live turn keeps what it runs on.
  applySettings({ model = this.model, effort = this.effort } = {}) {
    this.model = model;
    this.effort = effort;
  }

  async listModels() {
    if (this.phase === 'idle' && this.driver.needsReload?.()) {
      this._gate();
      await this.applying;
    }
    if (this._connected()) this.models = await this.driver.listModels() ?? this.models;
    return this.models;
  }

  // ---- connecting ------------------------------------------------------------

  async start() {
    this.ledger.adoptPublished();
    this.phase = 'connecting';
    try {
      await this.driver.preflight?.();
      await this._connect();
    } catch (error) {
      if (this.phase === 'connecting') this.phase = 'new';
      throw error;
    }
    // An exit or a stop in the meantime has moved the phase on.
    if (this.phase !== 'connecting') return;
    this.ledger.publish();
    this._enterIdle();
  }

  // A staged runtime becomes the published one: the coordinator's
  // compare-and-set has just named its session in the store.
  activate({ catchUp }) {
    this.ledger.published = true;
    if (!catchUp) this.ledger.catchUpOwed = false;
  }

  // Starts a process and opens the session on it. The phase is the caller's:
  // it has set one in which input waits, and moves on when this resolves.
  async _connect() {
    let resume = this.ledger.resumeId;
    let opened;
    while (!opened) {
      try {
        opened = await this._launch(resume);
      } catch (error) {
        // A CLI that takes its session and settings on the command line asks
        // for another launch: without the session it could not load (fallback
        // 1), or with the settings as the catalogue of this one fits them.
        if (!error.relaunch) throw error;
        if (error.relaunch === 'fresh') {
          this.logger.warn(`${this.runtime}_session_load_failed_fresh_start`, { error: safe(error) });
          resume = null;
        }
      }
    }
    this.backoffMs = this.reconnectBaseMs;
    this.ledger.adoptSession(opened.session, opened.resumed);
    // The declaration, narrowed by what this version of the CLI can do.
    this.capabilities = opened.steer === false
      ? Object.freeze({ ...this.definition.capabilities, activeInput: 'queue-next-turn' })
      : this.definition.capabilities;
    this.logger.info(`${this.runtime}_connected`, {
      version: opened.version,
      sessionId: opened.session.sessionId,
      resumed: opened.resumed,
    });
  }

  // One process, from its launch to a session a prompt can be written to.
  async _launch(resume) {
    if (this.phase === 'stopped') throw new Error(`${this.runtime} stopped during startup`);
    const params = {
      ...this._targetSettings(),
      systemPrompt: this.systemPrompt,
      authorityToken: this.ledger.authorityToken,
    };
    const transport = this.createTransport();
    this.process = transport;
    // The transport's optional second argument is the frame it already parsed
    // (a shared client hands notifications over as values): the driver routes
    // it without parsing the same JSON again. A child process passes one
    // argument and the driver's peer parses the text, as before.
    transport.onStdout = (chunk, frame) => {
      this._heardFromTransport();
      this.driver.receive(chunk, frame);
    };
    transport.onExit = (exit) => this._processExited(exit);
    // A driver that routes already-parsed frames (the DSH driver over a shared
    // client) opens the structured seam in both directions: the transport
    // hands values to `receive` instead of text, and the driver's peer hands
    // its frames to `write` instead of encoding them for nothing.
    const structured = this.driver.structuredFrames === true;
    transport.structured = structured;
    // `frame` (when the driver's peer hands its value along) lets a transport
    // that reissues frames to a runtime we own skip parsing the text back.
    this.driver.attach({
      write: (text, timeoutMs, frame) => transport.write(text, timeoutMs, frame),
      trace: this.trace,
      structured,
      // The lease transport owns the bound session's OVSA continuity tracker
      // (`transport.lease.eventStream`); drivers that consume events look it up
      // through this handle instead of re-deriving it per turn.
      transport,
    });
    let opened;
    try {
      await transport.start(
        (dir) => this.driver.launch({ dir, resume, ...params }),
        async () => { opened = await this._handshake(transport, resume, params); },
      );
    } catch (error) {
      // Unless stop() has let this process go already.
      if (this.process === transport) {
        this.process = null;
        this.driver.detach(new Error(`${this.runtime} connection lost`));
      }
      if (this.driver.startHint && !error.relaunch) error.message += `; ${this.driver.startHint}`;
      throw error;
    }
    return opened;
  }

  // The protocol start of one transport: who the CLI is, its session, its
  // settings. The ledger is not touched: this start can still fail, and the
  // next one resumes what the ledger held before.
  async _handshake(transport, resumeId, params) {
    // A start that has failed (timed out, its child gone, stopped) goes no
    // further: the driver serves whichever transport is attached now, maybe the
    // next start's, and this one's settings are not that one's.
    const current = (value) => {
      if (!transport.starting) throw new Error(`${this.runtime} start abandoned`);
      return value;
    };
    const { version, steer } = current(await this.driver.connect());
    let session = resumeId ? current(await this._resume(transport, resumeId, params)) : null;
    const resumed = session !== null;
    session ??= current(await this.driver.open(params));

    // A new process knows nothing of what the last one was given.
    this.sessionModel = '';
    this.sessionEffort = '';
    this._settingsInForce(session);
    this.applied = { model: this.sessionModel, effort: this.sessionEffort };
    // start() resolves only when a prompt with the right model can be written.
    if (this._settingsPending() && !current(await this._applyTarget())) {
      throw Object.assign(new Error(`${this.runtime} takes its settings at launch`), { relaunch: 'settings' });
    }
    return { session, resumed, version, steer };
  }

  // Fallback 1. Null when the transcript is gone: a fresh session, with the
  // full catch-up, takes its place.
  async _resume(transport, sessionId, params) {
    try {
      const session = await this.driver.resume(sessionId, params);
      // agy 1.5.3 answers the load of an unknown id with success and no
      // transcript. Empty is right only for a session that never acknowledged
      // input: one published before its first prompt.
      if (session.empty && this.ledger.syncedThroughSeq > 0) {
        throw new Error('resumed session has an empty transcript');
      }
      return session;
    } catch (error) {
      // A process that is finished says nothing about the transcript; an
      // account that is not signed in would not get a fresh session either.
      if (error.relaunch) throw Object.assign(error, { relaunch: 'fresh' });
      if (!transport.starting || error.kind === 'auth') throw error;
      this.logger.warn(`${this.runtime}_session_load_failed_fresh_start`, { error: safe(error) });
      return null;
    }
  }

  _connected() {
    return this.process !== null && this.process.running;
  }

  // ---- idle and the queue ----------------------------------------------------

  _enterIdle() {
    this.phase = 'idle';
    this._advance();
  }

  // In `idle`, everything queued becomes one turn, behind the settings it
  // needs. With nothing queued the runtime is free, and says so.
  _advance() {
    if (this.phase !== 'idle') return;
    if (this.queue.length === 0) this._notify('onAvailable');
    else if (this._settingsPending()) this._gate();
    else this._openTurn(this.queue.splice(0));
  }


  // The coordinator's callbacks do real work and may throw; the state machine
  // must not stop in the middle of a transition for it.
  _notify(callback, info) {
    try {
      this.callbacks[callback](info);
    } catch (error) {
      this.logger.warn(`${this.runtime}_callback_failed`, { callback, error: safe(error) });
    }
  }

  // The end of a live turn, in the activity log and to the coordinator.
  _reportTurn(items, error, { truncated = false } = {}) {
    const inboundSeqs = inboundSeqsOf(items);
    this.telemetry.turnCompleted(inboundSeqs, error, { truncated });
    this._notify(error ? 'onTurnFailed' : 'onTurnSucceeded', outcomeOf(items, error, { truncated, inboundSeqs }));
  }

  // Inputs that never reached a turn.
  _failInputs(items, error) {
    if (items.length === 0) return;
    const inboundSeqs = inboundSeqsOf(items);
    this.telemetry.inputsFailed(inboundSeqs, error);
    this._notify('onTurnFailed', outcomeOf(items, error, { inboundSeqs }));
  }

  // The ledger's prompt for `items`, or null with the items failed: the
  // catch-up they would carry cannot be composed (cognition.mjs).
  _compose(items, afterSeq, options) {
    try {
      return this.ledger.compose(items, afterSeq, options);
    } catch (error) {
      this._failInputs(items, error);
      return null;
    }
  }

  // ---- the settings gate -----------------------------------------------------

  // What the session should run. Fallback 5: an effort the model does not
  // offer becomes the nearest one it does, or none.
  _targetSettings() {
    if (this.capabilities.effortControl !== 'selectable' || !this.effort) {
      return { model: this.model, effort: '' };
    }
    const entry = currentModelEntry({
      runtime: this.runtime, model: this.model, resolvedModel: this.resolvedModel, models: this.models,
    });
    const offered = compatibleModelEffort(entry, this.effort);
    // undefined: the catalogue does not say what this model offers.
    return { model: this.model, effort: offered === undefined ? this.effort : offered ?? '' };
  }

  // The session was not given what is requested now. An empty request is the
  // CLI's own default. Only drivers with clearsEffort can reset that override.
  _settingsPending() {
    const target = this._targetSettings();
    return Boolean(this.driver.needsReload?.())
      || (target.model !== '' && target.model !== this.applied.model)
      || ((target.effort !== '' || this.driver.clearsEffort) && target.effort !== this.applied.effort);
  }

  // A setting the driver's answer does not name was not applied (Copilot with
  // no model known to put an effort on): it is asked for again before the
  // next turn, and the session keeps what it runs meanwhile. False when this
  // process cannot take them at all: only a launch can.
  async _applyTarget() {
    const target = this._targetSettings();
    const inForce = await this.driver.applySettings(target);
    if (inForce === null) return false;
    this._settingsInForce(inForce);
    this.applied = {
      model: 'model' in inForce ? target.model : this.applied.model,
      effort: 'effort' in inForce ? target.effort : this.applied.effort,
    };
    return true;
  }

  // The session moves to a new process, launched with what is requested now.
  // When that one does not start, the runtime is as after any lost process.
  async _relaunch() {
    await this._dropProcess();
    try {
      await this._connect();
    } catch (error) {
      if (this.phase === 'applying') this._connectionLost();
      throw error;
    }
    this.ledger.publish();
  }

  // What the CLI says it runs now; what it does not mention stays as it was.
  _settingsInForce({ model = this.sessionModel, effort = this.sessionEffort, models = this.models }) {
    this.sessionModel = model;
    this.sessionEffort = effort;
    this.models = models;
  }

  // `applying`: the turn that waits gets the settings first. Fallback 4: when
  // they cannot be applied, the inputs waiting behind them fail with that
  // error; the request stays, and the next input tries again.
  _gate() {
    this.phase = 'applying';
    this.applying = this._applyTarget().then((applied) => applied || this._relaunch()).catch((error) => {
      this.logger.warn(`${this.runtime}_settings_update_failed`, { error: safe(error) });
      this._failInputs(this.queue.splice(0), error);
    }).then(() => {
      this.applying = null;
      // An exit or a stop in the meantime has moved the phase on.
      if (this.phase === 'applying') this._enterIdle();
    });
  }

  // ---- the live turn ---------------------------------------------------------

  _openTurn(items) {
    const prompt = this._compose(items, this.ledger.syncedThroughSeq);
    if (!prompt) {
      this._advance();
      return;
    }
    const turn = { prompt, steers: [], acknowledged: false, cancelling: false };
    this.turn = turn;
    this.phase = 'turn';
    this._armWatchdog();
    // The model is the id that was asked for, as `/model` takes it and the gate
    // gave it to the session, not the name the catalogue or the CLI has for it
    // (TraeX lists `gpt-6-luna` as `GPT-6-Luna`); with none asked for, what the
    // CLI runs by itself. The effort is what the CLI said it runs once the gate
    // applied it.
    this.telemetry.turnStarted(prompt, this.model || this.resolvedModel, this.sessionEffort);
    if (this.callbacks.onAgentSession && this.ledger.published) {
      this._notify('onAgentSession', { runtime: this.runtime, sessionId: this.ledger.sessionId });
    }
    // A handle outlives its turn in the driver; a call on a dead one is ignored.
    this.driver.prompt(prompt.body, {
      acknowledged: () => { if (this.turn === turn) this._acknowledged(turn); },
      ended: (outcome = {}) => { if (this.turn === turn) this._endTurn(turn, outcome); },
    });
  }

  // The CLI has the turn: its session has a transcript now, and what waited
  // for the turn to take input (Codex steers by the turn's id) is written
  // into it.
  _acknowledged(turn) {
    turn.acknowledged = true;
    this.ledger.acknowledged();
    if (this.queue.length > 0 && this._canSteer()) this._steer(this.queue.splice(0));
  }

  _canSteer() {
    return this.phase === 'turn'
      // The CLI refuses a prompt while a cancel settles.
      && !this.turn.cancelling
      && this.capabilities.activeInput === 'steer'
      && this.driver.canSteer();
  }

  // A steer joins the turn when it is written: from then on its inputs end
  // with the turn. taken() and dropped() say what the CLI did with it.
  _steer(items) {
    const turn = this.turn;
    const prompts = promptsOf(turn);
    const seenSkills = new Set(prompts.flatMap((prompt) => prompt.skillKeys ?? []));
    const prompt = this._compose(items, throughSeqOf(prompts), { seenSkills });
    if (!prompt) return;
    const steer = { prompt, taken: false };
    turn.steers.push(steer);
    const joined = () => this.turn === turn && turn.steers.includes(steer);
    this.driver.steer(prompt.body, {
      taken: () => {
        if (!joined() || steer.taken) return;
        steer.taken = true;
        this.telemetry.steered(prompt);
        // The CLI may take the next one now: what waited behind this steer.
        if (this.queue.length > 0 && this._canSteer()) this._steer(this.queue.splice(0));
      },
      dropped: (error) => {
        if (!joined()) return;
        turn.steers.splice(turn.steers.indexOf(steer), 1);
        this._requeue([steer]);
        this.logger.info(`${this.runtime}_steer_fell_back`, { error: safe(error) });
      },
    });
  }

  // Fallback 3. Steers the CLI did not take go back to the head of the queue,
  // in their order; they open the next turn. Their part of the watermark goes with them.
  _requeue(steers) {
    for (const { prompt } of steers.toReversed()) {
      this.queue.unshift(...prompt.items);
      this.ledger.putBack(prompt);
    }
  }

  _endTurn(turn, { error = null, refused = false, truncated = false }) {
    // The engine alone names the ending: a turn it cancelled is cancelled,
    // whatever the CLI answered (OpenCode 1.19.5 answers end_turn to a cancel
    // that lands while it retries a provider error).
    const failure = turn.cancelling ? new Error(`${this.runtime} turn ended: cancelled`) : error;
    const prompts = [turn.prompt, ...turn.steers.filter((steer) => steer.taken).map((steer) => steer.prompt)];
    if (refused && !turn.acknowledged) {
      // Fallback 2. The CLI turned the turn away before it reached the
      // transcript: the catch-up is owed again, and the watermark stays
      // where it was. The inputs fail all the same.
      for (const prompt of prompts) this.ledger.putBack(prompt);
    } else {
      // Also for a failed turn: its input is in the transcript.
      this.ledger.accept(throughSeqOf(prompts));
    }
    // A steer never seen taken lost the race with the end of the turn.
    this._requeue(turn.steers.filter((steer) => !steer.taken));
    this._stopWatchdog();
    this.turn = null;
    this.phase = 'idle';
    // The callback runs before the queue drains: an input submitted inside it
    // joins the turn the queue opens.
    // A cancelled turn is not a cut-short answer, whatever the CLI reported.
    this._reportTurn(itemsOf(prompts), failure, { truncated: !failure && truncated });
    this._advance();
  }

  // A steer counts once the CLI was seen to take it (Antigravity can refuse
  // one mid-turn; Codex answers its turn/steer only later).
  hasTurnInput(seq) {
    const turn = this.turn;
    if (this.phase !== 'turn' || !turn || turn.cancelling) return false;
    // The prompt and every steer the CLI took; no arrays per queued input.
    if (turn.prompt.items.some((item) => item.seq === seq)) return true;
    for (const steer of turn.steers) {
      if (steer.taken && steer.prompt.items.some((item) => item.seq === seq)) return true;
    }
    return false;
  }

  cancelTurn() {
    if (this.phase !== 'turn' || this.capabilities.turnCancel === 'none') return false;
    this.turn.cancelling = true;
    // The turn ends through its own handle; this promise only says the same.
    this.driver.cancel().catch(() => {});
    return true;
  }

  // The runtime lets go of every input it holds. The live turn's (its prompt
  // and every steer written into it, taken or not) end as abandoned; the
  // queue is reported as unstarted and left empty, so nothing opens a turn
  // behind the interrupt. The session stays: input submitted from here on
  // runs in it once the CLI has let go of the abandoned turn.
  async interruptTurn() {
    // Taken first: the settings gate must not open a turn from them.
    const unstarted = this.queue.splice(0);
    while (this.applying) await this.applying;
    unstarted.push(...this.queue.splice(0));
    if (this.phase === 'turn') this._abandonTurn();
    if (unstarted.length > 0) this._notify('onTurnAbandoned', unstartedInfo(unstarted));
  }

  _abandonTurn() {
    const abandoned = outcomeOf(itemsOf(promptsOf(this.turn)));
    this._stopWatchdog();
    this.turn = null;
    this.phase = 'settling';
    this.telemetry.turnAbandoned();
    // Best effort, and nothing new is written until the CLI has let go. What
    // bounds that is the CLI's (ACP: every prompt answered; Droid: its idle):
    // one that has not let go within the control timeout is killed, and
    // fallback 6 resumes the session on a new process.
    const settling = this.process;
    const letGo = () => {
      clearTimeout(deadline);
      if (this.phase === 'settling') this._enterIdle();
    };
    this.driver.cancel().then(letGo, letGo);
    // After cancel(): a driver's own control timeout of the same length fires first.
    const deadline = setTimeout(() => {
      if (this.phase === 'settling' && this.process === settling) {
        settling.kill(new Error(`${this.runtime} did not let go of an abandoned turn`));
      }
    }, this.controlTimeoutMs);
    deadline.unref();
    // A turn with neither a seq nor a receipt has nothing to report.
    if (abandoned.inboundSeqs.length > 0 || abandoned.receiptIds) this._notify('onTurnAbandoned', abandoned);
  }

  // ---- the turn watchdog ------------------------------------------------------

  // The live turn's two limits: no output from the CLI for `idleMs`, and the
  // whole turn past `totalMs`. A driver's silence is not proof of work: a model
  // step, a tool and a child job all print as the CLI reports them.
  _armWatchdog() {
    const limits = this.turnWatchdog;
    if (!limits || this.phase !== 'turn') return;
    this._stopWatchdog();
    const idleMs = Number.isFinite(limits.idleMs) && limits.idleMs > 0 ? limits.idleMs : 0;
    const totalMs = Number.isFinite(limits.totalMs) && limits.totalMs > 0 ? limits.totalMs : 0;
    if (!idleMs && !totalMs) return;
    this.watchdog = { idleMs, idle: null, total: null };
    if (idleMs) this._watchIdle();
    if (totalMs) {
      this.watchdog.total = setTimeout(() => this._watchdogFired(`turn exceeded ${totalMs} ms`), totalMs);
      this.watchdog.total.unref?.();
    }
  }

  _watchIdle() {
    const watchdog = this.watchdog;
    if (!watchdog?.idleMs) return;
    watchdog.idle = setTimeout(() => this._watchdogFired(`no output for ${watchdog.idleMs} ms`), watchdog.idleMs);
    watchdog.idle.unref?.();
  }

  // The CLI said something: the turn is still alive, so the idle limit starts again.
  _heardFromTransport() {
    const watchdog = this.watchdog;
    if (!watchdog || this.phase !== 'turn') return;
    clearTimeout(watchdog.idle);
    this._watchIdle();
  }

  _watchdogFired(why) {
    if (this.phase !== 'turn' || !this.turn) return;
    this._stopWatchdog();
    const error = new Error(`${this.runtime} turn watchdog: ${why}`);
    error.code = 'TURN_WATCHDOG';
    this.logger.warn(`${this.runtime}_turn_watchdog`, { reason: why });
    // The turn ends through the transport's exit, with this error: fallback 6.
    this.process?.kill(error);
  }

  _stopWatchdog() {
    if (!this.watchdog) return;
    clearTimeout(this.watchdog.idle);
    clearTimeout(this.watchdog.total);
    this.watchdog = null;
  }

  // ---- losing the process ----------------------------------------------------

  // Whether the runtime's own session outlives a turn this process left open.
  // A runtime that declares `midTurnExit: 'resume'` repairs such a turn when
  // the session is loaded again, so the session is worth keeping; for every
  // other runtime whether the transcript took the input cannot be known, and
  // the session is dropped in favour of a fresh one that reads the journal.
  _sessionSurvives() {
    return this.capabilities?.midTurnExit === 'resume';
  }

  // The inputs of a turn the CLI was seen to take, in the order it was given
  // them: the prompt once it is in the transcript, then each steer it took. A
  // steer after one it never took is not counted even if it was acknowledged:
  // the transcript then has a gap, and nothing may be read as later than it.
  _deliveredPrompts(turn) {
    if (!turn.acknowledged) return [];
    const prompts = [turn.prompt];
    for (const steer of turn.steers) {
      if (!steer.taken) break;
      prompts.push(steer.prompt);
    }
    return prompts;
  }

  // Fallback 6. A process the engine had not let go is gone.
  _processExited({ code, signal, error }) {
    this._stopWatchdog();
    this.process = null;
    this.driver.detach(new Error(`${this.runtime} connection lost`));
    this.logger.warn(`${this.runtime}_disconnected`, { code, signal, error: error ? safe(error) : undefined });
    const turn = this.turn;
    this.turn = null;
    // Mid-turn, a session that cannot repair its open turn is never resumed,
    // and a fresh one reads the journal again; one that can is resumed as it
    // is. An idle session is resumed as it is either way.
    const survives = turn !== null && this._sessionSurvives();
    if (turn && this.ledger.published && !survives) this.ledger.loseSession();
    this._connectionLost();
    if (turn) {
      if (survives) {
        // A steer the CLI never took is in no transcript and nobody else would
        // send it again: it goes back to the head of the queue, to run as a turn
        // of its own once the process is back (as a turn that ends does). Only
        // the prompt and the steers it took are this turn's failure.
        this._requeue(turn.steers.filter((steer) => !steer.taken));
        if (this.ledger.published) {
          const delivered = this._deliveredPrompts(turn);
          // The watermark moves to what the transcript holds, and the steers it
          // does not are queued to be sent again, so the journal only has to be
          // read back for the prompt the CLI never took: that is the one input
          // nothing else will hand it.
          if (delivered.length > 0) this.ledger.accept(throughSeqOf(delivered));
          if (!turn.acknowledged) this.ledger.catchUpOwed = true;
        }
      }
      const reported = survives
        ? [turn.prompt, ...turn.steers.filter((steer) => steer.taken).map((steer) => steer.prompt)]
        : promptsOf(turn);
      this._reportTurn(itemsOf(reported), error ?? new Error(`${this.runtime} connection lost (code ${code}, signal ${signal})`));
    }
  }

  // Only a published runtime comes back by itself; a staged one is its
  // coordinator's to drop.
  _connectionLost() {
    if (this.ledger.published) {
      this._reconnect();
      return;
    }
    this.phase = 'new';
  }

  // `reconnecting`, then `connecting`: 1 s after the exit, and up to 30 s
  // apart for as long as the CLI will not start.
  _reconnect() {
    this.phase = 'reconnecting';
    this.reconnectTimer = setTimeout(async () => {
      this.phase = 'connecting';
      try {
        await this._connect();
      } catch (error) {
        // stop() ends the attempt as well.
        if (this.phase !== 'connecting') return;
        this.logger.warn(`${this.runtime}_reconnect_failed`, { error: safe(error), backoffMs: this.backoffMs });
        this.backoffMs = Math.min(this.backoffMs * 2, this.reconnectCapMs);
        this._reconnect();
        return;
      }
      if (this.phase !== 'connecting') return;
      this.ledger.publish();
      this._enterIdle();
    }, this.backoffMs);
  }

  // The engine lets its transport go: the driver's pending work is rejected and
  // the child's tree is terminated.
  async _dropProcess() {
    const transport = this.process;
    if (!transport) return;
    this.process = null;
    this.driver.detach(new Error(`${this.runtime} process replaced`));
    await transport.stop();
  }

  // ---- stop ------------------------------------------------------------------

  async stop() {
    this.stopping ??= this._stop();
    await this.stopping;
  }

  _stop() {
    this._stopWatchdog();
    const turn = this.turn;
    this.turn = null;
    this.phase = 'stopped';
    clearTimeout(this.reconnectTimer);
    // Queued inbound stays in the journal for the next start. A task waits on
    // its receipt, so a queue that carries one is reported.
    const queued = this.queue.splice(0);
    if (receiptIds(queued).length > 0) {
      this._failInputs(queued, new Error(`${this.runtime} stopped before queued work started`));
    }
    // A stop queues nothing for the next start, and the catch-up it owes is a
    // field of this process: it does not survive the restart. A session kept
    // through a lost process may still owe one (a prompt the CLI never took),
    // or hold the steers it queued again, with no turn open. So the session is
    // kept only when it owes nothing and the transcript holds the whole turn,
    // which is what a restart would otherwise have to read back into it.
    // Anything else takes the session with it, and the next start reads the
    // journal into a fresh one, as every runtime did before this existed.
    const owes = this.ledger.catchUpOwed || queued.length > 0;
    if (turn) {
      const prompts = promptsOf(turn);
      this._reportTurn(itemsOf(prompts), new Error(`${this.runtime} stopped during an active turn`));
      const delivered = this.ledger.published && !owes && this._sessionSurvives()
        ? this._deliveredPrompts(turn) : [];
      if (delivered.length > 0 && delivered.length === prompts.length) {
        this.ledger.accept(throughSeqOf(delivered));
      } else {
        this.ledger.markUnresumable();
      }
    } else if (owes && this._sessionSurvives()) {
      this.ledger.markUnresumable();
    }
    return this._dropProcess();
  }

  // ---- the driver's host -----------------------------------------------------

  // What a driver reports besides its handles. An event of a turn that is over
  // (ended, abandoned, lost with its process) is nobody's.
  _host() {
    const inTurn = (report) => (event) => { if (this.turn) report(event); };
    return {
      // (on): the model is sampling, or it is waiting inside a tool.
      modelWorking: inTurn((on) => this.telemetry.working(on)),
      // (delta): the model's text; one note row per message.
      text: inTurn((delta) => this.telemetry.text(delta)),
      // (text): a whole message of the model's, from a CLI that does not
      // stream it; a note row of its own.
      note: inTurn((text) => this.telemetry.note(text)),
      // (text): one finished block of the model's reasoning; '' when the CLI
      // only says that there was one.
      contextCompacted: inTurn(() => this.telemetry.contextCompacted()),
      thinking: inTurn((text) => this.telemetry.thinking(text)),
      // ({ id, name, title, label, server, input }): once, when the call has
      // its input.
      toolCalled: inTurn((tool) => this.telemetry.toolCalled(tool)),
      // ({ id, failed, output, exitCode }): `output` is the error of a failed call.
      toolEnded: inTurn((tool) => this.telemetry.toolEnded(tool)),
      // ({ inputTokens, cachedInputTokens, outputTokens, reasoningTokens,
      // contextWindow, costUsd, inputScope }): the driver does any summing.
      // Declare 'lastCall' or 'turn' only for paired totals that include
      // cached reads in inputTokens and count those reads in cachedInputTokens.
      usage: inTurn((counts) => this.telemetry.usage(counts)),
      // A process can report partial usage as it detaches after a failed turn.
      agentUsage: this.callbacks.onAgentUsage
        ? (usage) => this._notify('onAgentUsage', { runtime: this.runtime, usage }) : null,
      // (method): the driver declined a request for a person's decision.
      interactionDeclined: (method) => this.telemetry.interactionDeclined(method),
      // ({ model, effort, models }): the CLI changed what it runs, by itself;
      // only what changed is named.
      settingsChanged: (settings) => this._settingsInForce(settings),
      // (names): OpenViking's own plugin or server is loaded in the CLI.
      openVikingLoaded: (names) => this.telemetry.openVikingLoaded(names),
      // Fallback 7. What the child sends cannot be read (a frame over the
      // bound): it is killed, and fallback 6 follows with this error.
      fatal: (error) => this.process.kill(error),
    };
  }
}
