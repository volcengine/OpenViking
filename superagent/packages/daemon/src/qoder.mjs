// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's Qoder runtime: one Qoder Agent SDK daemon owns the qoderclicn
// process, and one long-lived Query owns the conversation. A streaming input
// channel feeds user batches into that Query; assistant/tool/result messages
// come back through the same iterator. Session rotation, interruption and model
// switches keep the daemon and only reopen the Query.
import { cognitionHistoryPrefix, CognitionLimitError } from './cognition.mjs';
import { safeError as safe } from './logger.mjs';
import { activityPayload } from './activity.mjs';
import {
  assembleConversationPolicy,
  policyHashOf,
} from './conversation-policy.mjs';
import { receiptIds, withReceiptIds, withTurnNotice } from './runtime-input.mjs';
import { getRuntimeDefinition } from './runtime-catalog.mjs';
import { isOpenViking, qoderIsolationOptions } from './ov-isolation.mjs';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import { agentCliCommands } from './agent-clis.mjs';
import { sanitizeAgentChildEnv } from './process-utils.mjs';
import {
  assertSupportedQoderVersion,
  loadQoderSdk,
  probeQoderVersion,
  qoderAuthOptions,
  qoderCliBin,
  qoderLaunchEnv,
  qoderModelEntries,
} from './qoder-runtime.mjs';

const QODER_RUNTIME = getRuntimeDefinition('qoder');
const START_TIMEOUT_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
const TOOL_TIMEOUT_MS = 1_800_000;

// The environment the Qoder CLI runs in, for the daemon it starts and for a
// worker turn: the owner's variables that are not the instance's, the bundled
// CLIs on PATH, and this turn's Core tools.
export function sanitizeQoderEnv(environment, profile = '', actions = null, config = {}) {
  return sanitizeAgentChildEnv(environment, { profile, actions, cliBins: agentCliCommands(config).map(({ bin }) => bin) });
}

// The SDK consumes the prompt as an async iterable and stops at its end, so
// the channel never ends until the Query is closed: a batch pushed later is
// simply the next item `streamInput` is waiting for.
class InputChannel {
  #buffer = [];
  #waiters = [];
  #ended = false;

  push(value) {
    if (this.#ended) return false;
    if (this.#waiters.length > 0) this.#waiters.shift()({ value, done: false });
    else this.#buffer.push(value);
    return true;
  }

  end() {
    if (this.#ended) return;
    this.#ended = true;
    for (const resolve of this.#waiters.splice(0)) resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.#buffer.length > 0) return Promise.resolve({ value: this.#buffer.shift(), done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

export class QoderAgent {
  constructor(config, store, logger, options = {}) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this._loadSdk = options.loadSdk ?? loadQoderSdk;
    this._sdk = options.sdk ?? null;
    this._probeVersion = options.probeVersion ?? probeQoderVersion;
    this.onTurnFailed = options.onTurnFailed ?? null;
    this.onTurnSucceeded = options.onTurnSucceeded ?? null;
    this.onTurnAbandoned = options.onTurnAbandoned ?? null;
    this.onAvailable = options.onAvailable ?? null;
    this.sdk = null;
    this.daemon = null;

    const cognition = store.getCognitionState?.()
      ?? { runtime: QODER_RUNTIME.id, epoch: 1, authorityToken: null };
    this.runtime = QODER_RUNTIME.id;
    this.capabilities = QODER_RUNTIME.capabilities;
    this.cognitionEpoch = options.cognitionEpoch ?? cognition.epoch;
    this.authorityToken = options.authorityToken ?? cognition.authorityToken ?? '';
    this.sessionPersistence = options.sessionPersistence !== false;
    this.allowResume = options.allowResume !== false;
    this.autoReconnect = this.sessionPersistence;
    this.syncedThroughSeq = options.syncedThroughSeq ?? 0;
    this.deliveredThroughSeq = this.syncedThroughSeq;

    this.systemPrompt = assembleConversationPolicy(config, { logger });
    this.developerInstructionsText = this.systemPrompt;

    this.model = options.model
      ?? store.getSetting?.('qoder_model')
      ?? options.initialModel
      ?? config.qoderModel
      ?? '';
    // Qoder has no first-class effort option; the field exists because the
    // adapter contract reads it, and a model's thinking levels are its own.
    this.effort = options.effort ?? store.getSetting?.('qoder_effort') ?? 'medium';

    this.sessionId = null;
    this.sessionInitialized = false;
    this.needsHistoryPrefix = false;
    this.query = null;
    this.channel = null;
    this.consumer = null;
    this.initState = null;
    this.connected = false;
    this.turnActive = false;
    this.turnStartedAtMs = null;
    this.modelWorking = false;
    this.modelStartedAtMs = null;
    this.turnUsage = null;
    this.queue = [];
    this.activeItems = [];
    this.activeOwner = null;
    this.pumping = null;
    this.idleWaiters = [];
    this.toolStarts = new Map();
    this.activitySeq = 0;
    this.modelCatalog = [];
    this.actualModel = '';
    this.appliedModel = null;
    this.sessionRotation = null;
    this.stopping = false;
    this.startedOk = false;
    this.reconnectTimer = null;
    this.backoffMs = RECONNECT_BASE_MS;
    this.lastQueryError = null;
    this.authMode = '';
  }

  get threadId() { return this.sessionId; }
  get policyHash() {
    return policyHashOf(this.developerInstructionsText, this.config.workspace, 'qoder-sdk-v1');
  }
  get resolvedModel() { return this.actualModel || this.model; }
  get state() {
    return {
      connected: this.connected && Boolean(this.query),
      activeTurn: this.turnActive ? 1 : 0,
      queued: this.queue.reduce((count, batch) => count + batch.length, 0),
    };
  }
  get turnInProgress() { return this.turnActive; }
  get sessionDescriptor() {
    return {
      runtime: this.runtime,
      sessionId: this.sessionId,
      policyHash: this.policyHash,
      epoch: this.cognitionEpoch,
      syncedThroughSeq: this.syncedThroughSeq,
      sessionReady: this.sessionInitialized,
    };
  }

  activateSession() {
    this.sessionPersistence = true;
    this.autoReconnect = true;
  }

  async start() {
    this.stopping = false;
    this.startedOk = false;
    const global = this.store.getGlobalSession?.() ?? {};
    const resumable = this.allowResume
      && global.sessionId
      && global.sessionReady !== false
      && global.policyHash === this.policyHash
      && global.runtime === this.runtime
      && global.epoch === this.cognitionEpoch;
    this.sessionId = resumable ? global.sessionId : null;
    this.sessionInitialized = Boolean(resumable);
    this.syncedThroughSeq = resumable ? global.syncedThroughSeq ?? 0 : this.syncedThroughSeq;
    this.deliveredThroughSeq = this.syncedThroughSeq;
    this.needsHistoryPrefix = !resumable;

    try {
      this.sdk = this._sdk ?? await this._loadSdk(this.config);
      await this._ensureDaemon();
      await this._openQuery();
    } catch (error) {
      this.stopping = true;
      await this._dropQuery();
      try { await this.daemon?.stop(); } catch { /* the failed start owns nothing else */ }
      this.daemon = null;
      throw error;
    }

    this.startedOk = true;
    this.backoffMs = RECONNECT_BASE_MS;
    this.appliedModel = this.model;
    this._persistSession();
    this._notifyAvailable();
  }

  async _ensureDaemon() {
    if (this.daemon?.state === 'ready') return;
    const auth = qoderAuthOptions(this.sdk, this.config, process.env);
    this.authMode = auth.mode;
    const cli = qoderCliBin(this.config, process.env);
    const env = {
      ...sanitizeQoderEnv(process.env,
        this.config.connectors?.includes('lark') ? this.config.profile : '',
        agentToolEnv(this.config, this.authorityToken),
        this.config),
      ...qoderLaunchEnv(this.config, process.env),
    };
    if (cli) {
      const probe = await this._probeVersion(cli, process.env);
      if (probe?.version) {
        assertSupportedQoderVersion(probe.raw);
      } else {
        this.logger.warn('qoder_version_probe_failed', {
          bin: cli,
          raw: String(probe?.raw ?? '').slice(0, 200),
          error: safe(probe?.error),
        });
      }
    }
    this.daemon = await this.sdk.startDaemon({
      launchMode: 'process',
      ...(cli ? { pathToQoderCLIExecutable: cli } : {}),
      business: { product: 'openviking-superagent' },
      auth: auth.auth,
      env,
      initializeTimeoutMs: START_TIMEOUT_MS,
      stderr: (line) => this.logger.debug('qoder_cli_stderr', { line: String(line).slice(0, 2000) }),
    });
    this.daemon.onFailure?.((error) => this._onDaemonFailure(error));
  }

  async _openQuery() {
    if (this.query) return;
    if (!this.daemon) await this._ensureDaemon();
    const channel = new InputChannel();
    const tool = agentToolServer(this.config, this.authorityToken);
    const isolation = qoderIsolationOptions();
    const options = {
      daemon: this.daemon,
      cwd: this.config.workspace,
      // The preset keeps Qoder's own harness rules; the appended policy is the
      // same conversation policy every other runtime receives.
      systemPrompt: { type: 'preset', preset: 'qodercli', append: this.systemPrompt },
      ...isolation,
      mcpServers: {
        superagent: {
          type: 'stdio',
          command: tool.command,
          args: tool.args,
          env: agentToolEnv(this.config, this.authorityToken),
          timeout: TOOL_TIMEOUT_MS,
        },
      },
      // The daemon runs unattended: no terminal can answer a permission prompt.
      // Messaging and memory tools stay checked by the Core's ActionService.
      permissionMode: 'bypassPermissions',
      disallowedTools: ['AskUserQuestion'],
      persistSession: this.sessionPersistence,
      resume: this.sessionId || undefined,
      model: this.model || undefined,
      sessionOpenTimeoutMs: START_TIMEOUT_MS * 4,
      stderr: (line) => this.logger.debug('qoder_cli_stderr', { line: String(line).slice(0, 2000) }),
    };

    let query;
    try {
      query = this.sdk.query({ prompt: channel, options });
    } catch (error) {
      throw error;
    }

    let resolveInit;
    let rejectInit;
    const initialized = new Promise((resolve, reject) => {
      resolveInit = resolve;
      rejectInit = reject;
    });
    this.initState = { query, done: false, resolve: resolveInit, reject: rejectInit };
    this.query = query;
    this.channel = channel;
    this.connected = false;
    this.consumer = this._consume(query);

    const timer = setTimeout(() => {
      if (this.initState?.query === query && !this.initState.done) {
        this.initState.done = true;
        this.initState.reject(new Error('qoder session did not initialize in time'));
      }
    }, START_TIMEOUT_MS);
    timer.unref?.();

    try {
      await initialized;
    } catch (error) {
      if (this.query === query) {
        this.query = null;
        this.channel = null;
        try { await query.close?.(); } catch { /* already failing */ }
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.appliedModel = this.model;
  }

  async _consume(query) {
    try {
      for await (const message of query) this._handleMessage(message);
    } catch (error) {
      this.lastQueryError = error;
    } finally {
      if (this.query === query) {
        const error = this.lastQueryError;
        this.lastQueryError = null;
        this.query = null;
        this.channel = null;
        this.connected = false;
        if (this.initState?.query === query && !this.initState.done) {
          this.initState.done = true;
          this.initState.reject(error ?? new Error('qoder session ended before initialize'));
        }
        if (!this.stopping) this._onQueryClosed(error);
      }
    }
  }

  _onQueryClosed(error) {
    if (error) this.logger.warn('qoder_session_failed', { error: safe(error) });
    else this.logger.info('qoder_session_ended');
    const midTurn = this.turnActive;
    if (midTurn) {
      const items = this.activeItems.splice(0);
      this.activeOwner = null;
      this.turnActive = false;
      this.turnStartedAtMs = null;
      this.modelWorking = false;
      this.modelStartedAtMs = null;
      this.deliveredThroughSeq = this.syncedThroughSeq;
      // Without a result the native transcript's input acceptance is unknown.
      // Demote it before callbacks can retry input, and rebuild from the journal.
      this._markSessionUnresumable();
      this.sessionId = null;
      this.sessionInitialized = false;
      this.needsHistoryPrefix = true;
      this.syncedThroughSeq = 0;
      this.deliveredThroughSeq = 0;
      this.toolStarts.clear();
      this.turnUsage = null;
      if (items.length > 0) {
        this._failItems(items, error ?? new Error('qoder session ended during an active turn'));
      }
    }
    this._resolveIdleWaiters();
    if (this.autoReconnect) this._scheduleReconnect();
  }

  _onDaemonFailure(error) {
    this.logger.warn('qoder_daemon_failed', { error: safe(error) });
    this.connected = false;
    this.daemon = null;
    if (!this.stopping && this.autoReconnect) this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.stopping || !this.sessionPersistence || !this.autoReconnect) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, RECONNECT_CAP_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._reconnect().catch((error) => {
        this.logger.warn('qoder_reconnect_failed', { error: safe(error) });
        this._scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async _reconnect() {
    if (this.stopping) return;
    await this._ensureDaemon();
    await this._openQuery();
    this.backoffMs = RECONNECT_BASE_MS;
    this._pump().catch((error) => this.logger.warn('qoder_pump_failed', { error: safe(error) }));
    this._notifyAvailable();
  }

  _handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'system') {
      if (message.subtype === 'init') this._onInit(message);
      else if (message.subtype === 'available_models_update') this._onModels(message);
      else this.logger.debug('qoder_system_message', { subtype: safe(message.subtype ?? 'unknown') });
      return;
    }
    if (message.type === 'assistant') { this._onAssistant(message); return; }
    if (message.type === 'user') { this._onToolResults(message); return; }
    if (message.type === 'result') { this._onResult(message); return; }
    this.logger.debug('qoder_message', { type: safe(message.type ?? 'unknown') });
  }

  _onInit(message) {
    const sessionId = message.session_id ?? message.sessionId;
    if (typeof sessionId === 'string' && sessionId) this.sessionId = sessionId;
    if (typeof message.model === 'string' && message.model) this.actualModel = message.model;
    this.sessionInitialized = true;
    this.connected = true;

    const loaded = [...(message.plugins ?? []), ...(message.mcp_servers ?? [])]
      .map((item) => (typeof item === 'string' ? item : item?.name))
      .filter(isOpenViking);
    if (loaded.length > 0) {
      // settingSources/plugins/skills are the launch-level isolation; a hit
      // here means a Qoder release stopped honoring them.
      this.logger.error('ov_plugin_loaded', { runtime: this.runtime, names: loaded });
      this._recordActivity('agent.ov_plugin_loaded', {
        summary: loaded.join(', '),
        metadata: { runtime: this.runtime },
      });
    }

    this._persistSession();
    if (this.initState?.query === this.query && !this.initState.done) {
      this.initState.done = true;
      this.initState.resolve(message);
    }
  }

  _onModels(message) {
    const models = message.models
      ?? message.available_models
      ?? message.availableModels
      ?? message.data?.models;
    if (!Array.isArray(models) || models.length === 0) return;
    this.modelCatalog = qoderModelEntries(models, this.model);
  }

  _onAssistant(message) {
    const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (['thinking', 'text'].includes(block.type) && !this.modelWorking) {
        this.modelWorking = true;
        this.modelStartedAtMs = Date.now();
      }
      if (block.type === 'thinking') {
        this._recordActivity('agent.thinking', {
          inboundSeq: this._activeSeqs().at(-1) ?? null,
          metadata: { runtime: this.runtime, thinking: block.thinking || undefined },
        });
      } else if (block.type === 'text' && block.text) {
        this._recordActivity('agent.note', {
          inboundSeq: this._activeSeqs().at(-1) ?? null,
          summary: String(block.text),
          metadata: { runtime: this.runtime, delivery: 'telemetry_only' },
        });
      } else if (block.type === 'tool_use') {
        this.modelWorking = false;
        this.modelStartedAtMs = null;
        this.toolStarts.set(block.id, { name: String(block.name ?? 'unknown tool'), atMs: Date.now() });
        this._recordActivity('agent.tool_called', {
          inboundSeq: this._activeSeqs().at(-1) ?? null,
          summary: String(block.name ?? 'unknown tool'),
          status: 'RUNNING',
          metadata: {
            runtime: this.runtime,
            toolId: block.id,
            toolName: block.name,
            input: activityPayload(block.input),
          },
        });
      }
    }
  }

  _onToolResults(message) {
    const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of blocks) {
      if (block?.type !== 'tool_result') continue;
      const started = this.toolStarts.get(block.tool_use_id);
      this.toolStarts.delete(block.tool_use_id);
      this._recordActivity('agent.tool_completed', {
        inboundSeq: this._activeSeqs().at(-1) ?? null,
        summary: started?.name ?? 'tool',
        status: block.is_error ? 'FAILED' : 'COMPLETED',
        metadata: {
          runtime: this.runtime,
          toolId: block.tool_use_id,
          durationMs: started ? Date.now() - started.atMs : undefined,
          output: activityPayload(block.content),
        },
      });
    }
  }

  _onResult(message) {
    if (!this.turnActive) {
      this.logger.debug('qoder_result_without_turn', { subtype: safe(message.subtype ?? 'unknown') });
      return;
    }
    this.turnUsage = message.usage ?? null;
    const error = message.is_error
      ? new Error(`qoder turn failed: ${message.subtype ?? 'error'}`)
      : null;
    this._completeTurn(error);
  }

  _userMessage(text) {
    return {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    };
  }

  _bodyFor(items) {
    const seqs = items.map((item) => item.seq).filter((seq) => seq != null);
    const beforeSeq = seqs.length > 0 ? Math.min(...seqs) : null;
    const throughSeq = this.store.cognitionJournalBeforeInbound?.(
      beforeSeq,
      this.cognitionEpoch,
    ) ?? 0;
    let body = withTurnNotice(this, items.map((item) => item.text).join('\n'));
    let prefixThroughSeq = this.deliveredThroughSeq;
    if (this.needsHistoryPrefix) {
      const catchup = cognitionHistoryPrefix(this.store, this.cognitionEpoch, throughSeq, 0);
      prefixThroughSeq = catchup.throughSeq;
      if (catchup.text) body = `${catchup.text}\n${body}`;
    }
    let deliveredThroughSeq = prefixThroughSeq;
    for (const seq of seqs) {
      deliveredThroughSeq = Math.max(
        deliveredThroughSeq,
        this.store.cognitionJournalSeqForInbound?.(seq, this.cognitionEpoch) ?? 0,
      );
    }
    return { body, seqs, deliveredThroughSeq };
  }

  deliverBatch(items) {
    if (this.stopping) {
      this._failItems(items, new Error('qoder is stopping'));
      return false;
    }
    this.queue.push(items);
    this._pump().catch((error) => this.logger.warn('qoder_pump_failed', { error: safe(error) }));
    return true;
  }

  tryStartBatch(items) {
    if (this.turnActive || this.queue.length > 0 || this.pumping) return false;
    return this.deliverBatch(items);
  }

  _pump() {
    if (this.pumping) return this.pumping;
    this.pumping = this._pumpLoop().finally(() => {
      this.pumping = null;
    });
    return this.pumping;
  }

  async _pumpLoop() {
    while (!this.stopping && !this.sessionRotation && this.queue.length > 0) {
      if (!this.query) {
        try {
          await this._openQuery();
        } catch (error) {
          this._failItems(this.queue.shift(), error);
          continue;
        }
      }
      const items = this.queue.shift();
      let prepared;
      try {
        prepared = this._bodyFor(items);
      } catch (error) {
        this._failItems(items, error);
        continue;
      }

      const wasActive = this.turnActive;
      const owner = wasActive ? this.activeOwner : Object.freeze({
        runtime: this.runtime,
        authorityToken: this.authorityToken,
        sessionId: this.sessionId,
        epoch: this.cognitionEpoch,
      });
      const delivered = this.channel?.push(this._userMessage(prepared.body));
      if (!delivered) {
        this._failItems(items, new Error('qoder session is not accepting input'));
        await this._dropQuery();
        continue;
      }

      this.needsHistoryPrefix = false;
      this.deliveredThroughSeq = Math.max(this.deliveredThroughSeq, prepared.deliveredThroughSeq);
      if (!wasActive) {
        this.activeOwner = owner;
        this.turnStartedAtMs = Date.now();
        this.turnUsage = null;
        this.turnActive = true;
      }
      this.activeItems.push(...items);
    }
  }

  _activeSeqs() {
    return [...new Set(
      this.activeItems.map((item) => item.seq).filter((seq) => seq != null),
    )];
  }

  _completeTurn(error = null) {
    const turnStartedAtMs = this.turnStartedAtMs;
    const items = this.activeItems.splice(0);
    const seqs = [...new Set(items.map((item) => item.seq).filter((seq) => seq != null))];
    const receipts = receiptIds(items);
    const owner = this.activeOwner;
    this._acceptJournal(owner, this.deliveredThroughSeq);
    this.activeOwner = null;
    this.turnActive = false;
    this.turnStartedAtMs = null;
    this.modelWorking = false;
    this.modelStartedAtMs = null;
    this.toolStarts.clear();
    this.deliveredThroughSeq = this.syncedThroughSeq;
    this._recordActivity('agent.turn_completed', {
      inboundSeq: seqs.at(-1) ?? null,
      status: error ? 'failed' : 'completed',
      summary: error ? safe(error) : undefined,
      metadata: {
        runtime: this.runtime,
        inboundSeqs: seqs,
        ...(turnStartedAtMs ? { durationMs: Date.now() - turnStartedAtMs } : {}),
        ...(this.turnUsage ?? {}),
      },
    });
    this.turnUsage = null;
    if (error && this.onTurnFailed) {
      try {
        this.onTurnFailed(withReceiptIds({ inboundSeqs: seqs, error: safe(error) }, receipts));
      } catch { /* the coordinator owns callback failure */ }
    }
    if (!error && this.onTurnSucceeded) {
      try {
        this.onTurnSucceeded(withReceiptIds({ inboundSeqs: seqs }, receipts));
      } catch { /* the coordinator owns callback failure */ }
    }
    this._flushSettings();
    this._pump().catch((pumpError) => this.logger.warn('qoder_pump_failed', { error: safe(pumpError) }));
    this._notifyAvailable();
  }

  _acceptJournal(owner, acceptedThroughSeq) {
    if (!owner?.sessionId || !Number.isSafeInteger(acceptedThroughSeq)) return false;
    let accepted = true;
    if (this.sessionPersistence && this.store.advanceOwnedSessionAcceptance) {
      accepted = this.store.advanceOwnedSessionAcceptance({ ...owner, acceptedThroughSeq });
    }
    const stillCurrent = owner.runtime === this.runtime
      && owner.authorityToken === this.authorityToken
      && owner.sessionId === this.sessionId
      && owner.epoch === this.cognitionEpoch;
    if (!accepted || !stillCurrent) {
      this.logger.info('qoder_session_acceptance_stale', { acceptedThroughSeq });
      return false;
    }
    this.syncedThroughSeq = Math.max(this.syncedThroughSeq, acceptedThroughSeq);
    return true;
  }

  _failItems(items, error) {
    const seqs = items.map((item) => item.seq).filter((seq) => seq != null);
    const receipts = receiptIds(items);
    this._recordActivity('agent.turn_completed', {
      inboundSeq: seqs.at(-1) ?? null,
      status: 'failed',
      summary: safe(error),
      metadata: {
        runtime: this.runtime,
        inboundSeqs: seqs,
        terminal: error instanceof CognitionLimitError,
      },
    });
    if (this.onTurnFailed) {
      try {
        this.onTurnFailed(withReceiptIds({ inboundSeqs: seqs, error: safe(error) }, receipts));
      } catch { /* the coordinator owns callback failure */ }
    }
    this._notifyAvailable();
  }

  whenIdle() {
    if (!this.turnActive && this.queue.length === 0 && !this.pumping) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async interruptTurn() {
    if (!this.turnActive) return;
    const inboundSeqs = this._activeSeqs();
    const receipts = receiptIds(this.activeItems);
    this.activeItems.splice(0);
    this.activeOwner = null;
    this.turnActive = false;
    this.turnStartedAtMs = null;
    this.modelWorking = false;
    this.modelStartedAtMs = null;
    if ((inboundSeqs.length > 0 || receipts.length > 0) && this.onTurnAbandoned) {
      try {
        this.onTurnAbandoned(withReceiptIds({ inboundSeqs }, receipts));
      } catch (error) {
        this.logger.warn('turn_abandoned_notify_failed', { error: safe(error) });
      }
    }
    this.deliveredThroughSeq = this.syncedThroughSeq;
    // Closing the Query keeps the transcript; the next batch reopens it with
    // `resume`, which is the only way to stop work that ignores interrupt().
    await this._dropQuery();
    this._resolveIdleWaiters();
  }

  cancelTurn() {
    if (!this.turnActive || !this.query) return false;
    Promise.resolve(this.query.interrupt?.()).catch((error) => {
      this.logger.warn('qoder_turn_cancel_failed', { error: safe(error) });
    });
    return true;
  }

  async rotateSession({ resume = false } = {}) {
    if (this.turnActive || this.queue.length > 0) {
      throw new Error('qoder session rotation requires an idle runtime');
    }
    if (resume) {
      await this._reopenQuery();
      return this.sessionId ?? '';
    }
    this.syncedThroughSeq = 0;
    this.deliveredThroughSeq = 0;
    this.needsHistoryPrefix = false;
    this.sessionId = null;
    this.sessionInitialized = false;
    await this._reopenQuery();
    return this.sessionId ?? '';
  }

  async prepareSessionRotation({ rollback = {} } = {}) {
    if (this.turnActive || this.queue.length > 0) {
      throw new Error('qoder session rotation requires an idle runtime');
    }
    if (this.sessionRotation) throw new Error('qoder session rotation is already prepared');
    const previous = Object.freeze({
      sessionId: this.sessionId,
      sessionInitialized: this.sessionInitialized,
      needsHistoryPrefix: this.needsHistoryPrefix,
      syncedThroughSeq: this.syncedThroughSeq,
      deliveredThroughSeq: this.deliveredThroughSeq,
      model: rollback.model ?? this.model,
      effort: rollback.effort ?? this.effort,
    });
    this.sessionRotation = { id: null, previous };
    try {
      await this._dropQuery();
      this.sessionId = null;
      this.sessionInitialized = false;
      this.syncedThroughSeq = 0;
      this.deliveredThroughSeq = 0;
      this.needsHistoryPrefix = false;
      await this._openQuery();
      this.sessionRotation.id = this.sessionId;
      return Object.freeze({ id: this.sessionId, sessionReady: false });
    } catch (error) {
      try { await this._restorePreparedSession(previous); } catch (restoreError) {
        this.logger.warn('qoder_session_prepare_restore_failed', { error: safe(restoreError) });
      }
      this.sessionRotation = null;
      throw error;
    }
  }

  commitSessionRotation(prepared, { persist = true, preserveContext = false } = {}) {
    if (!prepared?.id || this.sessionRotation?.id !== prepared.id || this.sessionId !== prepared.id) {
      throw new Error('prepared qoder session is no longer current');
    }
    this.needsHistoryPrefix = preserveContext;
    this.sessionRotation = null;
    if (persist) this._persistSession();
    this._pump().catch((error) => this.logger.warn('qoder_pump_failed', { error: safe(error) }));
    this._notifyAvailable();
    return this.sessionId;
  }

  async cancelSessionRotation() {
    const rotation = this.sessionRotation;
    this.sessionRotation = null;
    if (!rotation?.previous) return;
    await this._restorePreparedSession(rotation.previous);
  }

  async _restorePreparedSession(previous) {
    await this._dropQuery();
    this.sessionId = previous.sessionId;
    this.sessionInitialized = previous.sessionInitialized;
    this.needsHistoryPrefix = previous.needsHistoryPrefix;
    this.syncedThroughSeq = previous.syncedThroughSeq;
    this.deliveredThroughSeq = previous.deliveredThroughSeq;
    this.model = previous.model;
    this.effort = previous.effort;
    if (previous.sessionId) await this._openQuery();
    this._pump().catch((error) => this.logger.warn('qoder_pump_failed', { error: safe(error) }));
    this._notifyAvailable();
  }

  async _reopenQuery({ resume = true } = {}) {
    await this._dropQuery();
    if (!resume) this.sessionId = null;
    await this._openQuery();
  }

  _dropQuery() {
    const query = this.query;
    this.query = null;
    this.channel?.end();
    this.channel = null;
    this.connected = false;
    if (this.initState && !this.initState.done) {
      this.initState.done = true;
      this.initState.reject(new Error('qoder session closed'));
    }
    this.initState = null;
    this.appliedModel = null;
    if (!query) return Promise.resolve();
    return Promise.resolve()
      .then(() => query.close?.())
      .catch((error) => this.logger.warn('qoder_close_failed', { error: safe(error) }));
  }

  async setModel(model, { persist = true } = {}) {
    if (persist) this.store.setSetting?.('qoder_model', model);
    this.model = model;
    this._flushSettings();
  }

  setEffort(effort, { persist = true } = {}) {
    if (persist) this.store.setSetting?.('qoder_effort', effort);
    this.effort = effort;
  }

  applySettings({ model = this.model, effort = this.effort } = {}) {
    this.effort = effort;
    this.model = model;
    this._flushSettings();
  }

  _flushSettings() {
    if (!this.query || this.turnActive) return;
    if (this.appliedModel === this.model) return;
    this.appliedModel = this.model;
    this.query.setModel?.(this.model || undefined).catch((error) => {
      this.appliedModel = null;
      this.logger.warn('qoder_model_apply_failed', { error: safe(error) });
    });
  }

  async listModels() {
    if (this.query?.getAvailableModels) {
      try {
        const models = await this.query.getAvailableModels();
        if (Array.isArray(models) && models.length > 0) {
          this.modelCatalog = qoderModelEntries(models, this.model);
        }
      } catch (error) {
        this.logger.warn('qoder_model_catalog_failed', { error: safe(error) });
      }
    }
    return this.modelCatalog;
  }

  _recordActivity(kind, fields = {}) {
    try {
      this.activitySeq += 1;
      this.store.recordActivity?.({
        eventKey: `qoder:${this.sessionId ?? 'na'}:${kind}:${this.activitySeq}`,
        kind,
        summary: fields.summary,
        status: fields.status,
        inboundSeq: fields.inboundSeq,
        metadata: fields.metadata,
      });
    } catch (error) {
      this.logger.warn('activity_persist_failed', { kind, error: safe(error) });
    }
  }

  _resolveIdleWaiters() {
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  _notifyAvailable() {
    if (this.sessionRotation || this.turnInProgress || this.queue.length > 0 || !this.connected) return;
    this._resolveIdleWaiters();
    try { this.onAvailable?.(); } catch (error) {
      this.logger.warn('qoder_available_callback_failed', { error: safe(error) });
    }
  }

  _persistSession() {
    // A prepared session is owned only after the coordinator commits its CAS.
    if (this.sessionRotation || !this.sessionPersistence || !this.sessionId) return;
    try {
      if (this.store.publishOwnedSession) {
        const published = this.store.publishOwnedSession({
          runtime: this.runtime,
          authorityToken: this.authorityToken,
          sessionId: this.sessionId,
          policyHash: this.policyHash,
          epoch: this.cognitionEpoch,
          acceptedThroughSeq: this.syncedThroughSeq,
          sessionReady: this.sessionInitialized,
        });
        if (!published) this.logger.info('qoder_session_publish_stale');
        return;
      }
      this.store.setGlobalSession?.(this.sessionId, this.policyHash, {
        runtime: this.runtime,
        epoch: this.cognitionEpoch,
        syncedThroughSeq: this.syncedThroughSeq,
        sessionReady: this.sessionInitialized,
      });
    } catch (error) {
      this.logger.warn('qoder_session_persist_failed', { error: safe(error) });
    }
  }

  _markSessionUnresumable() {
    if (!this.sessionPersistence || !this.sessionId || !this.sessionInitialized) return;
    try {
      const marked = this.store.markOwnedSessionUnresumable?.({
        runtime: this.runtime,
        authorityToken: this.authorityToken,
        sessionId: this.sessionId,
        epoch: this.cognitionEpoch,
      });
      if (marked === false) this.logger.info('qoder_session_unresumable_stale');
    } catch (error) {
      this.logger.warn('qoder_session_unresumable_failed', { error: safe(error) });
    }
  }

  async stop() {
    this.stopping = true;
    this.autoReconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const queued = this.queue.flat();
    this.queue = [];
    if (queued.length > 0) {
      this._failItems(queued, new Error('qoder stopped before queued work started'));
    }
    const midTurn = this.turnActive;
    const items = this.activeItems.splice(0);
    this.activeOwner = null;
    this.turnActive = false;
    this.turnStartedAtMs = null;
    this.modelWorking = false;
    this.modelStartedAtMs = null;
    if (items.length > 0) this._failItems(items, new Error('qoder stopped during an active turn'));
    if (midTurn) this._markSessionUnresumable();
    this._resolveIdleWaiters();
    await this._dropQuery();
    try {
      await this.daemon?.stop();
    } catch (error) {
      this.logger.warn('qoder_daemon_shutdown_failed', { error: safe(error) });
    }
    this.daemon = null;
  }
}
