// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { AcpAgent } from './acp-agent.mjs';
import { agentToolServer } from './actions/api.mjs';
import { agyHandshakeProblem } from './agy-runtime.mjs';
import { agyWorkspaceOpenVikingPieces, prepareAgyGeminiDir } from './ov-isolation.mjs';
import { getRuntimeDefinition } from './runtime-catalog.mjs';

const AGY_RUNTIME = getRuntimeDefinition('agy');
const NOT_LOGGED_IN = 'AGY_NOT_LOGGED_IN';
const AGENT_TERMINATED = '⚠ Agent execution terminated due to error.';

function notLoggedIn() {
  const error = new Error('agy is not logged in: run agy and sign in, or agy acp --login');
  error.code = NOT_LOGGED_IN;
  return error;
}

// Antigravity CLI (`agy acp`) over ACP. What is its own, measured on agy
// 1.5.3 and, for steering, on 1.5.19 against a scripted model:
// - Launch and policy travel in ACP: the daemon's MCP server and the appended
//   system prompt go in session/new and again in session/load.
// - Steering: a session/prompt sent during a live turn joins that turn. agy
//   answers the earlier session/prompt at once with end_turn and hands the
//   turn to the new one; a tool call that is running is left to finish, and
//   the next model request carries its result and the new message. The turn
//   is over when the last prompt has answered (AcpAgent's accounting).
//   Antigravity's `Queued Messages` setting (`queuedMessages` in the CLI's
//   settings.json, `userSettings.queuedMessageDeliveryStrategy` in
//   config/config.json) belongs to its own message box and does not reach
//   `agy acp`: set to queue in either file, the second prompt is still
//   steered. So the config home needs no entry for it.
// - No session/prompt is sent while one from an abandoned turn is still
//   unanswered: it would join the turn that is being cancelled.
// - session/load answers success for an unknown id, so a resumed session that
//   replays nothing is a lost transcript once anything was acknowledged. With
//   nothing acknowledged yet, it just keeps the journal catch-up (base class).
// - Authentication required is an account problem, never a lost transcript.
export class AgyAgent extends AcpAgent {
  constructor(config, store, logger, options = {}) {
    super(config, store, logger, {
      ...options,
      runtimeId: AGY_RUNTIME.id,
      runtimeLabel: 'agy',
      logPrefix: 'agy',
      binConfigKey: 'agyBin',
      modelConfigKey: 'agyModel',
      modelSettingKey: 'agy_model',
      policyVersion: 'agy-acp-v1',
      midTurnPrompt: options.midTurnPrompt ?? 'steer',
    });
    this.geminiDir = null;
  }

  // The config home goes in runtimeDir, so it is rebuilt on every launch;
  // the owner's token and sessions stay reachable through its links.
  _writeRuntimeFiles() {
    const directory = this._createRuntimeDir();
    this.geminiDir = prepareAgyGeminiDir(path.join(directory, 'config-home'), process.env);
    const pieces = agyWorkspaceOpenVikingPieces(this.config.workspace);
    if (pieces.length > 0) this.logger.warn('agy_workspace_openviking_pieces', { pieces });
    return null;
  }

  _spawnArgs() {
    // Unattended like Claude's bypass; the base class still declines any
    // session/request_permission that arrives anyway.
    return ['acp', '--dangerously-skip-permissions', `--gemini-dir=${this.geminiDir}`];
  }

  _assertAgent(result) {
    const problem = agyHandshakeProblem(result);
    if (problem) throw new Error(problem);
  }

  _sessionParams() {
    const tools = agentToolServer(this.config, this.authorityToken);
    return {
      mcpServers: [{ name: 'personal_agent', command: tools.command, args: tools.args, env: [] }],
      _meta: { antigravity: { systemPrompt: { append: this.systemPrompt } } },
    };
  }

  async _loadSession(child) {
    const loaded = await super._loadSession(child);
    if (this.replayedChunks === 0 && this.syncedThroughSeq > 0) {
      throw new Error('session/load returned an empty transcript');
    }
    return loaded;
  }

  _isLoadFatal(error) {
    return error?.code === NOT_LOGGED_IN;
  }

  _normalizeError(error) {
    return /authentication required/i.test(error?.message ?? '') ? notLoggedIn() : error;
  }

  _promptBusy() {
    return this.turnActive || this.unsettledPrompts > 0;
  }

  // A failed agent loop reaches ACP only as this closing line of text and a
  // normal end_turn; the cause is in agy's own acp-server log.
  _turnEndError() {
    return this.noteText.trimEnd().endsWith(AGENT_TERMINATED)
      ? new Error('agy agent execution terminated due to error; see its acp-server log')
      : null;
  }

  // The same ids `agy models` and --model use, with the effort in the suffix.
  _captureModelOptions(result) {
    const models = result?.models;
    const available = Array.isArray(models?.availableModels) ? models.availableModels : [];
    const current = typeof models?.currentModelId === 'string' ? models.currentModelId : '';
    this.modelCatalog = available
      .filter((entry) => entry && typeof entry.modelId === 'string')
      .map((entry) => ({
        id: entry.modelId,
        ...(typeof entry.name === 'string' ? { displayName: entry.name } : {}),
        ...(entry.modelId === current ? { isDefault: true } : {}),
        effortsKnown: false,
        efforts: [],
      }));
    this.sessionModel = current;
  }

  async _applyModelOn(child, model) {
    await this._requestOn(child, 'session/set_model', {
      sessionId: this.sessionId,
      modelId: model,
    }, this.controlTimeoutMs);
    this.sessionModel = model;
  }
}
