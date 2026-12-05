// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { agentToolServer } from '../../actions/api.mjs';
import {
  DROID_API_VERSION,
  DROID_NOT_LOGGED_IN,
  DROID_PROTOCOL_VERSION,
  droidArgs,
  droidHandshakeProblem,
  normalizeDroidError,
  parseDroidModels,
} from '../../droid-runtime.mjs';
import { droidWorkspaceOpenVikingPieces, prepareDroidHome } from '../../ov-isolation.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

// JSON-RPC parse/request/method/params errors and Factory's -32000/-32002:
// answered without queuing the message.
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32000, -32002]);
// How long a turn whose agent loop is over waits for Droid to read a steered
// message still in its queue before it takes the message as dropped.
const STEER_SETTLE_MS = 10_000;
// Requests for a person's decision. Droid's own get Factory's refusal code;
// anything else it asks is not supported.
const UNATTENDED_METHODS = new Set(['droid.request_permission', 'droid.ask_user', 'droid.pick_options']);
// What every session is opened or loaded with besides the workspace: no
// permission prompts (the daemon is unattended, and would refuse them), no
// built-in skills.
const SESSION_POLICY = { autonomyLevel: 'high', autoRejectPermissionRequests: true, disableBuiltinSkills: true };
// The name the Core's MCP server is given in the session. Droid defers every
// MCP tool (the model sees only its name until it loads the schema with
// ToolSearch) unless the server's name, lowercased with everything but
// letters and digits removed, contains `github` or `agentbrowser`; no
// setting, server field, tool selector or session parameter turns deferral
// off (droid 0.241.1). Deferred, the Core's tools were routed around: models
// called ToolSearch and Execute and never reply_message or
// list_chat_messages. Under this name they are in the model's tool list from
// the first request, as on every other runtime.
export const DROID_CORE_SERVER = 'personal_agent_browser';

// An error without a numeric code never came back from Droid: the message
// could not be written.
const promptRefused = (error) => !Number.isInteger(error.code) || PROMPT_REFUSED_CODES.has(error.code);

// The coordinator classifies by `code`, the engine reads a missing sign-in by `kind`.
function normalizeError(error) {
  const normalized = normalizeDroidError(error);
  if (normalized.code === DROID_NOT_LOGGED_IN) normalized.kind = 'auth';
  return normalized;
}

// `reason` is `completed` for a loop that ran; every other value (cancelled,
// error, model_authentication_failed, model_rate_limited, ...) is one that
// did not, with the cause in the `error` notification before it.
function completionError({ reason, error, message }, lastError) {
  const explicit = error?.message ?? error;
  if (!reason || reason === 'completed') return explicit ? normalizeError(new Error(String(explicit))) : null;
  if (reason === 'model_authentication_failed') {
    return normalizeError(new Error('droid model authentication failed: not logged in'));
  }
  const detail = String(explicit ?? message ?? lastError);
  const ended = normalizeError(new Error(
    reason === 'error' && detail ? detail : `droid turn ended: ${reason}${detail ? `: ${detail}` : ''}`,
  ));
  // A failed model request names the provider's HTTP status first
  // (`model_rate_limited`, "429 …", 0.241.1): it is the turn's failure, so
  // the Core classifies it by the status, not by Droid's wording.
  const failure = reason === 'error' ? null : turnFailure({ status: /^\s*([1-5]\d\d)\b/.exec(detail)?.[1], code: reason });
  if (failure && ended && typeof ended === 'object' && !ended.failure) ended.failure = failure;
  return ended;
}

// What a session result says the session runs: only what it names.
function sessionState({ settings, availableModels }) {
  const model = settings?.modelId;
  return {
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof settings?.reasoningEffort === 'string' ? { effort: settings.reasoningEffort } : {}),
    ...(Array.isArray(availableModels) ? { models: parseDroidModels(availableModels, model ?? '') } : {}),
  };
}

// Factory Droid as one long-lived `droid exec --input-format stream-jsonrpc
// --output-format stream-jsonrpc` process (engine.mjs, the driver contract):
// Factory's own JSON-RPC, one object per line, every frame in Factory's
// envelope. `.factory/` is redirected with FACTORY_HOME_OVERRIDE while HOME
// stays, so the macOS login keychain can still decrypt auth.v2.*.
//
// Measured on droid 1.23.0 against a scripted model: Droid keeps its own queue
// of user messages, and `queuePlacement` says when a queued one is read.
// `end_of_turn` is read by the running agent loop before its next model
// request (after the tool call that is running), and run as a loop of its own
// if it arrives after the loop's last request. So a prompt and a steer are the
// same call, droid.add_user_message placed `end_of_turn`: Droid answers `{}`
// once it has queued the message, reports a user `create_message` when a loop
// reads it, and ends each loop with an `agent_turn_completed` naming the
// message that started it. An interrupt throws the queue away and says so
// (`queued_messages_discarded`).
//
// A turn is therefore over when no loop runs and nothing steered into it is
// still in Droid's queue; a steer Droid neither reads nor discards within
// STEER_SETTLE_MS of the last loop's end is not coming back, and is dropped.
export function createDroidDriver({ config, logger, host, timeouts }) {
  // Droid wants to know which client it serves; one id per runtime.
  const machineId = randomUUID();
  // What lives and dies with one process: its peer, the protocol version it
  // speaks, the session it serves, the model that session runs (the
  // catalogue's default), and the turn (see `prompt` below).
  let link = null;

  const request = (method, params, timeoutMs = timeouts.controlTimeoutMs, id = undefined) => link.peer
    .request(method, params, timeoutMs, id)
    .catch((error) => { throw normalizeError(error); });

  const sessionParams = ({ authorityToken, systemPrompt }) => {
    const tools = agentToolServer(config, authorityToken);
    return {
      ...SESSION_POLICY,
      systemPromptOverride: systemPrompt,
      mcpServers: [{ name: DROID_CORE_SERVER, type: 'stdio', command: tools.command, args: tools.args, env: {} }],
    };
  };

  // Adopt a session result as the process's session.
  function adopt(attached, sessionId, result) {
    const state = sessionState(result);
    attached.sessionId = sessionId;
    if (state.model !== undefined) attached.model = state.model;
    return { sessionId, ...state };
  }

  // ---- the turn --------------------------------------------------------------

  // One droid.add_user_message. `steer` is the engine's handle for a message
  // written into a live turn, null for the one that opened it.
  function addUserMessage(turn, body, steer) {
    const written = link;
    const messageId = randomUUID();
    turn.messageIds.add(messageId);
    // A steer is named by its request id when Droid reads or discards it.
    const requestId = written.peer.nextId();
    if (steer) turn.steers.set(requestId, { messageId, handle: steer });
    request('droid.add_user_message', { messageId, text: body, queuePlacement: 'end_of_turn' }, undefined, requestId)
      .then(() => {
        if (steer) steer.taken();
        else turn.handle.acknowledged();
      }, (error) => {
        // detach() answered it: the process is gone and its turn with it.
        if (link !== written || written.turn !== turn) return;
        if (steer) {
          steerGone(turn, requestId, error);
          return;
        }
        // The opening message was not queued: no loop runs for it.
        turn.error ??= error;
        turn.refused = promptRefused(error);
        turn.loopOpen = false;
        settle(turn);
      });
  }

  // Droid will not run the steer: it refused it, discarded it on an interrupt,
  // or never read it.
  function steerGone(turn, requestId, error) {
    const steer = turn.steers.get(requestId);
    if (!steer) return;
    turn.steers.delete(requestId);
    steer.handle.dropped(error);
    settle(turn);
  }

  function settle(turn) {
    if (turn.loopOpen) return;
    if (turn.steers.size === 0) {
      endTurn(turn);
      return;
    }
    // A steer read meanwhile clears it. Its last drop ends the turn.
    turn.settleTimer ??= setTimeout(() => {
      logger.warn('droid_steer_never_read', { messages: turn.steers.size });
      for (const requestId of [...turn.steers.keys()]) {
        steerGone(turn, requestId, new Error('droid did not run the queued message'));
      }
    }, STEER_SETTLE_MS);
  }

  function endTurn(turn) {
    clearTimeout(turn.settleTimer);
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    for (const { resolve } of link.waiting.splice(0)) resolve();
    turn.handle.ended({ error: turn.error, refused: turn.refused });
  }

  // ---- what Droid sends ------------------------------------------------------

  function onMessage({ id: requestId, method, params }) {
    if (requestId !== undefined) {
      decline(requestId, method);
      return;
    }
    if (method !== 'droid.session_notification') return;
    // Droid may report other sessions of its own on the same pipe.
    if (params.sessionId && link.sessionId && params.sessionId !== link.sessionId) return;
    const { notification } = params;
    if (notification.type === 'settings_updated') {
      settingsUpdated(notification.settings);
    } else if (link.turn) {
      onTurnNotification(link.turn, notification);
    }
  }

  // Nobody is there to decide.
  function decline(requestId, method) {
    link.peer.respond(requestId, {
      error: {
        code: UNATTENDED_METHODS.has(method) ? -32000 : -32601,
        message: 'This unattended daemon does not support interactive requests.',
      },
    });
    host.interactionDeclined(method);
  }

  function settingsUpdated({ modelId, reasoningEffort }) {
    if (typeof modelId === 'string') link.model = modelId;
    host.settingsChanged({
      ...(typeof modelId === 'string' ? { model: modelId } : {}),
      ...(typeof reasoningEffort === 'string' ? { effort: reasoningEffort } : {}),
    });
  }

  function onTurnNotification(turn, notification) {
    const kind = notification.type;
    if (kind === 'droid_working_state_changed') {
      const state = notification.newState;
      host.modelWorking(state === 'thinking' || state === 'streaming_assistant_message');
      // An interrupted loop ends here; its completion, if one comes, is late.
      if (state === 'idle' && turn.interrupted) {
        turn.loopOpen = false;
        settle(turn);
      }
    } else if (kind === 'assistant_text_delta') {
      const delta = notification.textDelta ?? notification.text;
      if (delta) {
        turn.streamed = true;
        host.text(String(delta));
      }
    } else if (kind === 'assistant_text_complete') {
      // The whole message, for one that was not streamed.
      if (!turn.streamed && notification.text) host.text(notification.text);
      turn.streamed = false;
    } else if (kind === 'create_message' && notification.message?.role === 'user') {
      readSteer(turn, notification);
    } else if (kind === 'create_message' && notification.message?.role === 'assistant') {
      // The assistant message asking for a call has its whole input, which
      // the tool_call frames before it may have had only part of.
      for (const block of notification.message.content) {
        const tool = block.type === 'tool_use' && turn.tools.get(block.id);
        if (tool && !tool.called) {
          tool.input = block.input;
          toolCalled(tool);
        }
      }
    } else if (kind === 'queued_messages_discarded') {
      const requestIds = notification.drainedRequestIds ?? [notification.requestId];
      for (const requestId of requestIds) steerGone(turn, requestId, new Error('droid discarded the queued message'));
    } else if (kind === 'error') {
      turn.lastError = notification.message ?? turn.lastError;
    } else if (kind === 'tool_call') {
      toolStarted(turn, notification);
    } else if (kind === 'tool_execution_phase_changed') {
      const tool = turn.tools.get(notification.toolUseId);
      if (tool && !tool.called) toolCalled(tool);
    } else if (kind === 'tool_result') {
      toolFinished(turn, notification);
    } else if (kind === 'session_token_usage_changed') {
      // After each model call. Its `inputTokens` leave out what was read from
      // cache; with it they are the context so far. A count that is missing
      // must not fail the turn it only measures.
      const call = notification.lastCallTokenUsage;
      if (call) host.usage({ inputTokens: call.inputTokens + call.cacheReadTokens });
    } else if (kind === 'agent_turn_completed') {
      loopCompleted(turn, notification);
    }
  }

  // The loop read a steered message: from here on it ends with that loop, or
  // with the loop Droid starts for it.
  function readSteer(turn, notification) {
    const requestId = turn.steers.has(notification.requestId)
      ? notification.requestId
      : [...turn.steers].find(([, steer]) => steer.messageId === notification.message.id)?.[0];
    if (requestId === undefined) return;
    const { handle } = turn.steers.get(requestId);
    turn.steers.delete(requestId);
    handle.taken();
    clearTimeout(turn.settleTimer);
    turn.settleTimer = null;
    turn.loopOpen = true;
  }

  function loopCompleted(turn, notification) {
    // The completion of an earlier turn's loop (one that was abandoned) names
    // a message that is not this turn's.
    if (notification.turnId && !turn.messageIds.has(notification.turnId)) return;
    // `tokenUsage` counts this loop; a steer Droid ran as a loop of its own
    // adds another. Only completed loops were seen to carry it, and a missing
    // count must not keep the turn from ending.
    const counted = notification.tokenUsage;
    if (counted) {
      turn.output.outputTokens += counted.outputTokens;
      turn.output.reasoningTokens += counted.thinkingTokens;
      host.usage({ ...turn.output });
    }
    turn.loopOpen = false;
    turn.error ??= completionError(notification, turn.lastError);
    turn.lastError = '';
    settle(turn);
  }

  // A tool_call names the tool in its `toolUse`; the frames that run it and
  // its result name it by `toolUseId`.
  function toolStarted(turn, { toolUse }) {
    host.modelWorking(false);
    turn.streamed = false;
    const tool = turn.tools.get(toolUse.id) ?? { id: toolUse.id, called: false };
    tool.name = toolUse.name;
    // The input streams in over several tool_call frames ({}, then part of
    // it, then all of it), so none of them reports the call: the assistant
    // message or the queued phase does, whichever comes first.
    if (!tool.called && toolUse.input !== undefined) tool.input = toolUse.input;
    turn.tools.set(toolUse.id, tool);
  }

  function toolCalled(tool) {
    tool.called = true;
    host.toolCalled({ id: tool.id, name: tool.name, title: tool.name, input: tool.input });
  }

  function toolFinished(turn, notification) {
    const id = notification.toolUseId;
    const tool = turn.tools.get(id);
    if (!tool) return;
    if (!tool.called) toolCalled(tool);
    turn.tools.delete(id);
    const failed = Boolean(notification.isError || notification.error);
    const output = notification.content;
    host.toolEnded({ id, failed, output: failed ? notification.error ?? output : output });
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id: 'droid',
    policyVersion: 'droid-jsonrpc-v1',

    launch({ authorityToken }) {
      const pieces = droidWorkspaceOpenVikingPieces(config.workspace);
      if (pieces.length > 0) logger.warn('droid_workspace_openviking_pieces', { pieces });
      return {
        command: config.droidBin,
        args: droidArgs(config.workspace),
        env: {
          ...runtimeChildEnv(config, authorityToken),
          // The home keeps Droid's sessions, so it outlives the process.
          FACTORY_HOME_OVERRIDE: prepareDroidHome(path.join(config.dataDir, 'droid', 'home'), process.env, {
            workspace: config.workspace,
          }),
        },
      };
    },

    attach(io) {
      const attached = {
        sessionId: null,
        model: '',
        // Droid's protocol version is echoed back once it has been seen.
        protocolVersion: DROID_PROTOCOL_VERSION,
        turn: null,
        waiting: [],
      };
      attached.peer = new JsonRpcPeer({
        ...io,
        label: 'droid',
        logger,
        idPrefix: 'dr',
        defaultTimeoutMs: timeouts.controlTimeoutMs,
        envelope: ({ jsonrpc, ...frame }, kind) => ({
          jsonrpc,
          type: kind,
          factoryApiVersion: DROID_API_VERSION,
          factoryProtocolVersion: attached.protocolVersion,
          ...frame,
        }),
        onFrame: ({ factoryProtocolVersion }) => {
          if (typeof factoryProtocolVersion === 'string' && factoryProtocolVersion) {
            attached.protocolVersion = factoryProtocolVersion;
          }
        },
        onMessage,
        onOverflow: host.fatal,
      });
      link = attached;
    },

    receive(chunk) {
      link.peer.read(chunk);
    },

    detach(error) {
      const { peer, turn, waiting } = link;
      link = null;
      if (turn) clearTimeout(turn.settleTimer);
      peer.close(error);
      for (const { reject } of waiting) reject(error);
    },

    // Droid has no handshake of its own: the session call is the first.
    connect: async () => ({ version: '' }),

    async open(params) {
      const attached = link;
      const created = await request('droid.initialize_session', {
        machineId,
        cwd: config.workspace,
        ...(params.model ? { modelId: params.model } : {}),
        ...(params.effort ? { reasoningEffort: params.effort } : {}),
        ...sessionParams(params),
      }, timeouts.startTimeoutMs);
      const problem = droidHandshakeProblem(created);
      if (problem) throw new Error(problem);
      return adopt(attached, created.sessionId, created);
    },

    async resume(sessionId, params) {
      const attached = link;
      const loaded = await request('droid.load_session', { sessionId, ...sessionParams(params) }, timeouts.startTimeoutMs);
      return { ...adopt(attached, sessionId, loaded), empty: !(loaded.session?.messages?.length > 0) };
    },

    // '' leaves a setting as it is; the engine has already fitted the effort
    // to the model.
    async applySettings({ model, effort }) {
      await request('droid.update_session_settings', {
        ...(model ? { modelId: model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
      });
      if (model) link.model = model;
      return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    },

    // Null, the session's catalogue, when Droid cannot say now.
    async listModels() {
      const listed = await request('droid.list_models', {}).catch(() => null);
      return Array.isArray(listed?.models) ? parseDroidModels(listed.models, link.model) : null;
    },

    prompt(body, handle) {
      const turn = {
        handle,
        // Every message written for the turn: a loop's completion names one.
        messageIds: new Set(),
        // Steers Droid has not read yet, by request id.
        steers: new Map(),
        // An agent loop runs, or will, for the turn's messages.
        loopOpen: true,
        interrupted: false,
        error: null,
        refused: false,
        // The cause of a failed loop comes in an `error` notification before its completion.
        lastError: '',
        streamed: false,
        tools: new Map(),
        // The output of the turn's loops so far (agent_turn_completed).
        output: { outputTokens: 0, reasoningTokens: 0 },
        settleTimer: null,
      };
      link.turn = turn;
      addUserMessage(turn, body, null);
    },

    // Droid queues a message whenever it gets one.
    canSteer: () => true,

    steer(body, handle) {
      addUserMessage(link.turn, body, handle);
    },

    cancel() {
      const { turn, waiting } = link;
      turn.interrupted = true;
      // The turn ends through Droid's notifications; an interrupt it refuses
      // leaves the loop to end by itself.
      request('droid.interrupt_session', {}).catch(() => {});
      return new Promise((resolve, reject) => { waiting.push({ resolve, reject }); });
    },
  };
}
