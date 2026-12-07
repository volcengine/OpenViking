// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import { agyCanSteer, agyHandshakeProblem } from './agy-runtime.mjs';
import { safeError as safe } from './logger.mjs';
import { OpencodeAgent, sanitizeOpencodeEnv } from './opencode.mjs';
import { agyWorkspaceOpenVikingPieces, prepareAgyGeminiDir } from './ov-isolation.mjs';
import { getRuntimeDefinition } from './runtime-catalog.mjs';
import { deliveryItem } from './runtime-input.mjs';

const AGY_RUNTIME = getRuntimeDefinition('agy');
const NOT_LOGGED_IN = 'AGY_NOT_LOGGED_IN';
export const AGENT_TERMINATED = '⚠ Agent execution terminated due to error.';

function notLoggedIn() {
  const error = new Error('agy is not logged in: run agy and sign in, or agy acp --login');
  error.code = NOT_LOGGED_IN;
  return error;
}

// Antigravity CLI (`agy acp`) speaks the same ACP shape OpencodeAgent drives.
// Where it differs from OpenCode, measured on agy 1.5.21 unless noted:
// - Launch and policy travel in ACP: the daemon's MCP server and the appended
//   system prompt go in session/new and again in session/load.
// - A session/prompt sent during a live turn takes the turn over: the older
//   prompt resolves end_turn within milliseconds, running tools keep running,
//   and the newer one resolves when the turn really ends, its answer covering
//   both. The model reads the new input at its next step. So input arriving
//   mid-turn is steered in as another prompt; an agy older than 1.5.20 gets
//   it as the next turn.
// - A prompt sent while a session/cancel is still settling is refused with
//   -32603. So nothing is steered into a turn being cancelled, and after
//   interruptTurn nothing new is sent until every earlier prompt has settled.
// - session/load of an unknown id fails with -32002, and the base class opens
//   a fresh session. agy 1.5.3 answers success, so a resumed session that
//   replays nothing counts as a lost transcript once anything was
//   acknowledged. With nothing acknowledged yet, it just keeps the journal
//   catch-up (base class).
// - Authentication required (measured on 1.5.3) is an account problem, never
//   a lost transcript.
export class AgyAgent extends OpencodeAgent {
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
    });
    this.geminiDir = null;
    this.openPrompts = 0;
    this.agentVersion = '';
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

  _spawnEnv() {
    return sanitizeOpencodeEnv(process.env, this._larkProfile(),
      agentToolEnv(this.config, this.authorityToken), this.config);
  }

  _assertAgent(result) {
    const problem = agyHandshakeProblem(result);
    if (problem) throw new Error(problem);
    // An older agy still runs; it only takes mid-turn input as the next turn.
    this.agentVersion = result?.agentInfo?.version ?? '';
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

  async _requestOn(child, method, params, timeoutMs) {
    try {
      return await super._requestOn(child, method, params, timeoutMs);
    } catch (error) {
      throw /authentication required/i.test(error?.message ?? '') ? notLoggedIn() : error;
    }
  }

  _request(method, params, timeoutMs) {
    const pending = super._request(method, params, timeoutMs);
    if (method !== 'session/prompt') return pending;
    this.openPrompts += 1;
    // Runs before the base class's handler. An abandoned turn ends here, with
    // no _completeTurn to drain what arrived while it was still settling.
    const settled = () => {
      this.openPrompts -= 1;
      if (this.turnActive) return;
      this._drain();
      this._notifyAvailable();
    };
    pending.then(settled, settled);
    return pending;
  }

  _promptBusy() {
    return this.turnActive || this.openPrompts > 0;
  }

  // Mid-turn input goes into the live turn as a newer session/prompt when agy
  // can take it there; otherwise it waits in the queue (base class), and never
  // goes ahead of input already waiting there.
  deliverBatch(items) {
    if (this.stopping || !Array.isArray(items) || items.length === 0 || this.queue.length > 0
      || !this._canSteer()) {
      return super.deliverBatch(items);
    }
    this._steerBatch(items.map(deliveryItem));
    return true;
  }

  // Never into a turn being cancelled (agy refuses the prompt). One steer at a
  // time: the next waits until agy has let go of the prompt before this one,
  // so a refused steer can only hand the turn back to that prompt.
  _canSteer() {
    const steer = this.decidingPrompt;
    return this.turnActive && Boolean(this.activeOwner) && this.cancelledOwner !== this.activeOwner
      && !this.settingsUpdate && this.connected && Boolean(this.child?.stdin?.writable)
      && Boolean(this.sessionId) && !(steer?.previous && !steer.previous.outcome)
      && agyCanSteer(this.agentVersion);
  }

  // The steer becomes the prompt that decides the turn. Its agent.steered row
  // waits until agy is seen to take it, so a refused steer never shows its
  // inputs as part of this turn.
  hasTurnInput(seq) {
    const prompt = this.decidingPrompt;
    if (prompt?.steered && prompt.items.some((item) => item.seq === seq)) return false;
    return super.hasTurnInput(seq);
  }

  _steerBatch(items) {
    const notice = this.turnNotice;
    let prepared;
    try {
      prepared = this._bodyFor(items);
    } catch (error) {
      this._failItems(items, error);
      return;
    }
    const input = items.map((item) => item.text).join('\n');
    const previous = this.decidingPrompt;
    previous.next = this._sendPrompt(this.activeOwner, prepared.body, {
      previous,
      // The turn's catch-up, put back if a refusal of this steer ends it.
      hadPrefix: previous.hadPrefix,
      items,
      notice,
      deliveredThroughSeq: this.deliveredThroughSeq,
      steered: {
        inboundSeq: prepared.seqs.at(-1) ?? null,
        summary: input,
        metadata: {
          runtime: this.runtime,
          // The live turn's model; a pending /model waits for the next turn.
          model: this.sessionModel || undefined,
          input,
          historyChars: Math.max(0, prepared.body.length - input.length),
          inboundSeqs: prepared.seqs,
        },
      },
    });
    this.activeItems.push(...items);
    this.deliveredThroughSeq = Math.max(this.deliveredThroughSeq, prepared.deliveredThroughSeq);
  }

  // Every prompt of the live turn settles here; decidingPrompt decides it.
  _promptSettled(prompt, outcome) {
    if (this.activeOwner !== prompt.owner) return;
    prompt.outcome = outcome;
    if (outcome.ok) this._countUsage(outcome.result?.usage);
    // Settling first is agy letting go of this prompt for the steer after it;
    // input held behind that steer goes in now as the next one.
    if (prompt.next && !prompt.next.outcome) {
      this._recordSteered(prompt.next);
      if (this.queue.length > 0 && this._canSteer()) this._steerBatch(this.queue.splice(0).flat());
    }
    if (this.decidingPrompt !== prompt) return;
    if (!outcome.ok && prompt.previous && !prompt.previous.outcome) {
      this._steerFellBack(prompt, outcome.error);
      return;
    }
    if (prompt.previous) this._recordSteered(prompt);
    super._promptSettled(prompt, outcome);
  }

  _recordSteered(prompt) {
    if (!prompt.steered) return;
    this._recordActivity('agent.steered', prompt.steered);
    prompt.steered = null;
  }

  // Refused while the prompt it superseded still runs: agy did not take the
  // handover. That prompt decides the turn again, and the batch goes first
  // into the next turn, with the watermark and any daemon notice as before.
  _steerFellBack(prompt, error) {
    const refused = new Set(prompt.items);
    this.activeItems = this.activeItems.filter((item) => !refused.has(item));
    this.deliveredThroughSeq = prompt.deliveredThroughSeq;
    this.queue.unshift(prompt.items);
    if (prompt.notice) this.turnNotice ??= prompt.notice;
    this.decidingPrompt = prompt.previous;
    this.logger.info(`${this.logPrefix}_steer_fell_back`, { error: safe(error) });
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

  // usage_update carries the context size of the last model call and the
  // window. Only a live turn's counts: agy also sends one after session/load.
  _handleSessionUpdate(update) {
    if (update.sessionUpdate === 'usage_update' && this.turnActive && Number.isFinite(update.used)) {
      this.turnUsage = {
        ...this.turnUsage,
        inputTokens: update.used,
        ...(Number.isFinite(update.size) ? { contextWindow: update.size } : {}),
      };
    }
    super._handleSessionUpdate(update);
  }

  // A prompt's result counts only the model calls it covered, so a steered
  // turn's output is the sum over its prompts; a superseded one may carry none.
  _countUsage(usage) {
    if (!Number.isFinite(usage?.outputTokens)) return;
    const counted = this.turnUsage ?? {};
    this.turnUsage = {
      ...counted,
      outputTokens: (counted.outputTokens ?? 0) + usage.outputTokens,
      ...(Number.isFinite(usage.thoughtTokens)
        ? { reasoningTokens: (counted.reasoningTokens ?? 0) + usage.thoughtTokens }
        : {}),
    };
  }

  // The viewer prints the context next to the output: a turn with no output
  // count reports neither.
  _completeTurn(error = null) {
    if (!Number.isFinite(this.turnUsage?.outputTokens)) this.turnUsage = null;
    super._completeTurn(error);
  }
}
