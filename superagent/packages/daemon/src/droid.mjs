// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { activityPayload } from './activity.mjs';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import { safeError as safe } from './logger.mjs';
import {
  DROID_API_VERSION,
  DROID_NOT_LOGGED_IN,
  DROID_PROTOCOL_VERSION,
  droidHandshakeProblem,
  normalizeDroidError,
  parseDroidModels,
} from './droid-runtime.mjs';
import { JsonRpcStdioPeer } from './jsonrpc-stdio.mjs';
import { droidWorkspaceOpenVikingPieces, prepareDroidHome } from './ov-isolation.mjs';
import { RuntimeTurnBase } from './runtime-base.mjs';
import { compatibleModelEffort, currentModelEntry, getRuntimeDefinition } from './runtime-catalog.mjs';

const DROID_RUNTIME = getRuntimeDefinition('droid');
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32000, -32002]);
// How long a turn Droid has reported complete may wait for Droid to pick up a
// steered message that was still in its queue.
const STEER_SETTLE_MS = 10_000;
const UNATTENDED_INTERACTION_METHODS = new Set([
  'droid.request_permission',
  'droid.ask_user',
  'droid.pick_options',
  'session/request_permission',
]);

function hasToolInput(value) {
  return value != null && (typeof value !== 'object' || Object.keys(value).length > 0);
}

function extractAssistantText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

// Factory Droid CLI as one long-lived `droid exec --input-format stream-jsonrpc
// --output-format stream-jsonrpc` process: Factory's own JSON-RPC, not ACP.
// `.factory/` is redirected with FACTORY_HOME_OVERRIDE while HOME stays, so the
// macOS login keychain can still decrypt auth.v2.*.
//
// Steering, measured on droid 1.23.0 against a scripted model: Droid keeps its
// own queue of user messages, and `queuePlacement` says when a queued message
// is read. `end_of_turn` is read by the running agent loop before its next
// model request (after the tool call that is running), and after its last
// answer if it arrives that late; `end_of_loop` waits until the loop is over.
// So a message for a live turn is one more droid.add_user_message placed
// `end_of_turn`: Droid answers `{}` when it has queued it, reports it with a
// user `create_message` when the loop reads it, and still ends the whole turn
// with one `agent_turn_completed`. An interrupt throws the queue away and says
// so (`queued_messages_discarded`); those lines go back to the daemon's queue.
export class DroidAgent extends RuntimeTurnBase {
  constructor(config, store, logger, options = {}) {
    super(config, store, logger, {
      runtimeId: DROID_RUNTIME.id,
      runtimeLabel: 'droid',
      logPrefix: 'droid',
      binConfigKey: 'droidBin',
      modelConfigKey: 'droidModel',
      modelSettingKey: 'droid_model',
      effortConfigKey: 'droidEffort',
      effortSettingKey: 'droid_effort',
      policyVersion: 'droid-jsonrpc-v1',
      ...options,
    });
    this.protocolVersion = DROID_PROTOCOL_VERSION;
    this.steerSettleMs = options.steerSettleMs ?? STEER_SETTLE_MS;
    // Every frame carries Factory's envelope; Droid's own protocol version is
    // echoed back once it has been seen.
    this.wire = new JsonRpcStdioPeer({
      label: this.runtimeLabel,
      logPrefix: this.logPrefix,
      logger,
      idPrefix: 'dr',
      maxFrameBytes: this.maxLineBytes,
      defaultTimeoutMs: this.controlTimeoutMs,
      envelope: ({ jsonrpc, ...frame }, kind) => ({
        jsonrpc,
        type: kind,
        factoryApiVersion: DROID_API_VERSION,
        factoryProtocolVersion: this.protocolVersion,
        ...frame,
      }),
      onFrame: (message) => {
        if (typeof message.factoryProtocolVersion === 'string' && message.factoryProtocolVersion) {
          this.protocolVersion = message.factoryProtocolVersion;
        }
      },
      onMessage: (message) => this._handleAgentMessage(message),
      onOverflow: (error, child) => {
        this.turnError = error;
        this._terminateProcessTree(child, 'SIGKILL');
      },
    });
    this.droidHomeDir = null;
    this.rawModels = [];
    this.replayCount = 0;
    // The live turn as Droid sees it: the message ids it was given, the
    // steered messages Droid has queued but not read yet (by request id),
    // whether an agent loop is running, and the first failure it reported.
    this.turnMessageIds = new Set();
    this.steers = new Map();
    this.loopOpen = false;
    this.turnFailure = null;
    this.lastError = '';
    this.settleTimer = null;
  }

  _agentToolEnv() {
    return agentToolEnv(this.config, this.authorityToken);
  }

  _handshakeTimeoutMessage() {
    return `${this.runtimeLabel} stream-jsonrpc start timed out`;
  }

  _resolveDroidHome() {
    if (this.config.dataDir) return path.join(this.config.dataDir, 'droid', 'home');
    return path.join(this._createRuntimeDir(), 'droid-home');
  }

  _writeRuntimeFiles() {
    this.droidHomeDir = prepareDroidHome(this._resolveDroidHome(), process.env, {
      workspace: this.config.workspace,
    });
    const pieces = droidWorkspaceOpenVikingPieces(this.config.workspace);
    if (pieces.length > 0) this.logger.warn('droid_workspace_openviking_pieces', { pieces });
    return this.droidHomeDir;
  }

  _spawnArgs() {
    return [
      'exec',
      '--input-format', 'stream-jsonrpc',
      '--output-format', 'stream-jsonrpc',
      '--cwd', this.config.workspace,
    ];
  }

  _spawnEnv() {
    return {
      ...super._spawnEnv(),
      // Redirects `.factory/` without overriding HOME, keeping macOS Login
      // Keychain auth.v2.loginkeychain decryption working.
      FACTORY_HOME_OVERRIDE: this.droidHomeDir,
    };
  }

  _mcpServers() {
    const tools = agentToolServer(this.config, this.authorityToken);
    return [{
      name: 'personal_agent',
      type: 'stdio',
      command: tools.command,
      args: tools.args,
      env: {},
    }];
  }

  async _requestOn(child, method, params, timeoutMs = this.controlTimeoutMs, id = undefined) {
    try {
      return await this.wire.request(child, method, params, timeoutMs, id);
    } catch (error) {
      throw normalizeDroidError(error);
    }
  }

  _request(method, params, timeoutMs) {
    return this._requestOn(this.child, method, params, timeoutMs);
  }

  _captureSessionState(result) {
    const currentModel = typeof result?.settings?.modelId === 'string' ? result.settings.modelId : this.sessionModel;
    const currentEffort = typeof result?.settings?.reasoningEffort === 'string'
      ? result.settings.reasoningEffort
      : this.sessionEffort;
    if (Array.isArray(result?.availableModels)) {
      this.rawModels = result.availableModels;
    }
    this.sessionModel = currentModel;
    this.sessionEffort = currentEffort;
    this.modelCatalog = parseDroidModels(this.rawModels, currentModel);
  }

  _resolveStartupEffort(model, effort) {
    if (!effort) return undefined;
    if (!this.rawModels.length) return effort;
    const entry = currentModelEntry({
      runtime: this.runtime,
      model,
      resolvedModel: model || this.sessionModel,
      models: this.modelCatalog,
    });
    if (!entry) return effort;
    const compatible = compatibleModelEffort(entry, effort);
    if (compatible === undefined || compatible === null) return undefined;
    return compatible;
  }

  async _openSession(child, { model, effort }) {
    const created = await this._requestOn(child, 'droid.initialize_session', {
      machineId: this.instanceId,
      cwd: this.config.workspace,
      ...(model ? { modelId: model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      autonomyLevel: 'high',
      autoRejectPermissionRequests: true,
      disableBuiltinSkills: true,
      systemPromptOverride: this.systemPrompt,
      mcpServers: this._mcpServers(),
    }, this.startTimeoutMs);
    const problem = droidHandshakeProblem(created);
    if (problem) throw new Error(problem);
    this.sessionId = created.sessionId;
    this.sessionInitialized = true;
    this.resumeRequested = false;
    this.needsHistoryPrefix = true;
    this._captureSessionState(created);
  }

  async _onChildConnected(child, { model, effort, isSettled }) {
    if (this.resumeRequested && this.sessionId) {
      try {
        const loaded = await this._requestOn(child, 'droid.load_session', {
          sessionId: this.sessionId,
          autonomyLevel: 'high',
          autoRejectPermissionRequests: true,
          disableBuiltinSkills: true,
          systemPromptOverride: this.systemPrompt,
          mcpServers: this._mcpServers(),
        }, this.startTimeoutMs);
        this.replayedChunks = Array.isArray(loaded?.session?.messages) ? loaded.session.messages.length : 0;
        this._captureSessionState(loaded);
        this.sessionInitialized = true;
        this.needsHistoryPrefix = await this._loadNeedsHistory();
      } catch (error) {
        if (isSettled() || this.child !== child) throw error;
        if (error?.code === DROID_NOT_LOGGED_IN) throw error;
        this.logger.warn(`${this.logPrefix}_session_load_failed_fresh_start`, { error: safe(error) });
        this.sessionId = null;
        this.sessionInitialized = false;
        await this.store.prepareOVContext?.(this.cognitionEpoch);
        await this._openSession(child, { model, effort });
      }
    } else {
      await this._openSession(child, { model, effort });
    }

    const desiredModel = model || this.sessionModel;
    const compatibleEffort = this._resolveStartupEffort(desiredModel, effort);
    const needSettingsSync = (model && model !== this.sessionModel)
      || (compatibleEffort && compatibleEffort !== this.sessionEffort);
    if (needSettingsSync) {
      await this._applySettingsOn(child, {
        model: model || undefined,
        effort: compatibleEffort || undefined,
      });
    }
    this.appliedModel = model;
    this.appliedEffort = effort;
  }

  async _applySettingsOn(child, { model, effort }) {
    const params = {};
    if (model) params.modelId = model;
    if (effort) {
      const targetModel = model || this.resolvedModel;
      const entry = currentModelEntry({
        runtime: this.runtime,
        model: targetModel,
        resolvedModel: targetModel,
        models: this.modelCatalog,
      });
      const resolvedEffort = entry ? compatibleModelEffort(entry, effort) : effort;
      if (resolvedEffort) params.reasoningEffort = resolvedEffort;
    }
    if (Object.keys(params).length === 0) return;
    await this._requestOn(child, 'droid.update_session_settings', params, this.controlTimeoutMs);
    if (params.modelId) this.sessionModel = params.modelId;
    if (params.reasoningEffort) this.sessionEffort = params.reasoningEffort;
    if (this.rawModels.length > 0) {
      this.modelCatalog = parseDroidModels(this.rawModels, this.sessionModel);
    }
  }

  _settingsPending() {
    return (Boolean(this.model) && this.appliedModel !== this.model)
      || (Boolean(this.effort) && this.appliedEffort !== this.effort);
  }

  _promptRefused(error) {
    return !Number.isInteger(error?.code) || PROMPT_REFUSED_CODES.has(error.code);
  }

  _submitTurn(prepared, owner, { hadPrefix }) {
    const messageId = randomUUID();
    this._turnClosed();
    this.turnMessageIds.add(messageId);
    this.loopOpen = true;
    this._request('droid.add_user_message', {
      messageId,
      text: prepared.body,
      queuePlacement: 'end_of_turn',
    }, this.controlTimeoutMs).then(
      () => {
        if (this.activeOwner !== owner) return;
        this.turnAcknowledged = true;
      },
      (error) => {
        if (this.activeOwner !== owner) return;
        if (!this.turnAcknowledged && this._promptRefused(error)) {
          this._restoreUnacceptedCatchup(hadPrefix);
        }
        this._completeTurn(error);
      },
    );
  }

  // ---- steering ----------------------------------------------------------------

  _canSteer() {
    return true;
  }

  // One more droid.add_user_message for the loop that is running. The batch
  // joins the turn when Droid answers that it has queued it.
  _steerTurn(prepared, owner, items) {
    const messageId = randomUUID();
    const requestId = this.wire.nextId();
    const steer = { requestId, messageId, owner, items, prepared, taken: false, settled: false };
    this.steers.set(requestId, steer);
    this.turnMessageIds.add(messageId);
    this._requestOn(this.child, 'droid.add_user_message', {
      messageId,
      text: prepared.body,
      queuePlacement: 'end_of_turn',
    }, this.controlTimeoutMs, requestId).then(
      () => this._steerTaken(steer),
      (error) => this._steerDropped(steer, error),
    );
  }

  // Droid has the message: queued (its answer) or already read by the loop.
  _steerTaken(steer) {
    if (steer.taken || steer.settled) return;
    steer.taken = true;
    if (!this._steerAccepted(steer.owner, steer.items, steer.prepared)) steer.settled = true;
  }

  // The loop read the message: from here on it ends with that loop.
  _steerRead(steer) {
    this._steerTaken(steer);
    if (steer.settled) return;
    steer.settled = true;
    this.steers.delete(steer.requestId);
    this.loopOpen = true;
    this._clearSettleTimer();
  }

  // Droid will not run the message: it refused it, or threw its queue away
  // on an interrupt. The batch goes back to the daemon's queue.
  _steerDropped(steer, error) {
    if (steer.settled) return;
    steer.settled = true;
    this.steers.delete(steer.requestId);
    this._steerFellBack(steer.owner, steer.items, error);
    this._settleTurn();
  }

  // A turn is over when no agent loop is running and nothing steered into it
  // is still in Droid's queue: a message that arrived after the loop's last
  // read is run by Droid as a loop of its own, which this turn waits for.
  _settleTurn() {
    if (!this.turnActive || this.loopOpen) return;
    if (this.steers.size === 0) {
      this._completeTurn(this.turnFailure);
      return;
    }
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.turnActive || this.loopOpen) return;
      // Droid neither read nor discarded them: they are not coming back.
      this.logger.warn(`${this.logPrefix}_steer_never_read`, { messages: this.steers.size });
      for (const steer of [...this.steers.values()]) {
        this._steerDropped(steer, new Error('droid did not run the queued message'));
      }
    }, this.steerSettleMs);
    this.settleTimer.unref?.();
  }

  _clearSettleTimer() {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  // An answer that is still outstanding finds its turn gone and puts its
  // batch back in the queue (_steerAccepted).
  _turnClosed() {
    this._clearSettleTimer();
    this.steers.clear();
    this.turnMessageIds.clear();
    this.loopOpen = false;
    this.turnFailure = null;
    this.lastError = '';
  }

  _sendCancelNotification() {
    if (!this.child?.stdin?.writable) return;
    void this._request('droid.interrupt_session', {}, this.controlTimeoutMs).catch(() => {});
  }

  _handleAgentMessage(message) {
    const { method, params } = message;
    if (message.id !== undefined) {
      this.logger.warn(`${this.logPrefix}_interaction_declined`, { reason: 'unattended', method });
      this._recordActivity('agent.interaction_declined', {
        summary: method,
        metadata: { runtime: this.runtime, method },
      });
      if (method === 'session/request_permission') {
        const options = params?.options ?? [];
        const rejectOption = options.find((option) => String(option.kind ?? '').includes('reject'));
        this.wire.respond(this.child, message.id, {
          result: rejectOption
            ? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        });
      } else {
        this.wire.respond(this.child, message.id, {
          error: {
            code: UNATTENDED_INTERACTION_METHODS.has(method) ? -32000 : -32601,
            message: 'This unattended daemon does not support interactive requests.',
          },
        });
      }
      return;
    }

    if (method !== 'droid.session_notification') return;
    if (params?.sessionId && this.sessionId && params.sessionId !== this.sessionId) return;
    const notification = params?.notification;
    if (!notification || typeof notification !== 'object') return;
    this._handleNotification(notification);
  }

  _handleNotification(notification) {
    const kind = notification.type;
    if (kind === 'settings_updated' && notification.settings) {
      this._captureSessionState({ settings: notification.settings });
      return;
    }
    if (kind === 'droid_working_state_changed') {
      const state = notification.newState;
      this.modelWorking = state === 'thinking' || state === 'streaming_assistant_message';
      if (this.modelWorking) this.modelStartedAtMs ??= Date.now();
      else this.modelStartedAtMs = null;
      if (state === 'idle' && this.turnActive && this.cancelledOwner === this.activeOwner) {
        this._completeTurn(new Error(`${this.runtimeLabel} turn ended: cancelled`));
      }
      return;
    }
    if (kind === 'assistant_text_delta') {
      if (this.turnActive) this.turnAcknowledged = true;
      this.modelWorking = true;
      this.modelStartedAtMs ??= Date.now();
      const delta = notification.textDelta ?? notification.text;
      if (delta) this.noteText += String(delta);
      return;
    }
    if (kind === 'assistant_text_complete') {
      if (this.turnActive) this.turnAcknowledged = true;
      if (!this.noteText && typeof notification.text === 'string') {
        this.noteText = notification.text;
      }
      return;
    }
    if (kind === 'create_message' && notification.message?.role === 'user') {
      const steer = this.steers.get(notification.requestId)
        ?? [...this.steers.values()].find((entry) => entry.messageId === notification.message.id);
      if (steer) this._steerRead(steer);
      return;
    }
    if (kind === 'queued_messages_discarded') {
      const requestIds = Array.isArray(notification.drainedRequestIds)
        ? notification.drainedRequestIds
        : [notification.requestId];
      for (const requestId of requestIds) {
        const steer = this.steers.get(requestId);
        if (steer) this._steerDropped(steer, new Error('droid discarded the queued message'));
      }
      return;
    }
    if (kind === 'error') {
      if (typeof notification.message === 'string') this.lastError = notification.message;
      return;
    }
    if (kind === 'create_message' && notification.message?.role === 'assistant') {
      if (this.turnActive) this.turnAcknowledged = true;
      if (!this.noteText) {
        const fallback = extractAssistantText(notification.message);
        if (fallback) this.noteText = fallback;
      }
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_execution_started') {
      if (this.turnActive) this.turnAcknowledged = true;
      this._flushNote();
      this.modelWorking = false;
      this.modelStartedAtMs = null;
      const tool = notification.toolUse ?? notification;
      const toolId = String(tool.id ?? notification.toolUseId ?? notification.toolCallId ?? notification.callId ?? randomUUID());
      const toolName = String(tool.name ?? notification.toolName ?? 'unknown tool');
      const rawInput = tool.input ?? notification.input ?? notification.arguments ?? notification.parameters;
      const existing = this.toolStarts.get(toolId);
      const started = existing ?? { name: toolName, atMs: Date.now(), recorded: false, input: rawInput };
      started.name = toolName;
      if (rawInput !== undefined) started.input = rawInput;
      this.toolStarts.set(toolId, started);
      if (!started.recorded && (kind === 'tool_execution_started' || hasToolInput(rawInput))) {
        this._recordToolCalled(toolId, started);
      }
      return;
    }
    if (kind === 'tool_execution_phase_changed') {
      const toolId = String(notification.toolUseId ?? notification.toolCallId ?? '');
      const started = this.toolStarts.get(toolId);
      if (started && !started.recorded) this._recordToolCalled(toolId, started);
      return;
    }
    if (kind === 'tool_result' || kind === 'tool_execution_completed') {
      const toolId = String(notification.toolUseId ?? notification.toolCallId ?? notification.callId ?? notification.id ?? '');
      const started = this.toolStarts.get(toolId);
      if (started && !started.recorded) this._recordToolCalled(toolId, started);
      const toolName = started?.name ?? String(notification.toolName ?? notification.name ?? 'unknown tool');
      const durationMs = started ? Date.now() - started.atMs : undefined;
      if (started) this.toolStarts.delete(toolId);
      const failed = Boolean(notification.isError || notification.error);
      this._recordActivity('agent.tool_completed', {
        inboundSeq: this._activeSeqs().at(-1) ?? null,
        status: failed ? 'FAILED' : 'COMPLETED',
        summary: toolName,
        metadata: {
          runtime: this.runtime,
          toolId,
          toolName,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(failed
            ? { error: activityPayload(notification.error ?? notification.output ?? notification.result ?? notification.content) }
            : { output: activityPayload(notification.output ?? notification.result ?? notification.content) }),
        },
      });
      this.modelWorking = true;
      this.modelStartedAtMs = Date.now();
      return;
    }
    if (kind === 'agent_turn_completed') {
      if (!this.turnActive) return;
      // The completion of a turn that was abandoned names a message that is
      // not this turn's.
      if (typeof notification.turnId === 'string' && notification.turnId
        && !this.turnMessageIds.has(notification.turnId)) return;
      this.loopOpen = false;
      this.turnFailure ??= this._completionError(notification);
      this.lastError = '';
      this._settleTurn();
    }
  }

  // `reason` is `completed` for a turn that ran; every other value (cancelled,
  // error, model_authentication_failed, model_rate_limited, ...) is a turn
  // that did not, with the cause in the `error` notification before it.
  _completionError(notification) {
    if (this.cancelledOwner === this.activeOwner) return new Error(`${this.runtimeLabel} turn ended: cancelled`);
    const reason = typeof notification.reason === 'string' ? notification.reason : '';
    const explicit = notification.error?.message ?? notification.error;
    if (!reason || reason === 'completed') {
      return explicit ? normalizeDroidError(new Error(String(explicit))) : null;
    }
    if (reason === 'model_authentication_failed') {
      return normalizeDroidError(new Error('droid model authentication failed: not logged in'));
    }
    const detail = String(explicit ?? notification.message ?? this.lastError ?? '');
    return normalizeDroidError(new Error(
      reason === 'error' && detail ? detail : `${this.runtimeLabel} turn ended: ${reason}${detail ? `: ${detail}` : ''}`,
    ));
  }

  _recordToolCalled(toolId, started) {
    started.recorded = true;
    this._recordActivity('agent.tool_called', {
      inboundSeq: this._activeSeqs().at(-1) ?? null,
      summary: started.name,
      status: 'RUNNING',
      metadata: {
        runtime: this.runtime,
        toolId,
        toolName: started.name,
        input: activityPayload(started.input),
      },
    });
  }

  async listModels() {
    if (this.connected && this.child?.stdin?.writable) {
      try {
        const result = await this._request('droid.list_models', {}, this.controlTimeoutMs);
        if (Array.isArray(result?.models)) {
          this.rawModels = result.models;
          this.modelCatalog = parseDroidModels(this.rawModels, this.sessionModel);
        }
      } catch {}
    }
    return this.modelCatalog;
  }
}
