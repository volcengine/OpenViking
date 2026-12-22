// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { agentToolServer } from '../../actions/api.mjs';
import {
  DEERFLOW_BRIDGE_PATH,
  DEERFLOW_PROTOCOL_VERSION,
  deerflowHandshakeProblem,
  normalizeDeerflowError,
  notConfiguredError,
  parseDeerflowModels,
  resolveDeerflowConfigPath,
  resolveDeerflowPython,
} from '../../deerflow-runtime.mjs';
import { deerflowWorkspaceOpenVikingPieces, prepareDeerflowConfigDir } from '../../ov-isolation.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

// JSON-RPC parse/request/method/params errors and bridge refusal codes:
// answered without starting a turn.
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32000, -32001, -32002]);
const IDLE_SETTLE_MS = 3_000;

const promptRefused = (error) => !Number.isInteger(error.code) || PROMPT_REFUSED_CODES.has(error.code);

function unknownModel(model) {
  const error = new Error(`Unknown model: ${model}`);
  error.code = 'MODEL_UNAVAILABLE';
  return error;
}

/**
 * DeerFlow embedded client driven through `deerflow-bridge.py` over NDJSON
 * JSON-RPC 2.0 on stdio (engine.mjs, the driver contract).
 *
 * One long-lived Python bridge process serves a session backed by a persistent
 * SQLite LangGraph checkpointer (`<dataDir>/deerflow/checkpoints.db`).
 * OpenViking isolation (`ovIsolation: 'config-home'`) is enforced before launch
 * via `prepareDeerflowConfigDir`: the daemon writes sanitized copies of
 * `config.yaml` (`memory.enabled: false`, `hitl_approval.enabled: false`) and
 * `extensions_config.json` (any OpenViking MCP servers stripped, Core's
 * `personal_agent` stdio MCP server added with `tool_name_prefix: false`) into
 * the process's private `dir/` without touching the owner's config files.
 */
export function createDeerflowDriver({ config, logger, host, timeouts, probe }) {
  // Models that refused a reasoning effort stay marked effortless across launches.
  const effortless = new Set();
  let pythonBin = '';
  let link = null;

  const request = (attached, method, params, timeoutMs = timeouts.controlTimeoutMs, id = undefined) => attached.peer
    .request(method, params, timeoutMs, id)
    .catch((error) => { throw normalizeDeerflowError(error); });

  const catalogue = (attached) => attached.models.map((entry) => (
    effortless.has(entry.id) ? { ...entry, effortsKnown: true, efforts: [] } : entry
  ));

  function updateCatalogue(attached, rawModels, defaultModel = '') {
    if (!Array.isArray(rawModels)) return false;
    attached.models = parseDeerflowModels(rawModels, attached.model, defaultModel);
    return true;
  }

  function assertListed(attached, model) {
    if (attached.models.length > 0 && !attached.models.some((entry) => entry.id === model)) {
      throw unknownModel(model);
    }
  }

  function reportLeaks(leaks) {
    if (Array.isArray(leaks) && leaks.length > 0) host.openVikingLoaded(leaks);
  }

  // ---- turn lifecycle -------------------------------------------------------

  function finishTurn(turn) {
    if (!link || link.turn !== turn) return;
    clearTimeout(turn.settleTimer);
    // Drop any pending steers that never received steer.taken before ending the turn.
    for (const [messageId, steer] of turn.steers.entries()) {
      turn.steers.delete(messageId);
      steer.dropped(new Error('deerflow turn ended before steer was read'));
    }
    link.turn = null;
    turn.handle.ended({ error: turn.error, refused: turn.refused });
  }

  function settleSoon(turn) {
    turn.settleTimer ??= setTimeout(() => {
      finishTurn(turn);
    }, IDLE_SETTLE_MS);
    turn.settleTimer.unref?.();
  }

  function onMessage({ id, method, params }) {
    if (id !== undefined) {
      link.peer.respond(id, {
        error: { code: -32601, message: 'This unattended daemon does not support interactive requests.' },
      });
      host.interactionDeclined(method);
      return;
    }
    if (method !== 'deerflow.event') return;
    if (params?.sessionId && link.sessionId && params.sessionId !== link.sessionId) return;
    const { type, data = {} } = params?.event ?? {};
    if (!link.turn) return;
    onTurnEvent(link.turn, type, data);
  }

  function onTurnEvent(turn, type, data) {
    if (type === 'turn.acknowledged') {
      if (!turn.acknowledged) {
        turn.acknowledged = true;
        turn.handle.acknowledged();
      }
    } else if (type === 'steer.taken') {
      const steer = turn.steers.get(data.messageId);
      if (steer) {
        turn.steers.delete(data.messageId);
        steer.taken();
      }
    } else if (type === 'steer.dropped') {
      const steer = turn.steers.get(data.messageId);
      if (steer) {
        turn.steers.delete(data.messageId);
        steer.dropped(new Error(String(data.reason || 'deerflow dropped steered message')));
      }
    } else if (type === 'model.working') {
      host.modelWorking(Boolean(data.working));
    } else if (type === 'assistant.delta') {
      host.modelWorking(true);
      if (typeof data.delta === 'string' && data.delta) host.text(data.delta);
    } else if (type === 'assistant.thinking') {
      if (typeof data.text === 'string') host.thinking(data.text);
    } else if (type === 'tool.started') {
      host.modelWorking(false);
      host.toolCalled({
        id: String(data.toolCallId || ''),
        name: String(data.name || 'unknown tool'),
        input: data.input,
      });
    } else if (type === 'tool.ended') {
      const exitCode = Number.isInteger(data.exitCode) ? data.exitCode : undefined;
      const failed = Boolean(data.failed) || (exitCode !== undefined && exitCode !== 0);
      host.toolEnded({
        id: String(data.toolCallId || ''),
        failed,
        output: data.output,
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
    } else if (type === 'turn.usage') {
      host.usage({
        inputTokens: Number(data.inputTokens || 0),
        cachedInputTokens: Number(data.cachedInputTokens || 0),
        outputTokens: Number(data.outputTokens || 0),
        reasoningTokens: Number(data.reasoningTokens || 0),
      });
    } else if (type === 'turn.ended') {
      if (data.ok === false && !data.cancelled) {
        const error = new Error(String(data.error || 'deerflow turn failed'));
        if (data.failure && typeof data.failure === 'object') error.failure = data.failure;
        turn.error ??= normalizeDeerflowError(error);
      }
      finishTurn(turn);
    }
  }

  // ---- Driver contract ------------------------------------------------------

  return {
    id: 'deerflow',
    policyVersion: 'deerflow-bridge-v1',
    startHint: 'install deerflow-harness (or set DEERFLOW_PYTHON / DEERFLOW_BIN) and configure DeerFlow config.yaml',
    clearsEffort: true,

    async preflight() {
      const resolved = resolveDeerflowPython(config, process.env);
      if (!resolved) {
        throw new Error('DeerFlow Python environment not found; install deerflow-harness or set DEERFLOW_PYTHON / DEERFLOW_BIN');
      }
      if (probe) {
        await probe(resolved, ['-c', 'import deerflow.client, langgraph.checkpoint.sqlite'], process.env);
      }
      pythonBin = resolved;
    },

    launch({ dir, authorityToken }) {
      const resolvedPython = pythonBin || resolveDeerflowPython(config, process.env) || config.deerflowPython || 'python3';
      const sourceConfig = resolveDeerflowConfigPath(config, process.env);
      const deerflowDataDir = config.dataDir
        ? path.join(config.dataDir, 'deerflow')
        : path.join(dir, 'deerflow-data');
      const mediaDir = config.tempDir
        ? path.join(config.tempDir, 'media')
        : (config.dataDir ? path.join(config.dataDir, 'tmp', 'media') : path.join(dir, 'deerflow-media'));
      try {
        fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
      } catch {
        // Non-fatal: bridge will also ensure the media directory exists.
      }
      const isolated = prepareDeerflowConfigDir(path.join(dir, 'deerflow-config'), process.env, {
        configPath: sourceConfig || null,
        extensionsPath: config.deerflowExtensionsConfig || process.env.DEER_FLOW_EXTENSIONS_CONFIG_PATH || null,
        personalAgentMcp: agentToolServer(config, authorityToken),
        workspace: config.workspace,
        mediaDir,
      });
      const pieces = deerflowWorkspaceOpenVikingPieces(config.workspace);
      if (pieces.length > 0) logger.warn('deerflow_workspace_openviking_pieces', { pieces });

      return {
        command: resolvedPython,
        args: [DEERFLOW_BRIDGE_PATH],
        env: {
          ...runtimeChildEnv(config, authorityToken),
          PYTHONUNBUFFERED: '1',
          ...(isolated.configPath ? { DEER_FLOW_CONFIG_PATH: isolated.configPath } : {}),
          DEER_FLOW_EXTENSIONS_CONFIG_PATH: isolated.extensionsPath,
          DEER_FLOW_HOME: path.join(deerflowDataDir, 'home'),
          OV_SUPERAGENT_DEERFLOW_CHECKPOINT_DB: path.join(deerflowDataDir, 'checkpoints.db'),
          OV_SUPERAGENT_DEERFLOW_MEDIA_DIR: mediaDir,
          OV_SUPERAGENT_DEERFLOW_SUBAGENTS: config.deerflowSubagents ? '1' : '0',
        },
      };
    },

    attach(io) {
      link = {
        peer: new JsonRpcPeer({
          ...io,
          label: 'deerflow',
          logger,
          idPrefix: 'df',
          framing: 'ndjson',
          defaultTimeoutMs: timeouts.controlTimeoutMs,
          onMessage,
          onOverflow: (error) => host.fatal(error),
        }),
        sessionId: null,
        model: '',
        effort: '',
        models: [],
        turn: null,
      };
    },

    receive(chunk) { link?.peer.read(chunk); },

    detach(error) {
      if (!link) return;
      const closing = link;
      link = null;
      if (closing.turn) {
        clearTimeout(closing.turn.settleTimer);
        closing.turn.steers.clear();
      }
      closing.peer.close(error);
    },

    async connect() {
      const attached = link;
      const result = await request(attached, 'deerflow.initialize', {
        protocolVersion: DEERFLOW_PROTOCOL_VERSION,
        workspace: config.workspace,
      }, timeouts.startTimeoutMs);
      const problem = deerflowHandshakeProblem(result);
      if (problem) throw new Error(problem);
      if (result.configured === false) {
        throw notConfiguredError('no models configured in DeerFlow config.yaml');
      }
      updateCatalogue(attached, result.models, result.defaultModel || '');
      reportLeaks(result.openVikingLeaks);
      return {
        version: `deerflow ${result.deerflowVersion || 'unknown'} (protocol ${result.protocolVersion})`,
        steer: true,
      };
    },

    async open(params) {
      const attached = link;
      if (params.model) assertListed(attached, params.model);
      let result;
      try {
        result = await request(attached, 'deerflow.session.open', {
          systemPrompt: params.systemPrompt,
          model: params.model || '',
          effort: params.effort || '',
        }, timeouts.startTimeoutMs);
      } catch (error) {
        if (error.code !== 'UNSUPPORTED_REASONING_EFFORT' || !params.effort) throw error;
        const targetModel = params.model || attached.model || attached.models[0]?.id || '';
        if (targetModel) effortless.add(targetModel);
        result = await request(attached, 'deerflow.session.open', {
          systemPrompt: params.systemPrompt,
          model: params.model || '',
          effort: '',
        }, timeouts.startTimeoutMs);
      }
      attached.sessionId = result.sessionId;
      attached.model = typeof result.model === 'string' ? result.model : (params.model || '');
      attached.effort = typeof result.effort === 'string' ? result.effort : '';
      updateCatalogue(attached, result.models, result.defaultModel || '');
      reportLeaks(result.openVikingLeaks);
      return {
        sessionId: attached.sessionId,
        ...(attached.model ? { model: attached.model } : {}),
        effort: attached.effort,
        models: catalogue(attached),
      };
    },

    async resume(sessionId, params) {
      const attached = link;
      if (params.model) assertListed(attached, params.model);
      let result;
      try {
        result = await request(attached, 'deerflow.session.resume', {
          sessionId,
          systemPrompt: params.systemPrompt,
          model: params.model || '',
          effort: params.effort || '',
        }, timeouts.startTimeoutMs);
      } catch (error) {
        if (error.code !== 'UNSUPPORTED_REASONING_EFFORT' || !params.effort) throw error;
        const targetModel = params.model || attached.model || attached.models[0]?.id || '';
        if (targetModel) effortless.add(targetModel);
        result = await request(attached, 'deerflow.session.resume', {
          sessionId,
          systemPrompt: params.systemPrompt,
          model: params.model || '',
          effort: '',
        }, timeouts.startTimeoutMs);
      }
      attached.sessionId = result.sessionId || sessionId;
      attached.model = typeof result.model === 'string' ? result.model : (params.model || '');
      attached.effort = typeof result.effort === 'string' ? result.effort : '';
      updateCatalogue(attached, result.models, result.defaultModel || '');
      reportLeaks(result.openVikingLeaks);
      return {
        sessionId: attached.sessionId,
        ...(attached.model ? { model: attached.model } : {}),
        effort: attached.effort,
        models: catalogue(attached),
        empty: Boolean(result.empty),
      };
    },

    // The bridge reads the copy of config.yaml its launch made.
    modelsAtLaunch: true,

    async listModels() {
      const attached = link;
      const result = await request(attached, 'deerflow.models.list', {});
      if (!updateCatalogue(attached, result?.models, result?.defaultModel || '')) return null;
      return catalogue(attached);
    },

    async applySettings({ model, effort }) {
      const attached = link;
      const targetModel = model || attached.model;
      if (model && attached.models.length > 0 && !attached.models.some((entry) => entry.id === model)) {
        const refreshed = await request(attached, 'deerflow.models.list', {});
        updateCatalogue(attached, refreshed?.models, refreshed?.defaultModel || '');
        assertListed(attached, model);
      }
      try {
        const result = await request(attached, 'deerflow.session.update', {
          sessionId: attached.sessionId,
          model: targetModel,
          effort: effort || '',
        });
        attached.model = typeof result?.model === 'string' ? result.model : targetModel;
        attached.effort = typeof result?.effort === 'string' ? result.effort : (effort || '');
        updateCatalogue(attached, result?.models, result?.defaultModel || '');
        return { model: attached.model, effort: attached.effort };
      } catch (error) {
        if (error.code !== 'UNSUPPORTED_REASONING_EFFORT' || !effort) throw error;
        if (targetModel) effortless.add(targetModel);
        const retry = await request(attached, 'deerflow.session.update', {
          sessionId: attached.sessionId,
          model: targetModel,
          effort: '',
        });
        attached.model = typeof retry?.model === 'string' ? retry.model : targetModel;
        attached.effort = '';
        updateCatalogue(attached, retry?.models, retry?.defaultModel || '');
        return { model: attached.model, effort: '', models: catalogue(attached) };
      }
    },

    prompt(body, handle) {
      const attached = link;
      const messageId = attached.peer.nextId();
      const turn = {
        handle,
        messageId,
        acknowledged: false,
        cancelling: false,
        steers: new Map(),
        error: null,
        refused: false,
        settleTimer: null,
      };
      attached.turn = turn;
      request(attached, 'deerflow.turn.send', {
        sessionId: attached.sessionId,
        prompt: body,
        mode: 'start',
        messageId,
      }).then(() => {
        if (link === attached && attached.turn === turn && !turn.acknowledged) {
          turn.acknowledged = true;
          turn.handle.acknowledged();
        }
      }, (error) => {
        if (link !== attached || attached.turn !== turn) return;
        turn.error ??= error;
        turn.refused = promptRefused(error);
        finishTurn(turn);
      });
    },

    canSteer() {
      return Boolean(link?.turn && !link.turn.cancelling);
    },

    steer(body, handle) {
      const attached = link;
      const turn = attached?.turn;
      if (!turn || turn.cancelling) {
        handle.dropped(new Error('deerflow cannot steer without an active turn'));
        return;
      }
      const messageId = attached.peer.nextId();
      turn.steers.set(messageId, handle);
      request(attached, 'deerflow.turn.send', {
        sessionId: attached.sessionId,
        prompt: body,
        mode: 'steer',
        messageId,
      }).catch((error) => {
        if (link === attached && attached.turn === turn && turn.steers.has(messageId)) {
          turn.steers.delete(messageId);
          handle.dropped(error);
        }
      });
    },

    async cancel() {
      const attached = link;
      if (!attached?.sessionId) return;
      if (attached.turn) attached.turn.cancelling = true;
      await request(attached, 'deerflow.turn.cancel', { sessionId: attached.sessionId });
      if (link === attached && attached.turn) settleSoon(attached.turn);
    },
  };
}
