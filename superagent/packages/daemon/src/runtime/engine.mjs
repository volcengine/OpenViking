// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { assembleConversationPolicy, policyHashOf } from '../conversation-policy.mjs';
import { safeError as safe } from '../logger.mjs';
import { compatibleModelEffort, currentModelEntry, getRuntimeDefinition } from '../runtime-catalog.mjs';
import { deliveryItem, receiptIds, withReceiptIds } from '../runtime-input.mjs';
import { RuntimeProcess } from './runtime-process.mjs';
import { SessionLedger, inboundSeqsOf } from './session-ledger.mjs';
import { Telemetry } from './telemetry.mjs';

const START_TIMEOUT_MS = 30_000;
const START_STABILITY_MS = 250;
const CONTROL_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;

// Phases a session rotation may start from: nothing is being written.
const ROTATABLE_PHASES = new Set(['idle', 'settling', 'reconnecting']);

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
  if (!file) return () => {};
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

// What a turn-end callback reports for `items`.
function outcomeOf(items, error = null) {
  return withReceiptIds(
    { inboundSeqs: inboundSeqsOf(items), ...(error ? { error: safe(error) } : {}) },
    receiptIds(items),
  );
}

/**
 * The driver contract: one CLI's protocol, as the engine uses it. A driver is
 * made once per runtime by `create<Cli>Driver({ config, logger, host, timeouts })`
 * (drivers/<cli>.mjs), `timeouts` being `{ startTimeoutMs, controlTimeoutMs }`.
 *
 * @typedef {object} Driver
 * @property {string} id  catalog id
 * @property {string} policyVersion  part of the policy hash: a new one retires stored sessions
 * @property {(launch: {dir: string, authorityToken: string, systemPrompt: string}) =>
 *   {command: string, args: string[], env: object}} launch  synchronous; may write the files the
 *   command line points at under `dir`, which is this process's alone and removed with it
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
 *   signed in; any other rejection means the transcript is gone
 * @property {(settings: {model: string, effort: string}) => Promise<{model: string, effort: string}>} applySettings
 *   '' = leave as it is; resolves with what the CLI now runs. A setting the answer does not name
 *   could not be applied now: the engine asks for it again before the next turn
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
 * @typedef {{sessionId: string, model?: string, effort?: string, models?: object[]}} DriverSession
 *   what the session runs ('' or absent = unknown) and its catalogue (absent = as it was)
 *
 * @typedef {object} TurnHandle  made by the engine for one prompt; dead once its turn is over
 * @property {() => void} acknowledged  the CLI has the prompt in its transcript
 * @property {(outcome?: {error?: Error, refused?: boolean}) => void} ended  exactly once, and not
 *   while a steer may still be read or dropped. `refused`: turned away without running
 *
 * @typedef {object} SteerHandle
 * @property {() => void} taken  the CLI was seen to have the steer. Before `ended` for every steer
 *   it answered or read: one never seen taken is delivered again as the next turn
 * @property {(error: Error) => void} dropped  it will not read it, taken before or not
 *
 * `host` is `_host()` below: what happens inside a turn, for the activity log and `/status`, plus
 * `settingsChanged` and `fatal`.
 */

// The agent runtime contract (contract.mjs) over one CLI driver: everything
// that is the same for every coding-agent CLI. A driver speaks its CLI's
// protocol and says what happened through the handles and the `host` it is
// given; what follows from it is decided here, once: the queue, the live turn
// and its steers, the settings gate, session rotation, reconnect, stop, and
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
//   rotating      a replacement session is being prepared, or waits for its
//                 commit or cancel
//   reconnecting  the process exited; the next start is scheduled
//   stopped
// Only `idle` starts a turn and only `turn` steers. In every other phase but
// `stopped` an input waits in the queue.
export class SessionRuntime {
  // `createDriver({ config, logger, host, timeouts })` is one of
  // drivers/<cli>.mjs. `options` is the contract's, plus the test seams:
  // `spawn`, `terminateProcessTree` and the five timings.
  constructor(config, store, logger, options, createDriver) {
    this.config = config;
    this.logger = logger;
    this.callbacks = {
      onTurnSucceeded: options.onTurnSucceeded,
      onTurnFailed: options.onTurnFailed,
      onTurnAbandoned: options.onTurnAbandoned,
      // Null for a runtime staged for a switch: its coordinator says when the
      // switch is done.
      onAvailable: options.onAvailable ?? (() => {}),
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

    this.driver = createDriver({
      config,
      logger,
      host: this._host(),
      timeouts: {
        startTimeoutMs: this.processOptions.startTimeoutMs,
        controlTimeoutMs: this.controlTimeoutMs,
      },
    });
    this.definition = getRuntimeDefinition(this.driver.id);
    this.runtime = this.definition.id;
    this.trace = frameTrace(config.runtimeTraceFile, this.runtime, logger, () => this.ledger.authorityToken);
    this.capabilities = this.definition.capabilities;
    this.systemPrompt = assembleConversationPolicy(config, { logger });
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
      ?? config[`${this.runtime}Model`]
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
    // After an interrupt the queue is held, until the Core goes on with this
    // runtime or the session change it was held for has happened or is off.
    this.holding = false;
    this.turn = null;
    this.rotation = null;
    this.idleWaiters = [];
    this.backoffMs = this.reconnectBaseMs;
    this.reconnectTimer = null;
    this.stopping = null;
  }

  // ---- the contract: properties ----------------------------------------------

  get threadId() { return this.ledger.sessionId; }

  get resolvedModel() { return this.model || this.sessionModel; }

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
    if (this.queue.length === 0 && this._canSteer()) {
      this._steer(batch);
    } else if (this.holding) {
      // The Core goes on with this runtime after an interrupt. What it hands
      // in now is what the interrupt cut off, older than what was held.
      this.holding = false;
      this.queue.unshift(...batch);
    } else {
      this.queue.push(...batch);
    }
    this._advance();
    return { accepted: true, disposition: idle ? 'started' : 'enqueued' };
  }

  prepareInputContext() {
    return this.ledger.prepareCatchUp();
  }

  takeQueued() {
    return this.queue.splice(0);
  }

  setTurnNotice(text) {
    this.ledger.notice = text || null;
  }

  whenIdle() {
    if (!this.turnInProgress && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // ---- the contract: settings ------------------------------------------------

  // Desired state only. The gate applies it before the next turn starts; the
  // live turn keeps what it runs on.
  applySettings({ model = this.model, effort = this.effort } = {}) {
    this.model = model;
    this.effort = effort;
  }

  async listModels() {
    if (this._connected()) this.models = await this.driver.listModels() ?? this.models;
    return this.models;
  }

  // ---- connecting ------------------------------------------------------------

  async start() {
    this.ledger.adoptPublished();
    this.phase = 'connecting';
    try {
      await this._connect();
    } catch (error) {
      if (this.phase === 'connecting') this.phase = 'new';
      throw error;
    }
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
  // `fresh`: a new session, whatever the ledger holds (a rotation).
  async _connect({ fresh = false } = {}) {
    await this.ledger.prepareCatchUp();
    if (this.phase === 'stopped') throw new Error(`${this.runtime} stopped during startup`);
    const runtimeProcess = new RuntimeProcess({
      ...this.processOptions,
      runtime: this.runtime,
      logger: this.logger,
      cwd: this.config.workspace,
      onStdout: (chunk) => this.driver.receive(chunk),
      onExit: (exit) => this._processExited(exit),
    });
    this.process = runtimeProcess;
    this.driver.attach({ write: (text) => runtimeProcess.write(text), trace: this.trace });
    let opened;
    try {
      await runtimeProcess.start(
        (dir) => this.driver.launch({
          dir,
          authorityToken: this.ledger.authorityToken,
          systemPrompt: this.systemPrompt,
        }),
        async () => { opened = await this._handshake(runtimeProcess, fresh); },
      );
    } catch (error) {
      // Unless stop() has let this process go already.
      if (this.process === runtimeProcess) {
        this.process = null;
        this.driver.detach(new Error(`${this.runtime} connection lost`));
      }
      throw error;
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

  // The protocol start of one process: who the CLI is, its session, its
  // settings. The ledger is not touched: this start can still fail, and the
  // next one resumes what the ledger held before.
  async _handshake(runtimeProcess, fresh) {
    // A start that has failed (timed out, its child gone, stopped) goes no
    // further: the driver serves whichever process is attached now, maybe the
    // next start's, and this one's settings are not that one's.
    const current = (value) => {
      if (!runtimeProcess.starting) throw new Error(`${this.runtime} start abandoned`);
      return value;
    };
    const { version, steer } = current(await this.driver.connect());
    const params = {
      ...this._targetSettings(),
      systemPrompt: this.systemPrompt,
      authorityToken: this.ledger.authorityToken,
    };
    const resumeId = fresh ? null : this.ledger.sessionId;
    let session = resumeId ? current(await this._resume(runtimeProcess, resumeId, params)) : null;
    const resumed = session !== null;
    // The catch-up became owed just now (the transcript is gone, or empty), so
    // nothing has fetched its context. One owed before was prepared ahead of
    // the launch; a rotation's is the coordinator's.
    if (resumeId && (!resumed || session.empty) && !this.ledger.catchUpOwed) current(await this.ledger.prepareContext());
    session ??= current(await this.driver.open(params));

    // A new process knows nothing of what the last one was given.
    this.sessionModel = '';
    this.sessionEffort = '';
    this._settingsInForce(session);
    this.applied = { model: this.sessionModel, effort: this.sessionEffort };
    // start() resolves only when a prompt with the right model can be written.
    if (this._settingsPending()) await this._applyTarget();
    return { session, resumed, version, steer };
  }

  // Fallback 1. Null when the transcript is gone: a fresh session, with the
  // full catch-up, takes its place.
  async _resume(runtimeProcess, sessionId, params) {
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
      if (!runtimeProcess.starting || error.kind === 'auth') throw error;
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
    if (this.queue.length === 0) {
      this._resolveIdleWaiters();
      this._notify('onAvailable');
    } else if (!this.holding) {
      if (this._settingsPending()) this._gate();
      else this._openTurn(this.queue.splice(0));
    }
  }

  _resolveIdleWaiters() {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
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
  _reportTurn(items, error) {
    this.telemetry.turnCompleted(inboundSeqsOf(items), error);
    this._notify(error ? 'onTurnFailed' : 'onTurnSucceeded', outcomeOf(items, error));
  }

  // Inputs that never reached a turn.
  _failInputs(items, error) {
    if (items.length === 0) return;
    this.telemetry.inputsFailed(inboundSeqsOf(items), error);
    this._notify('onTurnFailed', outcomeOf(items, error));
  }

  // The ledger's prompt for `items`, or null with the items failed: the
  // catch-up they would carry cannot be composed (cognition.mjs).
  _compose(items, afterSeq) {
    try {
      return this.ledger.compose(items, afterSeq);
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
  // CLI's own default, which cannot be applied: the session keeps what it runs.
  _settingsPending() {
    const target = this._targetSettings();
    return (target.model !== '' && target.model !== this.applied.model)
      || (target.effort !== '' && target.effort !== this.applied.effort);
  }

  // A setting the driver's answer does not name was not applied (Copilot with
  // no model known to put an effort on): it is asked for again before the
  // next turn, and the session keeps what it runs meanwhile.
  async _applyTarget() {
    const target = this._targetSettings();
    const inForce = await this.driver.applySettings(target);
    this._settingsInForce(inForce);
    this.applied = {
      model: 'model' in inForce ? target.model : this.applied.model,
      effort: 'effort' in inForce ? target.effort : this.applied.effort,
    };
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
    this.applying = this._applyTarget().catch((error) => {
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
    // The effort is what the CLI said it runs once the gate applied it.
    this.telemetry.turnStarted(prompt, this.resolvedModel, this.sessionEffort);
    // A handle outlives its turn in the driver; a call on a dead one is ignored.
    this.driver.prompt(prompt.body, {
      acknowledged: () => { if (this.turn === turn) turn.acknowledged = true; },
      ended: (outcome = {}) => { if (this.turn === turn) this._endTurn(turn, outcome); },
    });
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
    const prompt = this._compose(items, throughSeqOf(promptsOf(turn)));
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
  // in their order, each with the notice its prompt had taken; they open the
  // next turn. Their part of the watermark goes with them.
  _requeue(steers) {
    for (const { prompt } of steers.toReversed()) {
      this.queue.unshift(...prompt.items);
      this.ledger.putBack(prompt);
    }
  }

  _endTurn(turn, { error = null, refused = false }) {
    // The engine alone names the ending: a turn it cancelled is cancelled,
    // whatever the CLI answered (OpenCode 1.19.5 answers end_turn to a cancel
    // that lands while it retries a provider error).
    const failure = turn.cancelling ? new Error(`${this.runtime} turn ended: cancelled`) : error;
    const prompts = [turn.prompt, ...turn.steers.filter((steer) => steer.taken).map((steer) => steer.prompt)];
    if (refused && !turn.acknowledged) {
      // Fallback 2. The CLI turned the turn away before it reached the
      // transcript: the catch-up and the notice are owed again, and the
      // watermark stays where it was. The inputs fail all the same.
      for (const prompt of prompts) this.ledger.putBack(prompt);
    } else {
      // Also for a failed turn: its input is in the transcript.
      this.ledger.accept(throughSeqOf(prompts));
    }
    // A steer never seen taken lost the race with the end of the turn.
    this._requeue(turn.steers.filter((steer) => !steer.taken));
    this.turn = null;
    this.phase = 'idle';
    // The callback runs before the queue drains, so a notice set inside it
    // lands on the next prompt.
    this._reportTurn(itemsOf(prompts), failure);
    this._advance();
  }

  cancelTurn() {
    if (this.phase !== 'turn' || this.capabilities.turnCancel === 'none') return false;
    this.turn.cancelling = true;
    // The turn ends through its own handle; this promise only says the same.
    this.driver.cancel().catch(() => {});
    return true;
  }

  async interruptTurn() {
    while (this.applying) await this.applying;
    if (this.phase !== 'turn') return;
    const abandoned = outcomeOf(itemsOf(promptsOf(this.turn)));
    this.turn = null;
    this.phase = 'settling';
    // A session change usually follows: what is queued must not start a turn
    // in the session that is about to be replaced.
    this.holding = true;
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
    this._resolveIdleWaiters();
  }

  // ---- session rotation ------------------------------------------------------

  // The process is replaced now, by one with a fresh session; nothing is
  // published or drained until the coordinator's compare-and-set commits.
  async prepareSession() {
    while (this.applying) await this.applying;
    if (!ROTATABLE_PHASES.has(this.phase)) {
      throw new Error(`${this.runtime} session rotation requires an idle runtime`);
    }
    clearTimeout(this.reconnectTimer);
    const previous = this.ledger.snapshot();
    this.phase = 'rotating';
    this.rotation = { previous, prepared: null };
    try {
      await this._dropProcess();
      await this._connect({ fresh: true });
    } catch (error) {
      if (this.phase === 'rotating') await this._restoreSession(previous);
      throw error;
    }
    this.rotation.prepared = Object.freeze({ id: this.ledger.sessionId, sessionReady: true });
    return this.rotation.prepared;
  }

  // After the store's compare-and-set, which has published the session.
  commitSession(prepared, { cognition, catchUp }) {
    if (this.rotation?.prepared !== prepared) {
      throw new Error(`prepared ${this.runtime} session is no longer current`);
    }
    this.rotation = null;
    this.ledger.adoptCognition(cognition, { catchUp });
    this.holding = false;
    // The prepared process may have died while it waited for this.
    if (this.process) this._enterIdle();
    else this._reconnect();
    return this.threadId;
  }

  // With nothing prepared (a switch or a /new replacement failed elsewhere),
  // the session change is off all the same: what an interrupt held runs here.
  async cancelSession() {
    if (this.phase === 'rotating') {
      await this._restoreSession(this.rotation.previous);
    } else if (this.holding) {
      this.holding = false;
      this._advance();
    }
  }

  // Fallback 8. The session from before the rotation is served again, and
  // with the session change off, what an interrupt held runs in it.
  async _restoreSession(previous) {
    this.phase = 'connecting';
    this.rotation = null;
    this.holding = false;
    await this._dropProcess();
    this.ledger.restore(previous);
    try {
      await this._connect();
    } catch (error) {
      if (this.phase !== 'connecting') return;
      this.logger.warn(`${this.runtime}_session_restore_failed`, { error: safe(error) });
      this._connectionLost();
      return;
    }
    // A reload that had to open a new session opened one nobody has published.
    if (this.ledger.sessionId !== previous.sessionId) this.ledger.publish();
    this._enterIdle();
  }

  // ---- losing the process ----------------------------------------------------

  // Fallback 6. A process the engine had not let go is gone.
  _processExited({ code, signal, error }) {
    this.process = null;
    this.driver.detach(new Error(`${this.runtime} connection lost`));
    this.logger.warn(`${this.runtime}_disconnected`, { code, signal, error: error ? safe(error) : undefined });
    const turn = this.turn;
    this.turn = null;
    // Mid-turn, whether the transcript took the input cannot be known: that
    // session is never resumed, and a fresh one reads the journal again. An
    // idle session is resumed as it is.
    if (turn && this.ledger.published) this.ledger.loseSession();
    // A rotation stays its owner's: commit reconnects into the prepared
    // session, cancel reopens the previous one.
    if (this.phase !== 'rotating') this._connectionLost();
    if (turn) {
      this._reportTurn(itemsOf(promptsOf(turn)),
        error ?? new Error(`${this.runtime} connection lost (code ${code}, signal ${signal})`));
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
    this._resolveIdleWaiters();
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
      this.ledger.publish();
      this._enterIdle();
    }, this.backoffMs);
  }

  // The engine lets its process go: the driver's pending work is rejected and
  // the child's tree is terminated.
  async _dropProcess() {
    const runtimeProcess = this.process;
    if (!runtimeProcess) return;
    this.process = null;
    this.driver.detach(new Error(`${this.runtime} process replaced`));
    await runtimeProcess.terminate();
  }

  // ---- stop ------------------------------------------------------------------

  async stop() {
    this.stopping ??= this._stop();
    await this.stopping;
  }

  _stop() {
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
    if (turn) {
      this._reportTurn(itemsOf(promptsOf(turn)), new Error(`${this.runtime} stopped during an active turn`));
      // Whether the transcript took the turn's input cannot be known: the
      // next start opens a fresh session behind a catch-up.
      this.ledger.markUnresumable();
    }
    this._resolveIdleWaiters();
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
      // ({ id, name, title, input }): once, when the call has its input.
      toolCalled: inTurn((tool) => this.telemetry.toolCalled(tool)),
      // ({ id, failed, output }): `output` is the error of a failed call.
      toolEnded: inTurn((tool) => this.telemetry.toolEnded(tool)),
      // ({ inputTokens, outputTokens, reasoningTokens, contextWindow }): the
      // turn's counts so far; the driver does any summing.
      usage: inTurn((counts) => this.telemetry.usage(counts)),
      // (method): the driver declined a request for a person's decision.
      interactionDeclined: (method) => this.telemetry.interactionDeclined(method),
      // ({ model, effort, models }): the CLI changed what it runs, by itself;
      // only what changed is named.
      settingsChanged: (settings) => this._settingsInForce(settings),
      // Fallback 7. What the child sends cannot be read (a frame over the
      // bound): it is killed, and fallback 6 follows with this error.
      fatal: (error) => this.process.kill(error),
    };
  }
}
