// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { activityPayload } from './activity.mjs';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import {
  COPILOT_HEADLESS_ARGS,
  COPILOT_NOT_LOGGED_IN,
  copilotLoginProblem,
  copilotServerProblem,
  normalizeCopilotError,
  parseCopilotModels,
} from './copilot-runtime.mjs';
import { JsonRpcStdioPeer } from './jsonrpc-stdio.mjs';
import { safeError as safe } from './logger.mjs';
import { copilotWorkspaceOpenVikingPieces, prepareCopilotHome } from './ov-isolation.mjs';
import { RuntimeTurnBase } from './runtime-base.mjs';
import { compatibleModelEffort, currentModelEntry, getRuntimeDefinition } from './runtime-catalog.mjs';

const COPILOT_RUNTIME = getRuntimeDefinition('copilot');
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32603]);
// session.idle follows a session.error, and an abort unless a shell command
// that was moved to the background is still running. This is how long a
// failed or cancelled turn waits for it before it is ended anyway.
const IDLE_SETTLE_MS = 3_000;

// GitHub Copilot CLI as its headless server (`copilot --headless --stdio`):
// the JSON-RPC surface the Copilot SDK drives, with Content-Length framing.
// It is not the ACP server (`copilot --acp`), because ACP has no way into a
// live turn: there a second session/prompt cancels the running tool call and
// answers the first prompt `cancelled`. The headless server has one.
//
// Measured on Copilot CLI 1.0.117 (protocol 4) against a scripted model:
// - `session.send { sessionId, prompt }` answers `{ messageId }` at once; the
//   run is reported in `session.event` notifications and is over at the
//   `session.idle` event (`session.error` before it when it failed).
// - Steering is `session.send` with `mode: 'immediate'`: the message is put
//   before the loop's next model request, and a shell command that is still
//   running is moved to the background rather than waited for. A message that
//   arrives after the loop's last model request runs right after it, before
//   `session.idle`. Sent to an idle session it simply starts a run.
// - `session.abort` ends the run: `session.idle` with `aborted: true`.
// - Tool calls need approval unless `session.permissions.setApproveAll` is on.
//
// The conversation policy is appended to Copilot's system prompt in
// session.create / session.resume, where the daemon's MCP server is declared
// too. COPILOT_HOME is a SuperAgent-owned copy that keeps the login and the
// session files and leaves OpenViking's own pieces out (ov-isolation.mjs).
export class CopilotAgent extends RuntimeTurnBase {
  constructor(config, store, logger, options = {}) {
    super(config, store, logger, {
      runtimeId: COPILOT_RUNTIME.id,
      runtimeLabel: 'copilot',
      logPrefix: 'copilot',
      binConfigKey: 'copilotBin',
      modelConfigKey: 'copilotModel',
      modelSettingKey: 'copilot_model',
      effortConfigKey: 'copilotEffort',
      effortSettingKey: 'copilot_effort',
      policyVersion: 'copilot-headless-v1',
      ...options,
    });
    this.idleSettleMs = options.idleSettleMs ?? IDLE_SETTLE_MS;
    this.wire = new JsonRpcStdioPeer({
      label: this.runtimeLabel,
      logPrefix: this.logPrefix,
      logger,
      idPrefix: 'cop',
      framing: 'content-length',
      maxFrameBytes: this.maxLineBytes,
      defaultTimeoutMs: this.controlTimeoutMs,
      onFrame: (message) => this._answerSend(message),
      onMessage: (message) => this._handleServerMessage(message),
      onOverflow: (error, child) => {
        this.turnError = error;
        this._terminateProcessTree(child, 'SIGKILL');
      },
    });
    this.copilotHomeDir = null;
    this.rawModels = [];
    // The live turn as Copilot sees it: sends it has not answered yet (by
    // request id), whether session.idle arrived, the first failure it
    // reported, and the assistant messages whose text came in deltas.
    this.sends = new Map();
    this.idleSeen = false;
    this.turnFailure = null;
    this.streamedMessages = new Set();
    this.settleTimer = null;
    // session.abort calls of abandoned turns that have not answered yet.
    this.aborts = 0;
  }

  // ---- launch ----------------------------------------------------------------

  _agentToolEnv() {
    return agentToolEnv(this.config, this.authorityToken);
  }

  _handshakeTimeoutMessage() {
    return `${this.runtimeLabel} headless start timed out`;
  }

  _resolveCopilotHome() {
    if (this.config.dataDir) return path.join(this.config.dataDir, 'copilot', 'home');
    return path.join(this.runtimeDir, 'home');
  }

  _writeRuntimeFiles() {
    this._createRuntimeDir();
    this.copilotHomeDir = prepareCopilotHome(this._resolveCopilotHome(), process.env, {
      workspace: this.config.workspace,
    });
    const pieces = copilotWorkspaceOpenVikingPieces(this.config.workspace);
    if (pieces.length > 0) this.logger.warn('copilot_workspace_openviking_pieces', { pieces });
    return null;
  }

  _spawnArgs() {
    return [
      ...COPILOT_HEADLESS_ARGS,
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--disable-client-telemetry',
    ];
  }

  _spawnEnv() {
    return {
      ...super._spawnEnv(),
      COPILOT_HOME: this.copilotHomeDir,
      COPILOT_DISABLE_LOGIN_SHELL_ENV: '1',
      COPILOT_AUTO_UPDATE: 'false',
      COPILOT_TELEMETRY_DISABLED: 'true',
    };
  }

  // ---- wire ------------------------------------------------------------------

  async _requestOn(child, method, params, timeoutMs = this.controlTimeoutMs, id = undefined) {
    try {
      return await this.wire.request(child, method, params, timeoutMs, id);
    } catch (error) {
      throw normalizeCopilotError(error);
    }
  }

  _request(method, params, timeoutMs) {
    return this._requestOn(this.child, method, params, timeoutMs);
  }

  // ---- session ---------------------------------------------------------------

  // What session.create and session.resume share. Nothing here asks the
  // server to call back for a permission, an answer or a form: this daemon is
  // unattended, and tool calls are approved as a whole further down.
  _sessionConfig({ model }) {
    const tools = agentToolServer(this.config, this.authorityToken);
    return {
      clientName: 'ov-superagent',
      ...(model ? { model } : {}),
      workingDirectory: this.config.workspace,
      streaming: true,
      requestPermission: false,
      requestUserInput: false,
      requestElicitation: false,
      // The owner's own Copilot configuration (MCP servers, skills, plugins in
      // the filtered COPILOT_HOME) loads as it does in the terminal.
      enableConfigDiscovery: true,
      systemMessage: { mode: 'append', content: this.systemPrompt },
      mcpServers: {
        personal_agent: { type: 'stdio', command: tools.command, args: tools.args, env: {}, tools: ['*'] },
      },
      envValueMode: 'direct',
    };
  }

  async _assertLoggedIn(child) {
    const problem = copilotLoginProblem(await this._requestOn(child, 'auth.getStatus', {}, this.startTimeoutMs));
    if (problem) throw problem;
  }

  _captureSession(result) {
    const state = result?.modelState;
    if (typeof state?.modelId === 'string') this.sessionModel = state.modelId;
    this.sessionEffort = typeof state?.reasoningEffort === 'string' ? state.reasoningEffort : '';
  }

  async _openSession(child, settings) {
    const created = await this._requestOn(child, 'session.create', this._sessionConfig(settings), this.startTimeoutMs);
    if (typeof created?.sessionId !== 'string' || !created.sessionId) {
      throw new Error(`${this.runtimeLabel} session.create returned no session id`);
    }
    this.sessionId = created.sessionId;
    this.sessionInitialized = true;
    this.resumeRequested = false;
    this.needsHistoryPrefix = true;
    this._captureSession(created);
  }

  // How much of a transcript a resumed session has: none means the journal
  // has to be replayed into it (RuntimeTurnBase._loadNeedsHistory).
  async _transcriptSize(child) {
    try {
      const history = await this._requestOn(child, 'session.getMessages', { sessionId: this.sessionId }, this.startTimeoutMs);
      if (!Array.isArray(history?.events)) return null;
      return history.events.filter((event) => event?.type === 'user.message' || event?.type === 'assistant.message').length;
    } catch (error) {
      this.logger.warn(`${this.logPrefix}_history_unavailable`, { error: safe(error) });
      return null;
    }
  }

  async _onChildConnected(child, { model, effort, isSettled }) {
    const ping = await this._requestOn(child, 'ping', { message: 'ov-superagent' }, this.startTimeoutMs);
    const problem = copilotServerProblem(ping);
    if (problem) throw new Error(problem);
    await this._assertLoggedIn(child);

    if (this.resumeRequested && this.sessionId) {
      try {
        const resumed = await this._requestOn(child, 'session.resume', {
          sessionId: this.sessionId,
          ...this._sessionConfig({ model }),
        }, this.startTimeoutMs);
        this._captureSession(resumed);
        this.replayedChunks = await this._transcriptSize(child);
        this.sessionInitialized = true;
        this.needsHistoryPrefix = await this._loadNeedsHistory();
      } catch (error) {
        if (isSettled() || this.child !== child) throw error;
        if (error?.code === COPILOT_NOT_LOGGED_IN) throw error;
        this.logger.warn(`${this.logPrefix}_session_load_failed_fresh_start`, { error: safe(error) });
        this.sessionId = null;
        this.sessionInitialized = false;
        await this.store.prepareOVContext?.(this.cognitionEpoch);
        await this._openSession(child, { model });
      }
    } else {
      await this._openSession(child, { model });
    }

    // The --no-custom-instructions launch flag does not reach a headless
    // session; this option is what keeps AGENTS.md and the like out of it.
    await this._requestOn(child, 'session.options.update', {
      sessionId: this.sessionId,
      skipCustomInstructions: true,
    }, this.startTimeoutMs);
    await this._requestOn(child, 'session.permissions.setApproveAll', {
      sessionId: this.sessionId,
      enabled: true,
    }, this.startTimeoutMs);
    await this._refreshModels(child);
    this._assertModelListed(model);
    this.appliedModel = model;
    if (effort) await this._applyEffortOn(child, effort, { strict: false });
    this.appliedEffort = effort;
  }

  // ---- models and effort -------------------------------------------------------

  // The session's own list covers models a provider configuration added; the
  // account-wide list is the fallback. Neither is needed to run a turn.
  async _refreshModels(child) {
    for (const [method, params, field] of [
      ['session.model.list', { sessionId: this.sessionId }, 'list'],
      ['models.list', {}, 'models'],
    ]) {
      try {
        const result = await this._requestOn(child, method, params, this.controlTimeoutMs);
        if (Array.isArray(result?.[field])) {
          this.rawModels = result[field];
          this.modelCatalog = parseCopilotModels(this.rawModels, this.sessionModel);
          return;
        }
      } catch (error) {
        if (this.child !== child) return;
        this.logger.debug?.(`${this.logPrefix}_model_list_unavailable`, { method, error: safe(error) });
      }
    }
  }

  // The headless server takes any model id and any effort level without
  // checking them (a turn then fails with `Model "x" is not available`), so
  // the check against its own list is made here. No list, no check.
  _assertModelListed(model) {
    if (!model || this.modelCatalog.length === 0) return;
    if (this.modelCatalog.some((entry) => entry.id === model)) return;
    const error = new Error(`Unknown model: ${model}`);
    error.code = 'MODEL_UNAVAILABLE';
    throw error;
  }

  async listModels() {
    if (this.connected && this.sessionId && this.child?.stdin?.writable) await this._refreshModels(this.child);
    return this.modelCatalog;
  }

  _modelEntry(model = this.resolvedModel) {
    return currentModelEntry({ runtime: this.runtime, model, resolvedModel: model, models: this.modelCatalog });
  }

  // The level to ask Copilot for: the requested one, the model's nearest when
  // it does not have that one, or none when the model takes no effort.
  _effortFor(model, effort) {
    if (!effort) return '';
    const compatible = compatibleModelEffort(this._modelEntry(model), effort);
    return compatible === undefined ? effort : compatible ?? '';
  }

  async _switchModel(child, model, effort) {
    const result = await this._requestOn(child, 'session.model.switchTo', {
      sessionId: this.sessionId,
      modelId: model,
      ...(effort ? { reasoningEffort: effort } : {}),
    }, this.controlTimeoutMs);
    this.sessionModel = typeof result?.modelState?.modelId === 'string' ? result.modelState.modelId : model;
    this.sessionEffort = typeof result?.modelState?.reasoningEffort === 'string'
      ? result.modelState.reasoningEffort
      : effort;
    this.modelCatalog = this.modelCatalog.map(({ isDefault, ...entry }) => (
      entry.id === this.sessionModel ? { ...entry, isDefault: true } : entry
    ));
  }

  _markNoEffort(model) {
    this.modelCatalog = this.modelCatalog.map((entry) => (
      entry.id === model ? { ...entry, effortsKnown: true, efforts: [] } : entry
    ));
  }

  // A model that refuses the effort is remembered as taking none. Only a
  // request for the effort alone (`strict`) reports the refusal.
  async _applyEffortOn(child, effort, { strict = false } = {}) {
    const model = this.resolvedModel;
    const target = this._effortFor(model, effort);
    if (!model || !target || target === this.sessionEffort) return;
    try {
      await this._switchModel(child, model, target);
    } catch (error) {
      if (error?.code !== 'UNSUPPORTED_REASONING_EFFORT') throw error;
      this._markNoEffort(model);
      if (strict) throw error;
    }
  }

  async _applySettingsOn(child, { model, effort }) {
    const modelChanged = Boolean(model) && this.appliedModel !== model;
    if (modelChanged) {
      if (!this.modelCatalog.some((entry) => entry.id === model)) await this._refreshModels(child);
      this._assertModelListed(model);
      const target = this._effortFor(model, effort);
      try {
        await this._switchModel(child, model, target);
      } catch (error) {
        if (error?.code !== 'UNSUPPORTED_REASONING_EFFORT' || !target) throw error;
        this._markNoEffort(model);
        await this._switchModel(child, model, '');
      }
      this.appliedModel = model;
      this.appliedEffort = effort;
      return;
    }
    if (effort !== undefined && this.appliedEffort !== effort) {
      await this._applyEffortOn(child, effort, { strict: true });
      this.appliedEffort = effort;
    }
  }

  _settingsPending() {
    if (Boolean(this.model) && this.appliedModel !== this.model) return true;
    if (!this.effort || this.appliedEffort === this.effort) return false;
    const entry = this._modelEntry();
    return !entry || entry.effortsKnown === false || entry.efforts.length > 0;
  }

  // ---- turns -------------------------------------------------------------------

  // No new run while an abandoned turn's abort is still on its way: its
  // session.idle would be read as the end of the new one.
  _promptBusy() {
    return this.turnActive || this.aborts > 0;
  }

  _promptRefused(error) {
    return !Number.isInteger(error?.code) || PROMPT_REFUSED_CODES.has(error.code);
  }

  // session.send answers `{ messageId }` when Copilot has taken the message.
  // Where that answer stands relative to session.idle on the pipe decides
  // which run the message belongs to, so it is read as its frame arrives
  // (_answerSend) and not when its promise gets to run.
  _send(body, mode, onTaken, onRefused) {
    const id = this.wire.nextId();
    const send = { onTaken, onRefused };
    this.sends.set(id, send);
    this._requestOn(this.child, 'session.send', {
      sessionId: this.sessionId,
      prompt: body,
      ...(mode ? { mode } : {}),
    }, this.controlTimeoutMs, id).catch((error) => {
      // No answer came at all: a timeout, or the process is gone.
      if (this.sends.get(id) !== send) return;
      this.sends.delete(id);
      onRefused(error);
    });
  }

  _answerSend(message) {
    if (message.id === undefined || message.method !== undefined) return;
    const send = this.sends.get(message.id);
    if (!send) return;
    this.sends.delete(message.id);
    if (!message.error) {
      send.onTaken(message.result);
      return;
    }
    const error = new Error(message.error.message || `${this.runtimeLabel} rpc error`);
    error.code = message.error.code;
    send.onRefused(normalizeCopilotError(error));
  }

  _submitTurn(prepared, owner, { hadPrefix }) {
    this._turnClosed();
    this._send(prepared.body, null, () => {
      if (this.activeOwner !== owner) return;
      this.turnAcknowledged = true;
      // An idle read before this answer belonged to the run before it.
      this.idleSeen = false;
    }, (error) => {
      if (this.activeOwner !== owner) return;
      if (!this.turnAcknowledged && this._promptRefused(error)) this._restoreUnacceptedCatchup(hadPrefix);
      this._completeTurn(error);
    });
  }

  _canSteer() {
    return this.aborts === 0;
  }

  // `mode: 'immediate'` puts the message into the run in progress. The batch
  // joins the turn when Copilot answers that it took the message.
  _steerTurn(prepared, owner, items) {
    this._send(prepared.body, 'immediate', () => {
      if (!this._steerAccepted(owner, items, prepared)) return;
      // Taken after the run had gone idle: it is a run of its own, and the
      // turn lasts until that one is idle too.
      this.idleSeen = false;
    }, (error) => {
      this._steerFellBack(owner, items, error);
      if (this.activeOwner === owner) this._settleTurn();
    });
  }

  // The turn is over at session.idle, once every send has been answered: a
  // message Copilot takes after that idle starts a run that ends with its own.
  _settleTurn() {
    if (!this.turnActive || !this.idleSeen || this.sends.size > 0) return;
    this._completeTurn(this.turnFailure);
  }

  // A turn that failed or was cancelled ends at session.idle like any other,
  // but does not wait for it for long.
  _settleSoon() {
    if (this.settleTimer) return;
    const owner = this.activeOwner;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.activeOwner !== owner) return;
      this.idleSeen = true;
      this._settleTurn();
    }, this.idleSettleMs);
    this.settleTimer.unref?.();
  }

  _turnClosed() {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.idleSeen = false;
    this.turnFailure = null;
    this.streamedMessages.clear();
  }

  _sendCancelNotification() {
    if (!this.child?.stdin?.writable) return;
    // A turn that was abandoned (interruptTurn) is no longer active here.
    const abandoned = !this.turnActive;
    if (abandoned) this.aborts += 1;
    this._request('session.abort', { sessionId: this.sessionId }, this.controlTimeoutMs)
      .catch(() => {})
      .finally(() => {
        if (!abandoned) return;
        this.aborts -= 1;
        this._drain();
        this._notifyAvailable();
      });
  }

  // ---- inbound ---------------------------------------------------------------

  _handleServerMessage(message) {
    const { method, params } = message;
    if (message.id !== undefined) {
      // userInput.request, permission.request, exitPlanMode.request, ...: none
      // was asked for, and nobody is here to answer.
      this.logger.warn(`${this.logPrefix}_interaction_declined`, { reason: 'unattended', method });
      this._recordActivity('agent.interaction_declined', {
        summary: method,
        metadata: { runtime: this.runtime, method },
      });
      this.wire.respond(this.child, message.id, {
        error: { code: -32601, message: 'This unattended daemon does not support this request.' },
      });
      return;
    }
    if (method !== 'session.event') return;
    if (params?.sessionId && this.sessionId && params.sessionId !== this.sessionId) return;
    const event = params?.event;
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
    this._handleEvent(event.type, event.data ?? {});
  }

  _modelIsWorking() {
    if (this.modelWorking || !this.turnActive) return;
    this.modelWorking = true;
    this.modelStartedAtMs = Date.now();
  }

  _handleEvent(type, data) {
    if (type === 'session.model_change') {
      if (typeof data.newModel === 'string') this.sessionModel = data.newModel;
      this.sessionEffort = typeof data.reasoningEffort === 'string' ? data.reasoningEffort : '';
      return;
    }
    if (!this.turnActive) return;
    if (type === 'user.message' || type === 'assistant.turn_start') {
      this.turnAcknowledged = true;
      this._modelIsWorking();
      return;
    }
    if (type === 'assistant.message_delta') {
      this.turnAcknowledged = true;
      this._modelIsWorking();
      if (typeof data.messageId === 'string') this.streamedMessages.add(data.messageId);
      if (typeof data.deltaContent === 'string') this.noteText += data.deltaContent;
      return;
    }
    if (type === 'assistant.message') {
      this.turnAcknowledged = true;
      // Its text already came in deltas when streaming reached this client.
      if (!this.streamedMessages.delete(data.messageId) && typeof data.content === 'string') {
        this.noteText += data.content;
      }
      return;
    }
    if (type === 'tool.execution_start') {
      this.turnAcknowledged = true;
      this._flushNote();
      this.modelWorking = false;
      this.modelStartedAtMs = null;
      const toolId = String(data.toolCallId ?? randomUUID());
      const toolName = String(data.mcpToolName ?? data.toolName ?? 'unknown tool');
      this.toolStarts.set(toolId, { name: toolName, atMs: Date.now() });
      this._recordActivity('agent.tool_called', {
        inboundSeq: this._activeSeqs().at(-1) ?? null,
        summary: String(data.toolTitle ?? toolName),
        status: 'RUNNING',
        metadata: {
          runtime: this.runtime,
          toolId,
          toolName,
          input: activityPayload(data.arguments),
        },
      });
      return;
    }
    if (type === 'tool.execution_complete') {
      const toolId = String(data.toolCallId ?? '');
      const started = this.toolStarts.get(toolId);
      if (!started) return;
      this.toolStarts.delete(toolId);
      const failed = data.success === false;
      this._recordActivity('agent.tool_completed', {
        inboundSeq: this._activeSeqs().at(-1) ?? null,
        status: failed ? 'FAILED' : 'COMPLETED',
        summary: started.name,
        metadata: {
          runtime: this.runtime,
          toolId,
          toolName: started.name,
          durationMs: Date.now() - started.atMs,
          ...(failed
            ? { error: activityPayload(data.error?.message ?? data.error ?? data.result?.content) }
            : { output: activityPayload(data.result?.content ?? data.result) }),
        },
      });
      this._modelIsWorking();
      return;
    }
    if (type === 'session.error') {
      const error = new Error(String(data.message || `${this.runtimeLabel} session error`));
      error.errorType = data.errorType;
      this.turnFailure ??= normalizeCopilotError(error);
      this._settleSoon();
      return;
    }
    const cancelled = this.cancelledOwner === this.activeOwner;
    if (type === 'abort') {
      if (!cancelled) return;
      this.turnFailure = new Error(`${this.runtimeLabel} turn ended: cancelled`);
      this._settleSoon();
      return;
    }
    if (type === 'session.idle') {
      // An aborted idle nobody here asked for is the end of an earlier run.
      if (data.aborted === true && !cancelled) return;
      if (cancelled) this.turnFailure = new Error(`${this.runtimeLabel} turn ended: cancelled`);
      this.idleSeen = true;
      this._settleTurn();
    }
  }
}
