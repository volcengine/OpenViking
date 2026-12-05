// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { agentToolServer } from '../../actions/api.mjs';
import {
  COPILOT_HEADLESS_ARGS,
  COPILOT_NOT_LOGGED_IN,
  copilotEnv,
  copilotLoginProblem,
  copilotProvider,
  copilotProviderSession,
  copilotServerProblem,
  normalizeCopilotError,
  parseCopilotModels,
} from '../../copilot-runtime.mjs';
import { copilotWorkspaceOpenVikingPieces, prepareCopilotHome } from '../../ov-isolation.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

// JSON-RPC parse/request/method/params/internal errors: the message was not taken.
const PROMPT_REFUSED_CODES = new Set([-32700, -32600, -32601, -32602, -32603]);
// session.idle follows a session.error, and an abort unless a shell command
// that was moved to the background is still running. This is how long a
// failed or cancelled turn waits for it before it is ended anyway.
const IDLE_SETTLE_MS = 3_000;

// An error without a numeric code never came back from Copilot: the message
// could not be written.
const promptRefused = (error) => !Number.isInteger(error.code) || PROMPT_REFUSED_CODES.has(error.code);

// The coordinator classifies by `code`, the engine reads a missing sign-in by `kind`.
function normalizeError(error) {
  const normalized = normalizeCopilotError(error);
  if (normalized.code === COPILOT_NOT_LOGGED_IN) normalized.kind = 'auth';
  return normalized;
}

function unknownModel(model) {
  const error = new Error(`Unknown model: ${model}`);
  error.code = 'MODEL_UNAVAILABLE';
  return error;
}

// GitHub Copilot CLI as its headless server, `copilot --headless --stdio`
// (engine.mjs, the driver contract): the JSON-RPC surface the Copilot SDK
// drives, with Content-Length framing. It is not the ACP server (`copilot
// --acp`), because ACP has no way into a live turn: there a second
// session/prompt cancels the running tool call and answers the first prompt
// `cancelled`. The headless server has one.
//
// Measured on Copilot CLI 1.0.117 (protocol 4) against a scripted model, and
// on 1.0.116 signed in:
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
// A turn is therefore over at a session.idle once every send of it has been
// answered: where a send's answer stands relative to that idle on the pipe
// decides which run the message belongs to, so the answer is read as its
// frame arrives (`onFrame`), not when its promise gets to run.
//
// The conversation policy is appended to Copilot's system prompt in
// session.create / session.resume, where the Core's MCP server is declared
// too. COPILOT_HOME is a SuperAgent-owned copy that keeps the login and the
// session files and leaves OpenViking's own pieces out (ov-isolation.mjs).
export function createCopilotDriver({ config, logger, host, timeouts }) {
  // Models that refused a reasoning effort (UNSUPPORTED_REASONING_EFFORT):
  // their catalogue entries say they take none, whichever process lists them.
  const effortless = new Set();
  // What lives and dies with one process: its peer, the session it serves,
  // the model that session runs, the catalogue it was last given, and the
  // turn (see `prompt` below).
  let link = null;

  // A call on one process. A method that awaits passes the process it began
  // on: the link may be gone, or another process's, by the time it goes on.
  const request = (attached, method, params, timeoutMs = timeouts.controlTimeoutMs, id = undefined) => attached.peer
    .request(method, params, timeoutMs, id)
    .catch((error) => { throw normalizeError(error); });

  // What session.create and session.resume share. Nothing here asks the
  // server to call back for a permission, an answer or a form: this daemon is
  // unattended, and tool calls are approved as a whole (`prepareSession`).
  function sessionConfig({ model, systemPrompt, authorityToken }) {
    const tools = agentToolServer(config, authorityToken);
    return {
      clientName: 'ov-superagent',
      ...(model ? { model } : {}),
      workingDirectory: config.workspace,
      streaming: true,
      requestPermission: false,
      requestUserInput: false,
      requestElicitation: false,
      // The owner's own Copilot configuration (MCP servers, skills, plugins in
      // the filtered COPILOT_HOME) loads as it does in the terminal.
      enableConfigDiscovery: true,
      systemMessage: { mode: 'append', content: systemPrompt },
      mcpServers: {
        personal_agent: { type: 'stdio', command: tools.command, args: tools.args, env: {}, tools: ['*'] },
      },
      envValueMode: 'direct',
      // A provider of the owner's own, named in the environment.
      ...copilotProviderSession(copilotProvider(process.env), model),
    };
  }

  // A created or resumed session, made ready for unattended turns, as the
  // session the process serves: what it runs and its catalogue.
  async function prepareSession(attached, sessionId, result, model) {
    attached.sessionId = sessionId;
    // The --no-custom-instructions launch flag does not reach a headless
    // session; this option is what keeps AGENTS.md and the like out of it.
    await request(attached, 'session.options.update', { sessionId, skipCustomInstructions: true });
    await request(attached, 'session.permissions.setApproveAll', { sessionId, enabled: true });
    const state = result.modelState ?? {};
    if (typeof state.modelId === 'string') attached.model = state.modelId;
    await refreshModels(attached);
    if (model) assertListed(attached, model);
    return {
      sessionId,
      ...(typeof state.modelId === 'string' ? { model: state.modelId } : {}),
      effort: typeof state.reasoningEffort === 'string' ? state.reasoningEffort : '',
      models: catalogue(attached),
    };
  }

  // ---- models and effort -----------------------------------------------------

  const catalogue = (attached) => attached.models.map((entry) => (
    effortless.has(entry.id) ? { ...entry, effortsKnown: true, efforts: [] } : entry
  ));

  // The session's own list covers models a provider configuration added; the
  // account-wide list is the fallback. Neither is needed to run a turn: false
  // when Copilot gave none.
  async function refreshModels(attached) {
    for (const [method, params, field] of [
      ['session.model.list', { sessionId: attached.sessionId }, 'list'],
      ['models.list', {}, 'models'],
    ]) {
      const result = await request(attached, method, params).catch((error) => {
        logger.debug('copilot_model_list_unavailable', { method, error: error.message });
        return null;
      });
      if (Array.isArray(result?.[field])) {
        attached.models = parseCopilotModels(result[field], attached.model);
        return true;
      }
    }
    return false;
  }

  // The headless server takes any model id and any effort level without
  // checking them (a turn then fails with `Model "x" is not available`), so
  // the id is checked here against its own list. No list, no check.
  function assertListed(attached, model) {
    if (attached.models.length > 0 && !attached.models.some((entry) => entry.id === model)) throw unknownModel(model);
  }

  async function switchModel(attached, modelId, effort) {
    const result = await request(attached, 'session.model.switchTo', {
      sessionId: attached.sessionId,
      modelId,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
    const state = result?.modelState ?? {};
    attached.model = typeof state.modelId === 'string' ? state.modelId : modelId;
    return {
      model: attached.model,
      effort: typeof state.reasoningEffort === 'string' ? state.reasoningEffort : effort,
    };
  }

  // ---- the turn --------------------------------------------------------------

  // One session.send. `steer` is the engine's handle for a message written
  // into a live turn, null for the one that opened it.
  function send(turn, body, steer) {
    const written = link;
    const id = written.peer.nextId();
    turn.sends.set(id, steer);
    request(written, 'session.send', {
      sessionId: written.sessionId,
      prompt: body,
      ...(steer ? { mode: 'immediate' } : {}),
    }, undefined, id).catch((error) => {
      // No answer came at all (a timeout), unless detach() answered it: then
      // the process is gone and its turn with it.
      if (link === written && written.turn === turn && turn.sends.has(id)) answered(turn, id, error);
    });
  }

  // Copilot answered a send of the turn: it has the message, or will not run it.
  function answered(turn, id, error) {
    const steer = turn.sends.get(id);
    turn.sends.delete(id);
    if (!error) {
      if (steer) steer.taken();
      else turn.handle.acknowledged();
      // An idle read before this answer belonged to the run before it; one
      // taken after the run had gone idle is a run of its own, and the turn
      // lasts until that one is idle too.
      turn.idle = false;
      return;
    }
    if (steer) {
      steer.dropped(error);
    } else {
      // The opening message was not taken: no run starts for it.
      turn.error ??= error;
      turn.refused = promptRefused(error);
      turn.idle = true;
    }
    settle(turn);
  }

  function settle(turn) {
    if (turn.idle && turn.sends.size === 0) endTurn(turn);
  }

  // A turn that failed or was cancelled ends at session.idle like any other,
  // but does not wait for it for long.
  function settleSoon(turn) {
    turn.settleTimer ??= setTimeout(() => {
      turn.idle = true;
      settle(turn);
    }, IDLE_SETTLE_MS);
  }

  function endTurn(turn) {
    clearTimeout(turn.settleTimer);
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    turn.handle.ended({ error: turn.error, refused: turn.refused });
  }

  // ---- what Copilot sends ----------------------------------------------------

  // A reply to a send of the live turn, read in pipe order (see above).
  function onFrame(message) {
    const { turn } = link;
    if (message.method !== undefined || !turn?.sends.has(message.id)) return;
    if (!message.error) {
      answered(turn, message.id, null);
      return;
    }
    const error = new Error(message.error.message || 'copilot rpc error');
    error.code = message.error.code;
    answered(turn, message.id, normalizeError(error));
  }

  function onMessage({ id, method, params }) {
    if (id !== undefined) {
      // userInput.request, permission.request, exitPlanMode.request, ...: none
      // was asked for, and nobody is here to answer.
      link.peer.respond(id, {
        error: { code: -32601, message: 'This unattended daemon does not support this request.' },
      });
      host.interactionDeclined(method);
      return;
    }
    if (method !== 'session.event') return;
    if (params.sessionId && link.sessionId && params.sessionId !== link.sessionId) return;
    const { type, data = {} } = params.event;
    if (type === 'session.model_change') {
      if (typeof data.newModel === 'string') link.model = data.newModel;
      host.settingsChanged({
        ...(typeof data.newModel === 'string' ? { model: data.newModel } : {}),
        effort: typeof data.reasoningEffort === 'string' ? data.reasoningEffort : '',
      });
    } else if (link.turn) {
      onTurnEvent(link.turn, type, data);
    }
  }

  function onTurnEvent(turn, type, data) {
    if (type === 'user.message' || type === 'assistant.turn_start') {
      host.modelWorking(true);
    } else if (type === 'assistant.message_delta') {
      host.modelWorking(true);
      turn.streamed.add(data.messageId);
      if (data.deltaContent) host.text(data.deltaContent);
    } else if (type === 'assistant.message') {
      // Its text already came in deltas when streaming reached this client.
      if (!turn.streamed.delete(data.messageId) && data.content) host.text(data.content);
    } else if (type === 'tool.execution_start') {
      host.modelWorking(false);
      // Not `toolTitle` ("Read waiting inputs"): the row is named by the tool,
      // as on every other runtime and in its own tool_completed row.
      const name = String(data.mcpToolName ?? data.toolName ?? 'unknown tool');
      host.toolCalled({ id: String(data.toolCallId), name, input: data.arguments });
    } else if (type === 'assistant.usage') {
      // One per model call: what it sent (cache reads included) is the
      // context so far; the output adds up over the turn.
      turn.output.outputTokens += data.outputTokens;
      turn.output.reasoningTokens += data.reasoningTokens;
      host.usage({ inputTokens: data.inputTokens, contextWindow: data.maxPromptTokens, ...turn.output });
    } else if (type === 'tool.execution_complete') {
      const failed = data.success === false;
      host.toolEnded({
        id: String(data.toolCallId),
        failed,
        output: failed ? data.error?.message ?? data.error ?? data.result?.content : data.result?.content ?? data.result,
      });
    } else if (type === 'session.error') {
      const error = new Error(String(data.message || 'copilot session error'));
      error.errorType = data.errorType;
      // The model request's own status (429 after Copilot's retries) is what
      // the Core reads an outage from; the wording alone says nothing to it.
      if (data.statusCode) error.failure = turnFailure({ status: data.statusCode, code: data.errorType });
      turn.error ??= normalizeError(error);
      settleSoon(turn);
    } else if (type === 'session.idle') {
      // An aborted idle nobody here asked for is the end of an earlier,
      // abandoned run.
      if (data.aborted === true && !turn.aborted) return;
      turn.idle = true;
      settle(turn);
    }
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id: 'copilot',
    policyVersion: 'copilot-headless-v1',

    launch({ authorityToken }) {
      const pieces = copilotWorkspaceOpenVikingPieces(config.workspace);
      if (pieces.length > 0) logger.warn('copilot_workspace_openviking_pieces', { pieces });
      // The home keeps Copilot's login and sessions, so it outlives the process.
      const home = prepareCopilotHome(path.join(config.dataDir, 'copilot', 'home'), process.env, {
        workspace: config.workspace,
      });
      return {
        command: config.copilotBin,
        args: [...COPILOT_HEADLESS_ARGS],
        env: { ...runtimeChildEnv(config, authorityToken), ...copilotEnv(home) },
      };
    },

    attach(io) {
      link = { sessionId: null, model: '', models: [], turn: null };
      link.peer = new JsonRpcPeer({
        ...io,
        label: 'copilot',
        logger,
        idPrefix: 'cop',
        framing: 'content-length',
        defaultTimeoutMs: timeouts.controlTimeoutMs,
        onFrame,
        onMessage,
        onOverflow: host.fatal,
      });
    },

    receive(chunk) {
      link.peer.read(chunk);
    },

    detach(error) {
      const { peer, turn } = link;
      link = null;
      if (turn) clearTimeout(turn.settleTimer);
      peer.close(error);
    },

    async connect() {
      const attached = link;
      const ping = await request(attached, 'ping', { message: 'ov-superagent' }, timeouts.startTimeoutMs);
      const problem = copilotServerProblem(ping);
      if (problem) throw new Error(problem);
      const signedOut = copilotLoginProblem(await request(attached, 'auth.getStatus', {}, timeouts.startTimeoutMs));
      if (signedOut) throw normalizeError(signedOut);
      return { version: `protocol ${ping.protocolVersion}` };
    },

    async open(params) {
      const attached = link;
      const created = await request(attached, 'session.create', sessionConfig(params), timeouts.startTimeoutMs);
      if (typeof created?.sessionId !== 'string' || !created.sessionId) {
        throw new Error('copilot session.create returned no session id');
      }
      return prepareSession(attached, created.sessionId, created, params.model);
    },

    async resume(sessionId, params) {
      const attached = link;
      const resumed = await request(attached, 'session.resume', { sessionId, ...sessionConfig(params) }, timeouts.startTimeoutMs);
      const history = await request(attached, 'session.getMessages', { sessionId }, timeouts.startTimeoutMs);
      const empty = !history.events.some((event) => event.type === 'user.message' || event.type === 'assistant.message');
      return { ...await prepareSession(attached, sessionId, resumed, params.model), empty };
    },

    // '' leaves a setting as it is; the engine has already fitted the effort
    // to the catalogue. A model that refuses the effort is marked as taking
    // none and runs without one (fallback 5 for a model the catalogue said
    // nothing about).
    async applySettings({ model, effort }) {
      const attached = link;
      if (model && !attached.models.some((entry) => entry.id === model)) {
        // A model added since the list was read is in the next one.
        await refreshModels(attached);
        assertListed(attached, model);
      }
      const modelId = model || attached.model;
      // No model known to put the effort on: the session keeps what it runs,
      // and naming nothing, the engine asks again before the next turn.
      if (!modelId) return {};
      try {
        return await switchModel(attached, modelId, effort);
      } catch (error) {
        if (error.code !== 'UNSUPPORTED_REASONING_EFFORT') throw error;
        effortless.add(modelId);
        return { effort: '', ...(model ? await switchModel(attached, modelId, '') : {}), models: catalogue(attached) };
      }
    },

    // Null, the session's catalogue, when Copilot cannot say now.
    async listModels() {
      const attached = link;
      return await refreshModels(attached) ? catalogue(attached) : null;
    },

    prompt(body, handle) {
      // An abandoned turn whose abort has answered is not waited for any longer.
      if (link.turn) clearTimeout(link.turn.settleTimer);
      const turn = {
        handle,
        // Sends Copilot has not answered yet, by request id: the steer handle,
        // null for the opening message.
        sends: new Map(),
        // No run of the turn is going, as far as the pipe has said.
        idle: false,
        // session.abort was asked for this turn.
        aborted: false,
        error: null,
        refused: false,
        // Assistant messages whose text came in deltas.
        streamed: new Set(),
        // The output of the turn's model calls so far (assistant.usage).
        output: { outputTokens: 0, reasoningTokens: 0 },
        settleTimer: null,
      };
      link.turn = turn;
      send(turn, body, null);
    },

    // A message sent into a run being aborted would be lost with it.
    canSteer: () => !link.turn.aborted,

    steer(body, handle) {
      send(link.turn, body, handle);
    },

    // Resolves on the abort's answer, from when Copilot takes a new message;
    // the turn ends at the aborted idle, or IDLE_SETTLE_MS after that answer.
    cancel() {
      const { turn } = link;
      turn.aborted = true;
      const settleAfter = () => { if (link?.turn === turn) settleSoon(turn); };
      return request(link, 'session.abort', { sessionId: link.sessionId }).then(settleAfter, (error) => {
        settleAfter();
        throw error;
      });
    },
  };
}
