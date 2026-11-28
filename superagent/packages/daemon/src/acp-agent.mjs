// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { safeError as safe } from './logger.mjs';
import { activityPayload } from './activity.mjs';
import { agentToolEnv } from './actions/api.mjs';
import { JsonRpcStdioPeer } from './jsonrpc-stdio.mjs';
import { RuntimeTurnBase, sanitizeRuntimeEnv } from './runtime-base.mjs';

export { sanitizeRuntimeEnv as sanitizeOpencodeEnv };

// JSON-RPC parse/request/method/params errors, and ACP's auth-required and
// resource-not-found: answered without running the prompt. -32603 is excluded
// because ACP servers like OpenCode return it for provider failures after the
// user message is already in the transcript.
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32000, -32002]);

// Updates that prove a turn ran. Others (available_commands_update,
// config_option_update) arrive on their own after session/new.
const TURN_UPDATE_KINDS = new Set([
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update',
]);

function hasToolInput(rawInput) {
  return rawInput != null && (typeof rawInput !== 'object' || Object.keys(rawInput).length > 0);
}

// Agent Client Protocol (nd-JSON JSON-RPC over stdio) on top of the runtime
// base: initialize, session/new and session/load, session/prompt,
// session/cancel, and session/update turned into activity records. A CLI's
// own file (opencode.mjs, agy.mjs, copilot.mjs) adds its launch line, its
// session parameters, its identity check and its model calls.
//
// ACP has no method for input into a live turn, and what an agent does with a
// second session/prompt while one is running is not in the specification:
// OpenCode and Antigravity fold it into the running turn, Copilot's ACP
// server cancels the running tool call and starts over with both messages.
// So the default is `midTurnPrompt: 'queue'` (never send one), and a CLI
// declares 'steer' only once that behaviour has been measured on its binary.
// Every session/prompt answers when the turn it belongs to is over, so with
// steering a turn ends when the last of its prompts has answered. If an agent
// does not fold the prompt in but runs it afterwards, or refuses it, the
// same accounting still ends the turn correctly: the first case is one longer
// turn, the second puts the batch back at the head of the queue.
export class AcpAgent extends RuntimeTurnBase {
  constructor(config, store, logger, options = {}) {
    super(config, store, logger, options);
    this.midTurnPrompt = options.midTurnPrompt === 'steer' ? 'steer' : 'queue';
    this.wire = new JsonRpcStdioPeer({
      label: this.runtimeLabel,
      logPrefix: this.logPrefix,
      logger,
      idPrefix: options.rpcPrefix ?? 'oc',
      maxFrameBytes: this.maxLineBytes,
      defaultTimeoutMs: this.controlTimeoutMs,
      onMessage: (message) => this._handleAgentMessage(message),
      onOverflow: (error, child) => {
        this.turnError = error;
        this._terminateProcessTree(child, 'SIGKILL');
      },
    });
    // The session/load in progress, tied to its process so that a dead
    // process's cleanup cannot end a newer load's replay.
    this.replay = null;
    this.replayedChunks = null;
    // session/prompt calls not answered yet: those of the live turn, and all
    // of them (an abandoned turn's prompt answers after the turn is gone).
    this.turnPrompts = 0;
    this.unsettledPrompts = 0;
    this.turnFailure = null;
  }

  // ---- wire ------------------------------------------------------------------

  // An error a CLI words its own way (not signed in) gets its code here.
  _normalizeError(error) {
    return error;
  }

  async _requestOn(child, method, params, timeoutMs = this.controlTimeoutMs) {
    try {
      return await this.wire.request(child, method, params, timeoutMs);
    } catch (error) {
      throw this._normalizeError(error);
    }
  }

  _request(method, params, timeoutMs) {
    return this._requestOn(this.child, method, params, timeoutMs);
  }

  _agentToolEnv() {
    return agentToolEnv(this.config, this.authorityToken);
  }

  _handshakeTimeoutMessage() {
    return `${this.runtimeLabel} ACP start timed out`;
  }

  _initializeParams() {
    return {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ov-superagent', version: '1' },
    };
  }

  _assertAgent() {
    // Subclasses validate agentInfo / capabilities when required.
  }

  _sessionParams() {
    return { mcpServers: [] };
  }

  _isLoadFatal() {
    return false;
  }

  _captureModelOptions() {
    // Subclasses parse available models and effort capabilities.
  }

  async _applyModelOn() {
    // Subclasses issue session/set_config_option or session/set_model.
  }

  async _applySettingsOn(child, { model, effort }) {
    if (model && this.appliedModel !== model) {
      await this._applyModelOn(child, model);
      this.appliedModel = model;
    }
    if (typeof this._applyEffortOn === 'function' && effort !== undefined && this.appliedEffort !== effort) {
      await this._applyEffortOn(child, effort);
      this.appliedEffort = effort;
    }
  }

  async _onChildConnected(child, { model, effort, isSettled }) {
    const result = await this._requestOn(child, 'initialize', this._initializeParams(), this.startTimeoutMs);
    this._assertAgent(result);
    if (this.resumeRequested && this.sessionId) {
      try {
        const loaded = await this._loadSession(child);
        this._captureModelOptions(loaded);
        this.sessionInitialized = true;
        this.needsHistoryPrefix = await this._loadNeedsHistory();
      } catch (error) {
        if (isSettled() || this.child !== child) throw error;
        if (this._isLoadFatal(error)) throw error;
        this.logger.warn(`${this.logPrefix}_session_load_failed_fresh_start`, { error: safe(error) });
        this.sessionId = null;
        this.sessionInitialized = false;
        await this.store.prepareOVContext?.(this.cognitionEpoch);
        await this._openSession(child);
      }
    } else {
      await this._openSession(child);
    }
    // Apply configured model/effort before the stability window resolves start().
    if (model) await this._applyModelOn(child, model);
    this.appliedModel = model;
    if (typeof this._applyEffortOn === 'function' && effort) {
      await this._applyEffortOn(child, effort);
    }
    this.appliedEffort = effort;
  }

  async _loadSession(child) {
    const replay = { child, chunks: 0 };
    this.replay = replay;
    try {
      const loaded = await this._requestOn(child, 'session/load', {
        sessionId: this.sessionId,
        cwd: this.config.workspace,
        ...this._sessionParams(),
      });
      this.replayedChunks = replay.chunks;
      return loaded;
    } finally {
      if (this.replay === replay) this.replay = null;
    }
  }

  async _openSession(child) {
    const created = await this._requestOn(child, 'session/new', {
      cwd: this.config.workspace,
      ...this._sessionParams(),
    });
    if (!created?.sessionId) throw new Error(`${this.runtimeLabel} session/new returned no session id`);
    this.sessionId = created.sessionId;
    this.sessionInitialized = true;
    this.resumeRequested = false;
    this.needsHistoryPrefix = true;
    this._captureModelOptions(created);
  }

  _submitTurn(prepared, owner, { hadPrefix }) {
    this.turnPrompts = 0;
    this.turnFailure = null;
    this._prompt(owner, prepared.body, { hadPrefix });
  }

  _canSteer() {
    return this.midTurnPrompt === 'steer' && this.turnPrompts > 0 && !this.settingsUpdate;
  }

  // A second session/prompt on the live turn. ACP acknowledges a prompt only
  // by answering it when the turn ends, so writing it is what puts the batch
  // into the turn; a refusal that comes back takes it out again.
  _steerTurn(prepared, owner, items) {
    if (!this._steerAccepted(owner, items, prepared)) return;
    this._prompt(owner, prepared.body, { steer: items });
  }

  _prompt(owner, body, { hadPrefix = false, steer = null } = {}) {
    this.turnPrompts += 1;
    this.unsettledPrompts += 1;
    // session/prompt resolves when the turn ends; a non-finite timeout avoids
    // 32-bit setTimeout overflow.
    this._request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: body }],
    }, Infinity).then(
      (result) => this._promptSettled(owner, { result, hadPrefix, steer }),
      (error) => this._promptSettled(owner, { error, hadPrefix, steer }),
    );
  }

  _promptSettled(owner, { result, error, hadPrefix, steer }) {
    this.unsettledPrompts -= 1;
    if (this.activeOwner !== owner) {
      // The prompt of a turn that is already gone (abandoned, or its process
      // replaced): whatever waited for it to answer can go now.
      this._drain();
      this._notifyAvailable();
      return;
    }
    this.turnPrompts -= 1;
    if (error && steer && this._promptRefused(error)) {
      // Answered without being run: the batch is not in the transcript.
      this._steerFellBack(owner, steer, error);
    } else if (error) {
      if (!steer && !this.turnAcknowledged && this._promptRefused(error)) {
        this._restoreUnacceptedCatchup(hadPrefix);
      }
      this.turnFailure ??= error;
    } else {
      const stopReason = this.cancelledOwner === owner ? 'cancelled' : result?.stopReason;
      // An agent may end an earlier prompt as `cancelled` when a later one
      // takes the turn over (Copilot's ACP server does): with a prompt still
      // open and no cancel sent, that is a hand-over and not a failure.
      const handedOver = stopReason === 'cancelled' && this.turnPrompts > 0 && this.cancelledOwner !== owner;
      if (stopReason && stopReason !== 'end_turn' && !handedOver) {
        this.turnFailure ??= new Error(`${this.runtimeLabel} turn ended: ${stopReason}`);
      }
    }
    // A prompt that is still open owns the rest of the turn.
    if (this.turnPrompts > 0) return;
    this._completeTurn(this.turnFailure ?? this._turnEndError());
  }

  _turnClosed() {
    this.turnPrompts = 0;
    this.turnFailure = null;
  }

  _turnEndError() {
    return null;
  }

  _promptRefused(error) {
    return !Number.isInteger(error?.code) || PROMPT_REFUSED_CODES.has(error.code);
  }

  _sendCancelNotification() {
    this.wire.notify(this.child, 'session/cancel', { sessionId: this.sessionId });
  }

  _handleAgentMessage(message) {
    const { method, params } = message;
    if (message.id !== undefined && method === 'session/request_permission') {
      this.logger.warn(`${this.logPrefix}_interaction_declined`, { reason: 'unattended' });
      this._recordActivity('agent.interaction_declined', {
        summary: 'session/request_permission',
        metadata: { runtime: this.runtime, method: 'session/request_permission' },
      });
      const options = params?.options ?? [];
      const rejectOption = options.find((option) => String(option.kind ?? '').includes('reject'));
      this.wire.respond(this.child, message.id, {
        result: rejectOption
          ? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
          : { outcome: { outcome: 'cancelled' } },
      });
      return;
    }
    if (message.id !== undefined) {
      this.wire.respond(this.child, message.id, {
        error: { code: -32601, message: 'This unattended daemon does not support this request.' },
      });
      return;
    }
    if (method !== 'session/update') {
      this._handleCustomNotification?.(method, params);
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    if (params.sessionId && this.sessionId && params.sessionId !== this.sessionId) return;
    this._handleSessionUpdate(update);
  }

  _handleSessionUpdate(update) {
    const kind = update.sessionUpdate;
    if (this.replay) {
      if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') this.replay.chunks += 1;
      return;
    }
    if (this.turnActive && TURN_UPDATE_KINDS.has(kind)) this.turnAcknowledged = true;
    if (kind === 'config_option_update') {
      this._handleConfigOptionUpdate?.(update);
      return;
    }
    if (kind === 'agent_thought_chunk') {
      if (!this.modelWorking && this.turnActive) {
        this.modelWorking = true;
        this.modelStartedAtMs = Date.now();
      }
      return;
    }
    if (kind === 'agent_message_chunk') {
      if (!this.modelWorking && this.turnActive) {
        this.modelWorking = true;
        this.modelStartedAtMs = Date.now();
      }
      const text = update.content?.text;
      if (text) this.noteText += String(text);
      return;
    }
    if (kind === 'tool_call') {
      this._flushNote();
      this.modelWorking = false;
      this.modelStartedAtMs = null;
      const toolCallId = String(update.toolCallId ?? randomUUID());
      const started = {
        name: this._toolName(update),
        atMs: Date.now(),
        recorded: false,
      };
      this.toolStarts.set(toolCallId, started);
      if (update.status !== 'pending' && hasToolInput(update.rawInput)) {
        this._recordToolCalled(toolCallId, started, update);
      }
      return;
    }
    if (kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? '');
      const started = this.toolStarts.get(toolCallId);
      if (started && !started.recorded && update.status !== 'pending') {
        this._recordToolCalled(toolCallId, started, update);
      }
      const outcome = started ? this._toolOutcome(update) : null;
      if (outcome) {
        this.toolStarts.delete(toolCallId);
        const failed = outcome === 'failed';
        this._recordActivity('agent.tool_completed', {
          inboundSeq: this._activeSeqs().at(-1) ?? null,
          status: failed ? 'FAILED' : 'COMPLETED',
          summary: started.name,
          metadata: {
            runtime: this.runtime,
            toolId: toolCallId,
            toolName: started.name,
            durationMs: Date.now() - started.atMs,
            ...(failed
              ? { error: activityPayload(update.error ?? this._toolOutput(update)) }
              : { output: activityPayload(this._toolOutput(update)) }),
          },
        });
        this.modelWorking = true;
        this.modelStartedAtMs = Date.now();
      }
    }
  }

  _toolName(update) {
    return String(update.name ?? update.title ?? 'unknown tool');
  }

  _toolOutcome(update) {
    if (update.status === 'failed' || update.status === 'error' || update.error) return 'failed';
    return update.status === 'completed' ? 'completed' : null;
  }

  _toolOutput(update) {
    return Array.isArray(update.content) && update.content.length > 0 ? update.content : update.rawOutput ?? update.content;
  }

  _recordToolCalled(toolCallId, started, update) {
    started.recorded = true;
    this._recordActivity('agent.tool_called', {
      inboundSeq: this._activeSeqs().at(-1) ?? null,
      summary: String(update.title ?? started.name),
      status: 'RUNNING',
      metadata: {
        runtime: this.runtime,
        toolId: toolCallId,
        toolName: started.name,
        input: activityPayload(update.rawInput),
      },
    });
  }
}
