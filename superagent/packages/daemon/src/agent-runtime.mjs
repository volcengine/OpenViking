// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { cognitionHistoryPrefix } from './cognition.mjs';
import { adoptHostDshConfig } from './dsh-host-config.mjs';
import { createRuntimeFactories } from './runtime-factory.mjs';
import { metadataTag, receiptIds, withReceiptIds } from './runtime-input.mjs';
import { docCommentNotice } from './conversation-policy.mjs';
import { DOC_COMMENT_CONVERSATION } from './lark-doc-comments.mjs';
import {
  DEFAULT_RUNTIME_ID,
  MODEL_ERROR_KINDS,
  RUNTIME_IDS,
  assertModelId,
  canonicalRuntimeModel,
  classifyModelError,
  getRuntimeDefinition,
  isDirectRuntimeAlias,
  parseRuntimeModelSelector,
  resolveRuntimeModelTarget,
  staticModelEntries,
  supportedModelEfforts,
  compatibleModelEffort,
  currentModelEntry,
} from './runtime-catalog.mjs';

// Loop breaker (breakLoop): how long a cancelled turn may take to end before
// its session is replaced, and the window in which a second stop in the same
// session replaces it instead of cancelling in place again.
const LOOP_CANCEL_GRACE_MS = 30_000;
const LOOP_RESET_WINDOW_MS = 10 * 60_000;

// A batch with a document comment carries the rules for answering one, as a
// daemon notice after its last comment. Other inputs never get them.
function withDocCommentRules(items, config) {
  const last = items.findLastIndex((item) => item?.chatType === DOC_COMMENT_CONVERSATION);
  if (last < 0) return items;
  return items.map((item, index) => (index === last ? { ...item, text: `${item.text}\n${docCommentNotice(config)}` } : item));
}

// Whether a manifest model selector names an actual model. Setup writes the bare
// runtime alias (`"model": "dsh"`), which only names the runtime and leaves the
// route to the runtime's own default; a selector that names a model keeps the
// caller in charge of which model runs, so nothing may replace it.
function selectorNamesModel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  const selector = parseRuntimeModelSelector(raw);
  if (selector.qualified) return Boolean(selector.model);
  return !isDirectRuntimeAlias(raw);
}

const CONFIGURED_MODEL_KEY = 'configured_model';
const LEGACY_DSH_CONFIGURED_MODEL_KEY = 'dsh_configured_model';

function normalizeConfiguredSelector(value) {
  if (!selectorNamesModel(value)) return '';
  const target = resolveRuntimeModelTarget(String(value).trim());
  return target.model ? `${target.runtime}:${target.model}` : '';
}

function readStoredConfiguredModel(store) {
  const storedRaw = store.getSetting?.(CONFIGURED_MODEL_KEY);
  const raw = storedRaw !== null && storedRaw !== undefined
    ? storedRaw
    : (store.getSetting?.(LEGACY_DSH_CONFIGURED_MODEL_KEY) ?? '');
  return {
    storedRaw,
    raw,
    normalized: normalizeConfiguredSelector(raw),
  };
}

// The provider route a model id is on. The first slash splits it: a route name
// cannot contain one while a model id may (dsh's `openrouter/deepseek/deepseek-chat`).
function routeOf(model) {
  const id = String(model ?? '');
  const slash = id.indexOf('/');
  return slash < 0 ? '' : id.slice(0, slash);
}

export class AgentRuntime {
  constructor(config, store, logger, options = {}) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.onTurnFailed = options.onTurnFailed ?? null;
    this.onTurnSucceeded = options.onTurnSucceeded ?? null;
    this.onTurnAbandoned = options.onTurnAbandoned ?? null;
    // The end of a turn the loop breaker stopped, however the transport saw it.
    this.onTurnStopped = options.onTurnStopped ?? null;
    this.onAvailable = options.onAvailable ?? null;
    this.onAuthorityChanged = options.onAuthorityChanged ?? null;
    this.onContextCompacted = options.onContextCompacted ?? null;
    this.onRuntimeSelected = options.onRuntimeSelected ?? null;
    this.persistRuntimePreference = options.persistRuntimePreference ?? null;
    // Rereads the soul before an explicit session reset or runtime switch.
    this.refreshPolicy = options.refreshPolicy ?? null;
    this.recordActivity = options.recordActivity ?? null;
    // Which inputs a /runtime switch cut off go on, as what: ({ inboundSeqs,
    // from, to, failed }) => { items, notice } | null (DecisionPolicy).
    this.resumeInterrupted = options.resumeInterrupted ?? null;
    this.clock = options.clock ?? (() => Date.now());
    this.loopCancelGraceMs = options.loopCancelGraceMs ?? LOOP_CANCEL_GRACE_MS;
    this.loopResetWindowMs = options.loopResetWindowMs ?? LOOP_RESET_WINDOW_MS;
    // The loop stop in flight, and the sessions lately stopped in place.
    this.loopBreak = null;
    this.loopStops = [];
    // What the interrupt of the transition in flight made its backend let go
    // of (_interrupt).
    this.cut = null;
    this.factories = createRuntimeFactories(config, store, logger, options);
    this.backend = null;
    this.stagedBackend = null;
    this.runtime = DEFAULT_RUNTIME_ID;
    this.switching = false;
    this.transitioning = false;
    this.pendingTransitions = 0;
    this.admissionHolds = new Set();
    this.stopController = new AbortController();
    this.transitionBarrier = Promise.resolve();
    this.stopping = false;
    this.revision = 0;
    this.cachedModels = [];
    this.idleWaiters = [];
    // One daemon line the model has to read with its next inputs (a turn the
    // loop breaker stopped, a /runtime switch that cut work off). It goes in
    // as the first item of the next batch a backend accepts.
    this.notice = null;
  }

  hasTurnInput(seq) {
    return !this.stopping && !this.switching && !this.transitioning && this.backend?.hasTurnInput(seq) === true;
  }

  get threadId() { return this.backend?.threadId ?? null; }
  get capabilities() { return this.backend?.capabilities ?? getRuntimeDefinition(this.runtime)?.capabilities; }
  // `null` is a real value now: it means the model has no effort override. Only
  // an absent one falls back to the transport default.
  get effort() {
    const effort = this.backend?.effort;
    return effort === undefined ? 'medium' : effort;
  }
  get model() {
    const model = this.backend?.model ?? '';
    return model || getRuntimeDefinition(this.runtime)?.canonicalDefault || '';
  }
  get state() {
    const state = this.backend?.state ?? { connected: false, activeTurn: 0, queued: 0 };
    return { ...state, connected: state.connected && this.pendingTransitions === 0 && this.admissionHolds.size === 0 };
  }
  get turnInProgress() { return this.pendingTransitions > 0 || Boolean(this.backend?.turnInProgress); }
  get workStatus() {
    const working = this.pendingTransitions > 0 || Boolean(this.backend?.modelWorking);
    return {
      working,
      // A turn may pause for tools and resume sampling several times. Keep the
      // user-facing clock anchored to the root turn instead of resetting it for
      // every reasoning/message item.
      startedAtMs: working ? (this.backend?.turnStartedAtMs ?? null) : null,
      connected: Boolean(this.state.connected),
      queued: this.state.queued ?? 0,
      switching: this.pendingTransitions > 0,
    };
  }

  // `source.backend` is the runtime these options end up in, so a turn end
  // says which backend it came from (a retiring one, during a switch).
  _backendOptions(overrides = {}, source = {}) {
    const cognition = this.store.getCognitionState();
    return {
      onTurnFailed: (info) => this._turnEnded('failed', info, source.backend),
      onTurnSucceeded: (info) => this._turnEnded('succeeded', info, source.backend),
      onTurnAbandoned: (info) => this._turnEnded('abandoned', info, source.backend),
      onAvailable: () => this._backendAvailable(source.backend),
      onContextCompacted: () => {
        if (source.backend === this.backend) this.onContextCompacted?.();
      },
      authorityToken: cognition.authorityToken,
      cognitionEpoch: cognition.epoch,
      ...overrides,
    };
  }

  _instantiate(runtime, overrides = {}, config = this.config) {
    const source = {};
    source.backend = this.factories[runtime](this._backendOptions(overrides, source), config);
    return source.backend;
  }

  // An empty instance DSH home takes the owner's `~/.dsh` model setup before DSH
  // starts there. Its default model becomes the instance's, unless the caller or
  // the manifest names one. A failed copy never blocks the start.
  _adoptHostDshConfig(runtime, keepModel) {
    if (runtime !== 'dsh') return;
    try {
      const adopted = adoptHostDshConfig(this.config);
      if (!adopted) return;
      const { model, effort, providers } = adopted;
      if (model && !keepModel) this.store.setRuntimeSettings(runtime, { model, effort: effort || undefined });
      this.logger.info('dsh_host_config_adopted', { providers: providers.join(', '), model });
    } catch (error) {
      this.logger.warn('dsh_host_config_adopt_failed', { error: error.message });
    }
  }

  _authorityChanged(cognition) {
    this.revision += 1;
    try {
      this.onAuthorityChanged?.({
        runtime: cognition.runtime,
        epoch: cognition.epoch,
        authorityToken: cognition.authorityToken,
      });
    } catch (error) {
      // The Store commit is the linearization point. A notification consumer
      // cannot roll it back or make the caller retry an already-applied switch.
      this.logger.warn('runtime_authority_notification_failed', { error: error.message });
    }
  }

  async start() {
    this.stopping = false;
    this.stopController = new AbortController();
    let cognition = this.store.getCognitionState();
    const persistedRuntime = RUNTIME_IDS.includes(cognition.runtime)
      ? cognition.runtime
      : DEFAULT_RUNTIME_ID;
    const initialSelector = String(this.config.initialModel || '').trim();
    const configuredSelector = this.config.primaryRuntime
      && resolveRuntimeModelTarget(initialSelector).runtime !== this.config.primaryRuntime
      ? `${this.config.primaryRuntime}:` : initialSelector || (this.config.primaryRuntime ? `${this.config.primaryRuntime}:` : '');
    const freshTarget = resolveRuntimeModelTarget(configuredSelector);
    // Apply an explicitly changed configured model once for any runtime, after
    // setup/console or the manifest saved it. Ordinary restarts keep later
    // /model choices from SQLite.
    const {
      storedRaw: storedConfiguredRaw,
      raw: previousConfiguredRaw,
      normalized: previousConfiguredModel,
    } = readStoredConfiguredModel(this.store);
    const explicitConfiguredModel = selectorNamesModel(configuredSelector);
    const normalizedConfiguredModel = explicitConfiguredModel
      ? normalizeConfiguredSelector(configuredSelector)
      : '';
    const freshCognition = this.store.hasCognitionRuntime?.() === false;
    // An existing instance with no record yet (the first start after upgrading,
    // or DSH set up by `ovsa setup`, which never wrote dsh_configured_model)
    // cannot tell an edited manifest from an unchanged one. A model the runtime
    // already has stays and the selector is only recorded: re-applying the
    // manifest would undo a /model choice, or bring back a model the owner left
    // because it stopped serving. A runtime with no stored model, or a changed
    // runtime, still takes the configured one.
    const baselineOnly = explicitConfiguredModel && !freshCognition
      && storedConfiguredRaw == null && !previousConfiguredRaw
      && freshTarget.runtime === persistedRuntime
      && Boolean(this.store.getSetting?.(`${freshTarget.runtime}_model`));
    const changedConfiguredModel = Boolean(normalizedConfiguredModel)
      && previousConfiguredModel !== normalizedConfiguredModel
      && !baselineOnly;
    const commitConfiguredModel = () => {
      if (changedConfiguredModel) {
        const write = () => {
          this.store.setSetting?.(`${freshTarget.runtime}_model`, freshTarget.model);
          this.store.setSetting?.(CONFIGURED_MODEL_KEY, normalizedConfiguredModel);
        };
        if (this.store.transaction) this.store.transaction(write);
        else write();
      } else if (explicitConfiguredModel && storedConfiguredRaw == null && (previousConfiguredRaw || baselineOnly)) {
        this.store.setSetting?.(CONFIGURED_MODEL_KEY, normalizedConfiguredModel);
      } else if (!explicitConfiguredModel && previousConfiguredRaw) {
        this.store.setSetting?.(CONFIGURED_MODEL_KEY, '');
      }
    };
    this.runtime = freshCognition ? freshTarget.runtime : persistedRuntime;
    // A daemon generation must never inherit the previous process's authority.
    // If that process crashed with a detached MCP sidecar still alive, rotating
    // the token here fences it before the replacement backend starts.
    cognition = this.store.initializeCognition(this.runtime, randomUUID());
    if (!freshCognition && configuredSelector && freshTarget.runtime !== persistedRuntime) {
      // Setup has changed the desired runtime since SQLite last committed one.
      // Reuse the same staged handoff as /runtime. There is no old backend in
      // this daemon generation, and the fresh token above has already fenced a
      // sidecar that may have survived the previous process.
      await this._selectRuntime(freshTarget.runtime, changedConfiguredModel ? freshTarget.model : undefined, { persistPreference: false });
      commitConfiguredModel();
      return;
    }
    this._adoptHostDshConfig(this.runtime, explicitConfiguredModel);
    this.backend = this._instantiate(this.runtime, {
      // A manifest that names only the runtime (`"model": "dsh"`) leaves the
      // route to that runtime's own default, so startup may adopt a servable one
      // when the default serves nothing. A manifest that names a model keeps it:
      // start then fails loudly instead of running something else.
      allowModelFallback: !explicitConfiguredModel,
      ...(freshCognition ? { initialModel: freshTarget.model } : {}),
      ...(changedConfiguredModel ? { model: freshTarget.model } : {}),
    });
    await this.backend.start();
    commitConfiguredModel();
    this._authorityChanged(cognition);
  }

  // Idle: no turn is live and the runtime holds no input. Derived from the
  // runtime's state, and looked at again whenever that can have changed: a
  // turn end, onAvailable, an interrupt, a replaced backend. stop() lets
  // every waiter go.
  whenIdle() {
    if (this._idle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  _idle() {
    const backend = this.backend;
    return !backend || (!backend.turnInProgress && backend.state.queued === 0);
  }

  _settleIdle() {
    if (!this.stopping && !this._idle()) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  // A staged backend is not the one inputs go to yet: nobody is told.
  _backendAvailable(backend) {
    if (backend !== this.backend) return;
    this._settleIdle();
    this.onAvailable?.();
  }

  submit(items, { admission = 'enqueue' } = {}) {
    if (this.stopping) return { accepted: false, reason: 'stopping' };
    if (this.admissionHolds.size > 0) return { accepted: false, reason: 'switching' };
    if (this.pendingTransitions > 0) return { accepted: false, reason: 'switching' };
    if (!this.backend) return { accepted: false, reason: 'not-started' };
    return this._deliver(items, { admission });
  }

  // The admission checks are submit()'s; a transition that hands inputs on
  // (a switch resuming what it cut off) delivers while admission is closed.
  _deliver(items, { admission = 'enqueue' } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      return { accepted: false, reason: 'empty-batch' };
    }
    return this._send(withDocCommentRules(items, this.config), { admission });
  }

  // Behind the pending notice, if there is one.
  _send(items, { admission = 'enqueue' } = {}) {
    const notice = this.notice;
    const result = this.backend.submit(notice ? [{ text: notice, seq: null }, ...items] : items, { admission });
    if (notice && result?.accepted === true) this.notice = null;
    return result;
  }

  // Ends whatever the backend is doing, now: a transition never waits for a
  // turn. The backend lets go of every input it holds. Its live turn ends as
  // abandoned, which _turnEnded treats as the transition asks (`resume`: a
  // /runtime switch that hands the work on); the inputs no turn had started
  // come back as they were, in `unstarted`, for _goOn.
  async _interrupt({ resume = false } = {}) {
    const inboundSeqs = new Set();
    const cut = {
      backend: this.backend,
      resume,
      inboundSeqs,
      unstarted: [],
      add(info) {
        for (const seq of info?.inboundSeqs ?? []) if (seq !== null && seq !== undefined) inboundSeqs.add(seq);
      },
    };
    this.cut = cut;
    await this.backend?.interruptTurn();
    this._settleIdle();
    return cut;
  }

  // Keep new ingress in its caller-owned queue while a timed failback drains
  // already accepted work. Releasing one hold never releases another owner.
  holdAdmission() {
    const token = Symbol('runtime-admission');
    this.admissionHolds.add(token);
    return () => {
      if (!this.admissionHolds.delete(token)) return;
      if (!this.stopping && this.admissionHolds.size === 0 && this.pendingTransitions === 0) {
        try { this.onAvailable?.(); } catch (error) {
          this.logger.warn('runtime_available_notification_failed', { error: error.message });
        }
      }
    };
  }

  async _waitForIdle() {
    const signal = this.stopController.signal;
    if (signal.aborted) throw new Error('agent runtime is stopping');
    let onStop;
    const stopped = new Promise((resolve, reject) => {
      onStop = () => reject(new Error('agent runtime stopped during idle wait'));
      signal.addEventListener('abort', onStop, { once: true });
    });
    try { await Promise.race([this.whenIdle(), stopped]); }
    finally { signal.removeEventListener('abort', onStop); }
  }

  // Every transport's turn end passes here. The turn a loop stop ended goes
  // to onTurnStopped whatever the transport saw (a cancelled prompt reports as
  // failed on some, a replaced session as abandoned): nobody is told it
  // failed, and what it held is recovered there.
  _turnEnded(kind, info, from = null) {
    // After the runtime's own bookkeeping for this end: it may start the next
    // turn from its queue right behind the callback.
    queueMicrotask(() => this._settleIdle());
    if (info?.unstarted) {
      // Never in a turn: not an end of one. The transition hands them on.
      if (this.cut?.backend === from) this.cut.unstarted.push(...info.items);
      else this.onTurnAbandoned?.(info);
      return;
    }
    if (this.loopBreak) {
      this._stopEnded(kind, info);
      return;
    }
    // A turn of the backend a /runtime switch is retiring ends because of the
    // switch, not because the work failed: what it held goes on in the runtime
    // that stays (_resumeCut), and nobody gets a failure notice for it.
    if (this.cut?.resume && from === this.cut.backend && kind !== 'succeeded') {
      this.cut.add(info);
      kind = 'abandoned';
    }
    // A failed turn may have died on the model rather than on the work. Record
    // which, so whoever reads the failure can tell an unknown model from a
    // rejected key or a gateway outage instead of parsing prose.
    // The runtime's own account of the model request (info.failure: status and
    // code) decides; a failure without one has only its error to go by.
    if (kind === 'failed' && info?.error) {
      const classified = classifyModelError(info.failure
        ? { message: String(info.error?.message ?? info.error), ...info.failure } : info.error);
      if (classified.kind) {
        info.modelError = classified;
        this.logger.warn('runtime_model_error', {
          runtime: this.runtime, phase: 'turn', kind: classified.kind,
          status: classified.status || undefined, code: classified.code || undefined,
        });
      }
    }
    const callback = kind === 'failed' ? this.onTurnFailed
      : kind === 'succeeded' ? this.onTurnSucceeded : this.onTurnAbandoned;
    callback?.(info);
  }

  // Loop breaker, asked for by ActionService when the model keeps redoing a
  // decision already made: such a turn never ends and holds every later
  // input. Stop it in place: the transport cancels the live turn, which then
  // ends as a normal turn in the same session (its inputs settled, the queue
  // drained, a notice in front of the next prompt). A session already stopped
  // within loopResetWindowMs, a transport that cannot cancel in place, or a
  // cancel that has not ended the turn after loopCancelGraceMs gets a fresh
  // session that keeps the recent history instead.
  breakLoop({ tool = null, decisionSeq = null, count = 0 } = {}) {
    const details = { runtime: this.runtime, tool, decisionSeq, count };
    const busy = this.stopping ? 'stopping' : this.loopBreak ? 'stop-in-flight'
      : this.pendingTransitions > 0 ? 'transition' : !this.backend?.turnInProgress ? 'no-turn' : null;
    if (busy) {
      this.logger.info('turn_loop_stop_skipped', { ...details, reason: busy });
      return { action: 'skipped', reason: busy };
    }
    const now = this.clock();
    this.loopStops = this.loopStops.filter((entry) => now - entry.atMs < this.loopResetWindowMs);
    const sessionId = this.threadId;
    const repeated = this.loopStops.some((entry) => entry.sessionId === sessionId);
    const stop = { ...details, sessionId, startedAtMs: now, action: 'cancel', timer: null };
    this.loopBreak = stop;
    this.logger.warn('turn_loop_detected', { ...details, repeated });
    if (!repeated) {
      let cancelled = false;
      try { cancelled = this.backend.cancelTurn(); } catch (error) {
        this.logger.warn('turn_cancel_failed', { runtime: this.runtime, error: error.message });
      }
      if (cancelled) {
        stop.timer = setTimeout(() => this._loopCancelExpired(stop), this.loopCancelGraceMs);
        stop.timer.unref?.();
        return { action: 'cancel' };
      }
    }
    stop.action = 'new-session';
    void this._replaceLoopingSession(stop);
    return { action: 'new-session' };
  }

  _loopCancelExpired(stop) {
    if (this.loopBreak !== stop) return;
    // Ended without telling (no inputs to report): nothing is left to replace.
    if (!this.backend?.turnInProgress) {
      this._stopEnded('ended', { inboundSeqs: [] });
      return;
    }
    stop.cancelTimedOut = true;
    stop.action = 'new-session';
    void this._replaceLoopingSession(stop);
  }

  async _replaceLoopingSession(stop) {
    try {
      const result = await this.transition({ kind: 'loop-reset', expectedRuntime: stop.runtime, stop });
      if (result?.ok === false) this.logger.info('turn_loop_reset_skipped', { runtime: this.runtime, reason: result.reason });
    } catch (error) {
      this.logger.warn('turn_loop_reset_failed', { runtime: this.runtime, error: error.message });
    } finally {
      // Not replaced (another transition won, or it failed): release the stop
      // so a turn that still repeats itself can be stopped again.
      if (this.loopBreak === stop) {
        clearTimeout(stop.timer);
        this.loopBreak = null;
        this._notifyStopped({ inboundSeqs: [] });
      }
    }
  }

  // Every way a loop stop ends comes here, so the daemon always resets its
  // repeat counts: a stop ended without a transport callback (an interrupted
  // turn with no seq or receipt to report) would otherwise leave them armed
  // and blind to the next loop.
  _stopEnded(endedAs, info) {
    this._endLoopBreak(endedAs);
    this._notifyStopped(info);
  }

  _notifyStopped(info) {
    (this.onTurnStopped ?? this.onTurnSucceeded)?.(info);
  }

  _endLoopBreak(endedAs) {
    const stop = this.loopBreak;
    this.loopBreak = null;
    clearTimeout(stop.timer);
    const now = this.clock();
    if (stop.action === 'cancel') this.loopStops.push({ sessionId: stop.sessionId, atMs: now });
    this.notice = this._loopNotice(stop);
    // Cancelled in place, the runtime opens its next turn from the inputs it
    // holds as soon as this callback returns: the notice joins that turn.
    if (stop.action === 'cancel' && this.backend?.state.queued > 0
      && this.backend.submit([{ text: this.notice, seq: null }]).accepted === true) this.notice = null;
    const fields = {
      runtime: stop.runtime, action: stop.action, endedAs, tool: stop.tool, decisionSeq: stop.decisionSeq,
      count: stop.count, durationMs: now - stop.startedAtMs, ...(stop.cancelTimedOut ? { cancelTimedOut: true } : {}),
    };
    this.logger.warn('turn_loop_stopped', fields);
    try {
      this.recordActivity?.('agent.loop_stopped', {
        inboundSeq: stop.decisionSeq ?? undefined,
        status: stop.action === 'cancel' ? 'CANCELLED' : 'NEW_SESSION',
        summary: `${stop.tool} repeated ${stop.count} times without effect; turn ${stop.action === 'cancel' ? 'cancelled in place' : 'ended in a new session'}`,
        metadata: fields,
      });
    } catch (error) {
      this.logger.warn('activity_persist_failed', { kind: 'agent.loop_stopped', error: error.message });
    }
  }

  // Says the input is done only when the ledger has its decision (a repeated
  // timer, or a runtime without the Core tools, records none).
  _loopNotice(stop) {
    let row = null;
    let decided = false;
    try {
      row = stop.decisionSeq == null ? null : this.store.inboundBySeq?.(stop.decisionSeq);
      decided = Boolean(row && this.store.decisionOutcome?.(row.seq));
    } catch {}
    const target = row?.eventId ? ` for event=${metadataTag(row.eventId)}` : '';
    return `[daemon notice] The daemon stopped your previous turn: it called ${stop.tool}${target} ${stop.count} times`
      + ' after that call had nothing left to change.'
      + (decided ? ' That input already has its decision; take no further action on it.' : ' Do not repeat that call.')
      + `${stop.action === 'new-session' ? ' You are now in a new session; what came before is in the history above.' : ''}`
      + ' Go on with the other inputs of this turn.';
  }

  async _listModels() {
    const backend = this.backend;
    const current = await backend?.listModels() ?? [];
    if (backend !== this.backend) return this.cachedModels;
    const models = current.length ? current : this.cachedModels.length ? this.cachedModels
      : getRuntimeDefinition(this.runtime)?.capabilities.modelCatalog === 'static'
        ? staticModelEntries(this.runtime) : [];
    const seen = new Set();
    this.cachedModels = models.filter((model) => {
      if (!model?.id || seen.has(model.id)) return false;
      seen.add(model.id);
      return true;
    });
    return this.cachedModels;
  }

  snapshot({ catalog = 'cached' } = {}) {
    if (!['cached', 'refresh'].includes(catalog)) {
      throw new TypeError(`unsupported catalog mode: ${catalog}`);
    }
    if (catalog === 'refresh') {
      return this._listModels().then((models) => this._snapshot(models));
    }
    return this._snapshot(this.cachedModels);
  }

  _snapshot(models) {
    const state = this.state;
    const work = this.workStatus;
    const snapshot = {
      revision: this.revision,
      phase: this.stopping ? 'stopping' : this.pendingTransitions > 0 ? 'switching' : work.working ? 'working' : 'ready',
      runtime: this.runtime,
      session: Object.freeze({ id: this.threadId, connected: state.connected }),
      model: this.model,
      resolvedModel: this.backend?.resolvedModel ?? '',
      effort: this.effort,
      capabilities: this.capabilities,
      queued: state.queued ?? 0,
      work: Object.freeze({
        ...work,
        turnInProgress: this.pendingTransitions > 0 || Boolean(this.backend?.turnInProgress),
      }),
      models: Object.freeze(models.map((entry) => Object.freeze({
        ...entry,
        efforts: Object.freeze([...(entry.efforts ?? [])]),
      }))),
    };
    return Object.freeze(snapshot);
  }

  transition(request) {
    this.pendingTransitions += 1;
    const run = this.transitionBarrier.then(() => this._runTransition(request));
    const settled = run.finally(() => {
      this.pendingTransitions -= 1;
      if (this.pendingTransitions === 0) {
        try { this.onAvailable?.(); } catch (error) {
          this.logger.warn('runtime_available_notification_failed', { error: error.message });
        }
      }
    });
    this.transitionBarrier = settled.catch(() => {});
    return settled;
  }

  async _runTransition(request) {
    if (!request || typeof request !== 'object') throw new TypeError('transition request is required');
    if (this.stopping) throw new Error('agent runtime is stopping');
    if (Number.isSafeInteger(request.expectedRevision) && request.expectedRevision !== this.revision) {
      return {
        ok: false,
        kind: request.kind,
        reason: 'stale-snapshot',
        runtime: this.runtime,
        revision: this.revision,
      };
    }
    if (request.expectedRuntime && request.expectedRuntime !== this.runtime) {
      return {
        ok: false,
        kind: request.kind,
        reason: 'runtime-changed',
        runtime: this.runtime,
        revision: this.revision,
      };
    }
    if (request.kind === 'loop-reset' && (!request.stop || this.loopBreak !== request.stop)) {
      // Another transition already ended that turn (/new, /runtime).
      return { ok: false, kind: request.kind, reason: 'stale-loop-stop', runtime: this.runtime, revision: this.revision };
    }
    this.transitioning = true;
    this.revision += 1;
    try {
      if (request.kind === 'loop-reset') {
        const cut = await this._interrupt();
        try {
          // A transport with no inputs to report on abandon ends the stop here,
          // still before the new session is given anything.
          if (this.loopBreak === request.stop) this._stopEnded('abandoned', { inboundSeqs: [] });
          if (this.stopping) throw new Error('agent runtime stopped during session transition');
          const threadId = await this._replaceSession({ catchUp: true });
          return { ok: true, kind: request.kind, runtime: this.runtime, threadId };
        } finally {
          await this._goOn(cut);
        }
      }
      if (request.kind === 'new-session') {
        const cut = await this._interrupt();
        try {
          const config = { ...this.config };
          await this.refreshPolicy?.(config, { keepLastOnError: true });
          if (this.stopping) throw new Error('agent runtime stopped during session transition');
          const threadId = await this._replaceSession({ config, catchUp: false });
          // A notice still waiting was about the session /new has just closed.
          this.notice = null;
          return { ok: true, kind: request.kind, runtime: this.runtime, threadId };
        } finally {
          await this._goOn(cut);
        }
      }
      if (request.kind === 'reload-soul') {
        // The soul changed under a running instance (onboarding wrote the Q&A
        // subject into it). Only an idle runtime takes it, checked before
        // anything is awaited: a live turn would lose its authority while the
        // session is replaced, so the caller waits (whenIdle) and asks again
        // on `busy`. From here admission stays closed. A soul that reads the
        // same changes nothing; another one takes a new session that goes on
        // with the conversation, like the loop breaker's reset.
        if (!this._idle()) return { ok: false, kind: request.kind, reason: 'busy', runtime: this.runtime };
        const config = { ...this.config };
        await this.refreshPolicy?.(config, { keepLastOnError: true });
        if (this.stopping) throw new Error('agent runtime stopped during session transition');
        if (config.soulText === this.config.soulText && config.soulUri === this.config.soulUri) {
          return { ok: true, kind: request.kind, runtime: this.runtime, unchanged: true };
        }
        const threadId = await this._replaceSession({ config, catchUp: true });
        return { ok: true, kind: request.kind, runtime: this.runtime, threadId };
      }
      if (request.kind === 'select-model') {
        const result = await this._selectModel(request.selector);
        return { ok: true, kind: request.kind, ...result };
      }
      if (request.kind === 'select-runtime') {
        if (getRuntimeDefinition(request.runtime)?.id !== this.runtime) await this.refreshPolicy?.(this.config);
        // Admission is closed synchronously by transition(), before waiting.
        // Unlike manual switches, failback must never interrupt accepted work.
        if (request.whenIdle) await this._waitForIdle();
        if (request.expectedRuntime && request.expectedRuntime !== this.runtime) {
          return { ok: false, kind: request.kind, reason: 'runtime-changed' };
        }
        const result = await this._selectRuntime(request.runtime, request.model, {
          persistPreference: request.persistPreference !== false,
          resumeInterrupted: request.resumeInterrupted === true,
          allowModelFallback: request.allowModelFallback === true,
        });
        if (request.persistPreference !== false && result.ok !== false) this.onRuntimeSelected?.(this.runtime);
        return { ok: true, kind: request.kind, ...result };
      }
      if (request.kind === 'select-effort') {
        const definition = getRuntimeDefinition(this.runtime);
        const effortControl = definition?.capabilities.effortControl;
        if (effortControl !== 'selectable') {
          return {
            ok: false,
            kind: request.kind,
            reason: 'unsupported-effort-control',
          };
        }
        const models = await this._listModels();
        if (this.stopping) throw new Error('agent runtime stopped during effort transition');
        if (!supportedModelEfforts(this._snapshot(models)).includes(request.effort)) {
          return { ok: false, kind: request.kind, reason: 'unsupported-effort' };
        }
        const unchanged = this.backend.effort === request.effort;
        // Each backend applies the setting at its next turn boundary. Changing
        // reasoning depth must not interrupt work or retire its native context.
        if (!unchanged) {
          this.store.setSetting(`${this.runtime}_effort`, request.effort);
          this.backend.applySettings({ effort: request.effort });
        }
        return { ok: true, kind: request.kind, runtime: this.runtime, effort: request.effort, unchanged };
      }
      throw new TypeError(`unsupported transition: ${request.kind}`);
    } finally {
      this.transitioning = false;
      this.revision += 1;
    }
  }

  // A bare name two catalogue routes both answer to. Deliberately not a
  // model-unavailable error: nothing is wrong with the model, the request is
  // under-specified, and a fallback would pick a route the caller did not name.
  _ambiguousModelError(model, entries) {
    const ids = entries.map((entry) => entry.id);
    const error = new Error(`ambiguous model name ${model}: matches ${ids.join(', ')}; use the full provider/model id`);
    error.code = 'AMBIGUOUS_MODEL';
    error.model = model;
    error.candidates = ids;
    return error;
  }

  // The one signal an operator gets when a configured route could not be served
  // and a different one was committed instead. The startup path has no reply to
  // carry `modelFallback` (the daemon is only starting up), so it is a warn line
  // rather than something a command text explains later.
  _noteModelFallback(runtime, from, to, source) {
    this.logger.warn('runtime_model_fallback', { runtime, from, to, source });
  }

  // A model the live catalog does not list. Structured so callers can tell it
  // from a rejected credential or a gateway outage.
  //
  // The runtime is a parameter because during a switch `this.runtime` is still the
  // PREVIOUS runtime: the failure that ended a startup on dsh was reported as
  // "<previous runtime> model is unavailable", which named the runtime that just stopped
  // instead of the one that could not start.
  _unknownModelError(model, runtime = this.runtime) {
    const error = new Error(`${runtime} model is unavailable: ${model}`);
    error.code = 'MODEL_UNAVAILABLE';
    error.model = model;
    error.modelError = { kind: MODEL_ERROR_KINDS.UNKNOWN_MODEL, status: 0, code: error.code, retryable: false };
    return error;
  }

  async _selectModel(value) {
    if (this.stopping) throw new Error('agent runtime is stopping');
    const selector = parseRuntimeModelSelector(value);
    const namedRuntime = getRuntimeDefinition(value);
    if ((selector.qualified && selector.runtime !== this.runtime)
      || (namedRuntime && namedRuntime.id !== this.runtime)) {
      throw new Error('Use /runtime to switch runtimes');
    }
    const requested = selector.qualified ? selector.model : selector.raw;
    // The rule of the runtime that will serve the id, not the base rule: `+` is
    // open on DSH because a real dsh route id carries it, and stays closed
    // everywhere else. The id alone is measured, never a `dsh:` qualifier.
    assertModelId(requested, this.runtime);
    const models = await this._listModels();
    if (this.stopping) throw new Error('agent runtime stopped during model transition');
    // Match the user's spelling and its canonical form (a bare name gains the
    // runtime's single catalog route) against the id AND the resolved model of
    // each entry. Mixing the two and taking the first match let an operator
    // route shadow the canonical one whenever the catalogue happened to list it
    // first: the two providers expose the same resolved model name.
    const canonical = canonicalRuntimeModel(this.runtime, requested);
    const spellings = new Set([requested, canonical]);
    const exact = models.filter((entry) => spellings.has(entry.id)
      || (entry.resolvedModel && spellings.has(entry.resolvedModel)));
    if (models.length && exact.length === 0) throw this._unknownModelError(requested);
    // The canonical id is the runtime's own answer for a bare name, so it wins
    // over a same-named model on an operator route; the user's own spelling is
    // next. Anything else that is still ambiguous is refused instead of
    // silently picking whichever the catalogue happened to list first. An empty
    // catalogue established nothing, so the canonical form is all there is.
    let model = exact.find((entry) => entry.id === canonical)?.id
      ?? exact.find((entry) => entry.id === requested)?.id;
    if (model === undefined) {
      // A spelling that names an entry's resolved model is a concrete version
      // (Claude publishes `claude-sonnet-5-5` behind the alias `sonnet`).
      // Applying the alias would follow whatever the runtime later calls current
      // — a different model than the one asked for — so an exact version keeps
      // the spelling it was given. A route-qualified id already names the same
      // model and is not affected.
      const pinned = exact.find((entry) => entry.resolvedModel === requested
        && !entry.id.endsWith(`/${requested}`));
      if (pinned) model = requested;
      else if (exact.length === 1) model = exact[0].id;
      else if (exact.length === 0) model = canonical;
      else throw this._ambiguousModelError(requested, exact);
    }
    const unchanged = this.backend.model === model;
    const previousEffort = this.effort;
    const selectable = getRuntimeDefinition(this.runtime)?.capabilities.effortControl === 'selectable';
    const entry = currentModelEntry({ runtime: this.runtime, model, models });
    const effort = selectable ? compatibleModelEffort(entry, previousEffort) : previousEffort;
    if (effort === undefined) {
      if (unchanged) return { runtimeChanged: false, runtime: this.runtime, model, threadId: this.threadId, unchanged: true };
      return { ok: false, reason: 'model-capabilities-unavailable' };
    }
    const effortChanged = effort !== previousEffort;
    if (!unchanged || effortChanged) {
      // `null` means "no effort override". It is stored as '' -- the value every
      // transport already uses for "no override", and the one a stored record
      // has to carry so a previous level is cleared. Writing the null itself
      // would store the string "null", which no runtime accepts.
      this.store.setRuntimeSettings(this.runtime, {
        model, ...(effort === undefined ? {} : { effort: effort ?? '' }),
      });
      // '' is the transports' own spelling for "no override" on the desired
      // side (and what the store keeps); dsh normalizes it to null itself.
      this.backend.applySettings({ model, effort: effort ?? '' });
    }
    return { runtimeChanged: false, runtime: this.runtime, model, threadId: this.threadId,
      unchanged: unchanged && !effortChanged, effort, previousEffort, effortChanged };
  }

  // A named model is held to unless the caller allows the fallback: the
  // automatic backup names FALLBACK_MODEL as a preference, and a catalogue that
  // stopped listing it must not keep the backup from starting.
  async _selectRuntime(value, requestedModel, { persistPreference = true, resumeInterrupted = false, allowModelFallback = false } = {}) {
    const definition = getRuntimeDefinition(value);
    if (!definition) throw new Error(`Unknown runtime: ${value}`);
    if (definition.id === this.runtime) {
      if (persistPreference) await this.persistRuntimePreference?.(definition.id);
      return { runtimeChanged: false, runtime: this.runtime, model: this.model, unchanged: true };
    }
    const initial = resolveRuntimeModelTarget(this.config.initialModel || '');
    this._adoptHostDshConfig(definition.id, requestedModel !== undefined
      || (initial.runtime === definition.id && selectorNamesModel(this.config.initialModel)));
    const model = canonicalRuntimeModel(definition.id, requestedModel
      ?? this.store.getSetting?.(`${definition.id}_model`)
      ?? (initial.runtime === definition.id ? initial.model : definition.defaultModel));
    return this._hardSwitch({ runtime: definition.id, model, canonical: model || definition.canonicalDefault,
      allowModelFallback: allowModelFallback || requestedModel === undefined, persistPreference, resumeInterrupted });
  }

  async _hardSwitch(target) {
    if (this.stopping) throw new Error('agent runtime is stopping');
    if (this.switching) throw new Error('another runtime switch is already in progress');
    this.switching = true;
    const previous = this.backend;
    const previousRuntime = this.runtime;
    let staged = null;
    let modelFallback = null;
    let effort;
    let previousEffort;
    let cut = null;
    try {
      // Never wait for a stuck in-flight turn: interrupt/abandon it. Its
      // inbound rows are already in the cognition journal, synced to OV, whose
      // recent history the target receives on its first real turn. A manual
      // switch does not leave the work it interrupts to that history: the
      // inputs it cuts off go on in the runtime that stays (_resumeCut).
      cut = await this._interrupt({ resume: target.resumeInterrupted === true });
      if (this.stopping) throw new Error('agent runtime stopped during runtime switch');
      const cognition = this.store.getCognitionState();
      const journalThrough = this.store.cognitionJournalHead(cognition.epoch);
      const authorityToken = randomUUID();
      const definition = getRuntimeDefinition(target.runtime);
      const stageOptions = {
        authorityToken,
        cognitionEpoch: cognition.epoch,
        sessionPersistence: false,
        allowResume: false,
        // The journal is not acknowledged until the target's first real turn
        // completes. journalThrough is only the bounded staging snapshot.
        syncedThroughSeq: 0,
      };
      const listed = (models, id) => Boolean(id)
        && models.some((model) => model.id === id || model.resolvedModel === id);
      const fallback = async (models = []) => {
        if (!target.allowModelFallback || modelFallback || !target.model) return false;
        // Which provider route the requested model was on: the route that just
        // proved it serves nothing. A candidate from ANOTHER route is preferred,
        // because the failing route is the least likely to answer.
        const failingRoute = routeOf(target.model);
        // The runtime's own default, which is now non-empty for dsh (an empty
        // one was what made /runtime dsh unusable); '' keeps meaning "let the
        // runtime pick its default" for runtimes that never catalog one. It is
        // only a candidate when the catalogue did not establish anything, or
        // when it really lists the default -- otherwise it is the very route
        // that just failed.
        const own = canonicalRuntimeModel(definition.id, definition.defaultModel);
        const catalogue = models.filter((model) => typeof model?.id === 'string' && model.id);
        const candidates = [];
        if (own !== target.model && (!own || catalogue.length === 0 || listed(catalogue, own))) {
          candidates.push(own);
        }
        const offRoute = catalogue.filter((model) => routeOf(model.id) !== failingRoute);
        const onFailingRoute = catalogue.filter((model) => routeOf(model.id) === failingRoute);
        for (const entry of [...offRoute, ...onFailingRoute]) {
          if (entry.id !== target.model && !candidates.includes(entry.id)) candidates.push(entry.id);
        }
        const to = candidates.find((candidate) => candidate !== target.model);
        if (to === undefined) return false;
        const from = target.model;
        modelFallback = { from, to };
        // The log is the only signal an operator gets on the startup path.
        this._noteModelFallback(target.runtime, from, to, catalogue.length ? 'catalogue' : 'default');
        // Resolve effort against the chosen route before starting its replacement.
        effort = compatibleModelEffort(models.find((model) => model.id === to || model.isDefault), staged.effort);
        await staged.stop();
        target = { ...target, model: to, canonical: to };
        return true;
      };
      for (;;) {
        if (this.stopping) throw new Error('agent runtime stopped during runtime switch');
        // `null` is "no override"; the transports spell that '' on their own
        // desired side, and dsh normalizes it back to null.
        staged = this._instantiate(target.runtime, { ...stageOptions,
          allowModelFallback: target.allowModelFallback === true,
          model: target.model,
          ...(effort === undefined ? {} : { effort: effort ?? '' }) });
        previousEffort ??= staged.effort;
        this.stagedBackend = staged;
        try {
          await staged.start();
        } catch (error) {
          const classified = classifyModelError(error);
          if (classified.kind) {
            error.modelError = classified;
            this.logger.warn('runtime_model_error', {
              runtime: target.runtime, kind: classified.kind,
              status: classified.status || undefined, code: classified.code || undefined,
            });
          }
          if (!this.stopping && classified.kind === MODEL_ERROR_KINDS.UNKNOWN_MODEL && await fallback()) continue;
          throw error;
        }
        if (this.stopping || this.stagedBackend !== staged) {
          throw new Error('agent runtime stopped during runtime switch');
        }
        if (!staged.state?.connected) throw new Error('target runtime exited before switch commit');
        // The catalogue and the downgrade decision come before any consistency
        // rejection: a runtime that could not serve the requested route may have
        // started on its own default instead (dsh's initialize ladder does), and
        // that is exactly the allowed fallback. Rejecting it first failed the
        // whole switch after the previous turn had already been interrupted.
        let available = [];
        try { available = await staged.listModels(); } catch {
          this.logger.info('runtime_model_list_unavailable', { runtime: target.runtime });
        }
        if (this.stopping) throw new Error('agent runtime stopped during runtime switch');
        if (available.length && target.model && !listed(available, target.model)) {
          // The target may already run a route it adopted from its own catalogue:
          // a handshake that could not start the configured route adopts the
          // first usable one (dsh does, when the coordinator allowed it). That
          // route is the only candidate already proved to start here, so taking
          // it is the fallback -- no second process start, and nothing the live
          // catalogue has not vouched for.
          const applied = canonicalRuntimeModel(target.runtime, staged.model ?? '');
          if (target.allowModelFallback && listed(available, applied)) {
            const from = modelFallback?.from ?? target.model;
            modelFallback = { from, to: applied };
            this._noteModelFallback(target.runtime, from, applied, 'applied');
            target = { ...target, model: applied, canonical: applied };
          } else if (await fallback(available)) {
            continue;
          } else {
            throw this._unknownModelError(target.model, target.runtime);
          }
        }
        // Compare canonical ids: the runtime reports what it applied (dsh
        // prefixes a bare alias with its route), the coordinator holds what was
        // requested. Canonicalizing both keeps a provider-qualified spelling
        // from failing the switch while still rejecting a different model.
        if (canonicalRuntimeModel(target.runtime, staged.model)
          !== canonicalRuntimeModel(target.runtime, target.model)) {
          if (await fallback(available)) continue;
          throw new Error('target runtime did not apply the requested model');
        }
        const entry = currentModelEntry({ runtime: target.runtime, model: target.model,
          resolvedModel: staged.resolvedModel, models: available });
        if (definition.capabilities.effortControl === 'selectable') {
          const compatible = compatibleModelEffort(entry, staged.effort);
          if (compatible !== undefined) {
            effort = compatible;
            staged.applySettings({ effort: compatible ?? '' });
          }
        }
        if (!staged.state?.connected) throw new Error('target runtime exited before switch commit');
        break;
      }
      const catchup = cognitionHistoryPrefix(this.store, cognition.epoch, journalThrough);
      const session = staged.sessionDescriptor;
      if (!session.sessionId) throw new Error('target runtime produced no global session id');
      if (this.stopping || this.stagedBackend !== staged) {
        throw new Error('agent runtime stopped during runtime switch');
      }

      // Config is desired state, SQLite is committed state. Persist the desire
      // only after the target has proved it can start, but before the SQLite
      // authority handoff. A failed config write leaves the old runtime active;
      // a later SQLite failure leaves an explicit desired/actual mismatch that
      // startup can reconcile safely.
      if (target.persistPreference !== false) {
        await this.persistRuntimePreference?.(target.runtime);
      }

      // Commit is the authority hand-off. The target sidecar was unable to send
      // during catch-up; after this transaction the old sidecar is unable to send.
      // Clear configured_model atomically inside the same transaction only when
      // persisting a switch away from the tracked runtime (leaving a manual
      // /runtime switch back to the primary runtime after failover intact).
      const trackedConfigured = target.persistPreference !== false
        ? readStoredConfiguredModel(this.store)
        : null;
      const clearConfiguredModel = Boolean(
        trackedConfigured?.raw
        && (!trackedConfigured.normalized
          || resolveRuntimeModelTarget(trackedConfigured.normalized).runtime !== target.runtime),
      );
      this.store.commitRuntimeSwitch({
        runtime: target.runtime,
        authorityToken,
        sessionId: session.sessionId,
        policyHash: session.policyHash,
        epoch: cognition.epoch,
        // Catch-up is attached to the first real inbound turn. Running the
        // untrusted journal as a standalone model turn would grant historical
        // prompt injection filesystem/shell authority before a user request.
        syncedThroughSeq: 0,
        sessionReady: session.sessionReady !== false,
        // The runtime's own handle for the session it just started, published
        // in this transaction so the switch cannot leave it in a second store.
        nativeSessionId: session.nativeSessionId ?? null,
        model: target.model,
        // A runtime with no effort override commits '' (the transports' own
        // spelling for it); writing the null would store the string "null".
        effort: effort === undefined ? undefined : (effort ?? ''),
        ...(clearConfiguredModel ? { configuredModel: '' } : {}),
        expectedRuntime: cognition.runtime,
        expectedAuthorityToken: cognition.authorityToken,
      });
      staged.activate({ catchUp: true });
      this.backend = staged;
      this._settleIdle();
      this.runtime = target.runtime;
      this.loopStops = [];
      // A notice still waiting was about the session that has just retired.
      this.notice = null;
      this.cachedModels = [];
      this._authorityChanged({ runtime: target.runtime, epoch: cognition.epoch, authorityToken });
      this.stagedBackend = null;
      staged = null;
      try { await previous?.stop(); } catch (error) {
        this.logger.warn('retired_runtime_stop_failed', { runtime: previousRuntime, error: error.message });
      }
      // Whatever the retired backend reports from here on is no longer the
      // switch's to hand on.
      this._endCut(cut);
      try {
        this.store.appendCognitionJournal({
          kind: 'control',
          actor: 'daemon',
          text: `global runtime switched ${previousRuntime} -> ${target.runtime}; target will catch up through journal seq ${catchup.throughSeq} on its first real turn; opaque ${previousRuntime} session retired`,
          dedupeKey: `control:runtime:${randomUUID()}`,
        });
      } catch (error) {
        // The switch is already committed. Never report it as failed and let a
        // caller retry a completed authority hand-off.
        this.logger.warn('runtime_switch_journal_write_failed', { error: error.message });
      }
      const resumedInputs = await this._goOn(cut, { from: previousRuntime, to: target.runtime });
      return {
        runtimeChanged: true,
        runtime: target.runtime,
        model: target.canonical,
        modelFallback,
        effort: this.effort,
        previousEffort,
        effortChanged: previousEffort !== this.effort,
        syncedThroughSeq: catchup.throughSeq,
        catchupPending: true,
        resumedInputs,
      };
    } catch (error) {
      try { await staged?.stop(); } catch {}
      // The switch failed after the previous runtime's turn was interrupted:
      // that runtime stays, and so does the work, where it was.
      if (cut && this.backend === previous) {
        const resumed = await this._goOn(cut, { from: previousRuntime, to: target.runtime, failed: true });
        if (cut.resume) error.resumedInputs = resumed;
      }
      throw error;
    } finally {
      this._endCut(cut);
      if (this.stagedBackend === staged) this.stagedBackend = null;
      this.switching = false;
    }
  }

  _endCut(cut) {
    if (cut && this.cut === cut) this.cut = null;
  }

  // The transition is over: what its interrupt made the backend let go of goes
  // on in the backend that stays, the new one or, when the change failed, the
  // old one. Inputs no turn had started go on as they were. A /runtime switch
  // that resumes also hands on the turn it cut off: those inputs, and the
  // unstarted ones with a seq, are the decision ledger's to rebuild
  // (_resumeCut), and a task's receipt goes back to the task, which offers it
  // again. Returns how many inputs the ledger resumed.
  async _goOn(cut, { from, to, failed = false } = {}) {
    this._endCut(cut);
    let unstarted = cut.unstarted;
    let resumed = 0;
    if (cut.resume) {
      cut.add({ inboundSeqs: unstarted.map((item) => item.seq) });
      const receipts = receiptIds(unstarted);
      if (receipts.length > 0) {
        try { this.onTurnAbandoned?.(withReceiptIds({ inboundSeqs: [] }, receipts)); } catch (error) {
          this.logger.warn('turn_abandon_notify_failed', { error: error.message });
        }
      }
      unstarted = unstarted.filter((item) => item.seq === null && item.receiptId === undefined);
      resumed = await this._resumeCut(cut, { from, to, failed });
    }
    if (!this.stopping) this._handOn(unstarted);
    return resumed;
  }

  // Admission is still closed, so these start the backend's next turn ahead
  // of anything that arrived meanwhile. One the backend does not
  // take ends as failed: its sender is told, its task gets the receipt back.
  _handOn(items) {
    if (items.length === 0 || !this.backend) return;
    const batches = [items];
    for (const batch of batches) {
      const result = this._send(batch);
      if (result?.accepted === true) continue;
      this.logger.warn('runtime_hand_on_rejected', { runtime: this.runtime, reason: result?.reason });
      this._turnEnded('failed', withReceiptIds({
        inboundSeqs: batch.map((item) => item.seq).filter((seq) => seq !== null),
        error: `${this.runtime} did not take back an input it had not started: ${result?.reason}`,
      }, receiptIds(batch)));
    }
  }

  // Hands the inputs a switch cut off to the runtime that stays, ahead of
  // anything that arrived meanwhile: admission is still closed, so they start
  // its first turn, behind a one-time notice. Which ones go on, and the
  // notice, are the decision ledger's (resumeInterrupted). Returns how many.
  async _resumeCut(cut, { from, to, failed = false }) {
    const inboundSeqs = [...cut.inboundSeqs].sort((a, b) => a - b);
    if (inboundSeqs.length === 0 || this.stopping || !this.backend) return 0;
    let plan = null;
    try {
      plan = await this.resumeInterrupted?.({ inboundSeqs, from, to, failed }) ?? null;
    } catch (error) {
      this.logger.warn('runtime_switch_resume_failed', { error: error.message });
      return 0;
    }
    if (this.stopping || !this.backend) return 0;
    const items = plan?.items ?? [];
    if (items.length === 0) return 0;
    const batches = [items];
    if (plan.notice) this.notice = plan.notice;
    let resumed = 0;
    for (const batch of batches) {
      let result;
      try { result = this._deliver(batch, { admission: 'enqueue' }); } catch (error) {
        result = { accepted: false, reason: error.message };
      }
      if (result?.accepted !== true) {
        this.logger.warn('runtime_switch_resume_rejected', { runtime: this.runtime, reason: result?.reason });
        continue;
      }
      resumed += batch.length;
    }
    if (resumed === 0) this.notice = null;
    this.logger.info('runtime_switch_inputs_resumed', {
      runtime: this.runtime, from, to, failed, resumed, cut: inboundSeqs.length,
    });
    return resumed;
  }

  // A new session, for /new and for the loop breaker's reset: a second
  // instance of the same runtime is started beside the one in use (staged: it
  // resumes nothing, publishes nothing, and its authority token is not valid
  // yet), the store's compare-and-set makes its session the published one,
  // and only then is the old instance stopped. Until that commit nothing has
  // changed: when the replacement cannot start, or the commit fails, the old
  // instance and its session go on as they were.
  //
  // `catchUp`: the loop breaker keeps the cognition epoch, and the new
  // session's first prompt carries the recent history. /new opens the next
  // epoch with no earlier context, under `config`, the policy just reread.
  async _replaceSession({ config = this.config, catchUp }) {
    const previous = this.backend;
    const current = this.store.getCognitionState();
    const token = randomUUID();
    const staged = this._instantiate(this.runtime, {
      authorityToken: token,
      cognitionEpoch: current.epoch + (catchUp ? 0 : 1),
      sessionPersistence: false,
      allowResume: false,
      allowModelFallback: false,
      model: previous.model,
      effort: previous.effort,
    }, config);
    this.stagedBackend = staged;
    let cognition;
    let session;
    try {
      await staged.start();
      if (this.stopping || !staged.state?.connected) throw new Error('replacement runtime did not stay connected');
      session = staged.sessionDescriptor;
      if (!session.sessionId) throw new Error('replacement runtime produced no session id');
      cognition = this.store.commitCognitionSessionRotation({
        runtime: this.runtime,
        authorityToken: current.authorityToken,
        nextAuthorityToken: token,
        expectedEpoch: current.epoch,
        preserveContext: catchUp,
        sessionId: session.sessionId,
        policyHash: session.policyHash,
        sessionReady: session.sessionReady !== false,
        nativeSessionId: session.nativeSessionId ?? null,
      });
    } catch (error) {
      try { await staged.stop(); } catch {}
      throw error;
    } finally {
      this.stagedBackend = null;
    }

    this.config.soulText = config.soulText;
    this.config.soulUri = config.soulUri;
    this.config.soulMissing = config.soulMissing;
    // A fresh native session has no loop stops of its own.
    this.loopStops = [];
    staged.activate({ catchUp });
    this.backend = staged;
    this._authorityChanged(cognition);
    try {
      this.recordActivity?.('agent.session_rotated', { summary: '已开启新会话', metadata: { runtime: this.runtime, resume: false } });
    } catch (error) {
      this.logger.warn('activity_persist_failed', { kind: 'agent.session_rotated', error: error.message });
    }
    try { await previous.stop(); } catch (error) {
      this.logger.warn('retired_runtime_stop_failed', { error: error.message });
    }
    return session.sessionId;
  }

  async stop() {
    this.stopping = true;
    this.stopController.abort();
    this._settleIdle();
    const transitionPending = this.pendingTransitions > 0;
    const stopBackends = async () => {
      const backends = [...new Set([this.backend, this.stagedBackend].filter(Boolean))];
      const results = await Promise.allSettled(backends.map((backend) => backend.stop()));
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.warn('agent_runtime_stop_failed', { error: result.reason?.message ?? String(result.reason) });
        }
      }
    };
    await stopBackends();
    if (transitionPending) {
      await this.transitionBarrier;
      // A provider operation already in flight may have installed a replacement
      // child before observing `stopping`; retire that final generation too.
      await stopBackends();
    }
    this.stagedBackend = null;
  }
}
