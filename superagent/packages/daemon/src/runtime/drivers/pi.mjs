// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { piExtension } from 'seal_to_replace';
import { CORE_TOOLS } from '../../sealing.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentToolEnv, agentToolServer, toolCallTimeoutMs } from '../../actions/api.mjs';
import { BoundedLineReader, lineTypeFromPrefix, stringFieldFromPrefix } from '../../line-reader.mjs';
import { safeError as safe } from '../../logger.mjs';
import { piIsolationArgs } from '../../ov-isolation.mjs';
import {
  assertPiHelp, assertPiVersion, formatPiModelId, parsePiModelSelector, piCommand, piShellTimeoutEnv, piToolArgs,
  sanitizePiEnv, PI_MCP_EXTENSION, PI_MCP_STATUS,
} from '../../pi-runtime.mjs';
import { ROUTER_SHELL_LIMIT_S, ROUTER_WORK_TOOL_BUDGET } from '../../router-tool-budget.mjs';
import { getRuntimeDefinition } from '../../runtime-catalog.mjs';
import { turnFailure } from '../../runtime-input.mjs';

const MAX_LINE_BYTES = 5_000_000;
// Pi events the daemon can lose when one is too long for MAX_LINE_BYTES. They
// echo a tool result or a run's messages, base64 images included; the model
// already has them inside Pi, the daemon only logs them, and a run ends on
// agent_settled. Losing one costs a log row, not the turn.
const SKIPPABLE_OVERSIZED_EVENTS = new Set([
  'message_start', 'message_end', 'tool_execution_update', 'tool_execution_end', 'turn_end', 'agent_end',
]);
const DIALOG_METHODS = new Set(['confirm', 'select', 'input', 'editor']);
const PI_EFFORTS = getRuntimeDefinition('pi').efforts;

// Pi reports a failed model request as text only, `<HTTP status>: <the
// provider's body>` (errorMessage of the assistant message, pi-ai): the
// status and the body's error type are read out of it here, where Pi's
// wording is known, so that nothing above this file has to read it.
export function piRequestFailure(errorMessage) {
  const match = /^\s*([1-5]\d\d)\b[:\s]*([\s\S]*)$/.exec(String(errorMessage ?? ''));
  if (!match) return null;
  let body = null;
  try { body = JSON.parse(match[2]); } catch { /* not a JSON body */ }
  const code = [body?.error?.type, body?.type, body?.error?.code, body?.code]
    .find((value) => typeof value === 'string' && value !== 'error');
  return turnFailure({ status: match[1], code });
}

// Pi as one long-lived `pi --mode rpc` process (engine.mjs, the driver
// contract): commands in and responses and events out, one JSON object per
// line. Pi's built-in MCP client calls the same server as Codex, TraeX and
// Claude; the session extension (pi-mcp-extension.mjs) only configures that
// client, and says on the pipe when the Core's tools are there.
//
// The session is a command-line argument, `--session-id`: Pi opens the
// session of that id in the session directory, or makes a new one of that id.
// The model and the thinking level are arguments too, and commands afterwards
// (`set_model` for a `provider/id`, `set_thinking_level`); a model named
// without its provider can only be given at launch.
//
// From Pi's RPC documentation and measured on the pinned Pi:
// - `prompt` and `steer` answer once Pi has the message (`disposition`
//   `started`, `queued`, or `handled` by an extension, which starts no run).
//   A steer is delivered after the running tool calls, before the next model
//   request; one queued when the run has just ended stays in Pi's queue for
//   the next run.
// - A run is over at `agent_settled`: retries, compaction and queued messages
//   are behind it (`agent_end` is only one low-level run of it).
// - `abort` goes on with the messages still queued; `clear_queue` takes them
//   out and answers with their text.
export function createPiDriver({ config, logger, host, timeouts, probe, isolationArgs = piIsolationArgs }) {
  // Read by the preflight: Pi's version, and the extensions it is launched
  // with instead of discovering its own (OpenViking's stays out).
  let version = '';
  let extensionArgs = [];
  // What lives and dies with one process: the session it was launched for,
  // what it was given to run, its line reader, the commands it has not
  // answered, and the turn (see `prompt` below).
  let link = null;

  // lark-cli stays available for non-message Lark operations.
  const childEnv = (authorityToken) => sanitizePiEnv(
    process.env,
    config.connectors.includes('lark') ? config.profile : '',
    authorityToken ? agentToolEnv(config, authorityToken) : null,
    config,
  );

  // ---- commands --------------------------------------------------------------

  // One command; `answered(response)` gets its response as the line arrives.
  function command(attached, payload, answered = null) {
    attached.sequence += 1;
    const id = `pi-${attached.sequence}`;
    if (answered) attached.commands.set(id, answered);
    const text = JSON.stringify({ id, ...payload });
    try {
      attached.io.write(`${text}\n`);
    } catch (error) {
      attached.commands.delete(id);
      throw error;
    }
    attached.io.trace('out', text);
    return id;
  }

  // A command whose answer is waited for; resolves with the response.
  function rpc(attached, payload, timeoutMs = timeouts.controlTimeoutMs) {
    return new Promise((resolve, reject) => {
      let id = null;
      const timer = setTimeout(() => {
        attached.commands.delete(id);
        reject(new Error(`pi rpc timed out: ${payload.type}`));
      }, timeoutMs);
      timer.unref();
      try {
        id = command(attached, payload, (response, error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else if (response.success === false) reject(new Error(response.error || `pi ${response.command || payload.type} failed`));
          else resolve(response);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  // What the process's session is and runs, from Pi itself.
  async function session(attached) {
    const state = (await rpc(attached, { type: 'get_state' }, timeouts.startTimeoutMs)).data ?? {};
    const { sessionId, model, effort } = attached.launched;
    attached.given = { model, effort };
    return {
      sessionId,
      // What it was launched with; where nothing was asked for, Pi's own.
      model: model || formatPiModelId(state.model),
      effort: effort || (typeof state.thinkingLevel === 'string' ? state.thinkingLevel : ''),
      empty: !(state.messageCount > 0),
    };
  }

  // Takes what is queued in Pi out of its queue. A steer of the live turn
  // among it is not read: the engine delivers it again.
  function clearQueue(attached) {
    rpc(attached, { type: 'clear_queue' }).then((response) => {
      const { turn } = attached;
      for (const body of response.data?.steering ?? []) {
        const steer = turn?.steers.find((each) => each.body === body);
        if (!steer) continue;
        turn.steers.splice(turn.steers.indexOf(steer), 1);
        steer.handle.dropped(new Error('pi took the message out of its queue'));
      }
    }, (error) => {
      logger.warn('pi_clear_queue_failed', { error: safe(error) });
    });
  }

  // ---- the turn --------------------------------------------------------------

  function endTurn(turn, outcome) {
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    for (const { resolve } of turn.cancels) resolve();
    turn.handle.ended(outcome);
  }

  // ---- what Pi sends ---------------------------------------------------------

  function onLine(line) {
    link.io.trace('in', line);
    let message;
    try { message = JSON.parse(line.replace(/\r$/, '')); } catch { return; }
    if (!message || typeof message !== 'object') return;
    const { type } = message;
    if (type === 'response') {
      const answered = message.id != null ? link.commands.get(message.id) : null;
      if (!answered) return;
      link.commands.delete(message.id);
      answered(message, null);
    } else if (type === 'extension_ui_request') {
      extensionAsked(message);
    } else if (type === 'compaction_end') {
      if (message.result && !message.aborted && !message.errorMessage) host.contextCompacted();
    } else if (link.turn) {
      onTurnEvent(link.turn, type, message);
    }
  }

  function extensionAsked(message) {
    if (message.method === 'notify') {
      if (message.message === `${PI_MCP_STATUS}:ready`) link.toolsLoaded();
      if (message.message === `${PI_MCP_STATUS}:failed`) {
        link.startFailed(new Error('Pi could not load the Core MCP tools with direct exposure; check built-in MCP and conflicting personal_agent settings'));
      }
      return;
    }
    if (!DIALOG_METHODS.has(message.method) || message.id == null) return;
    // Nobody is there to answer.
    host.interactionDeclined(`extension ${message.method}`);
    if (!link.reading) {
      // Pi starts its RPC reader only after the session exists, and extension
      // session_start handlers run while it is created, so a startup dialog
      // cannot consume a cancellation.
      link.startFailed(new Error('Pi extension requested an interactive dialog during startup; disable its startup prompt for this unattended daemon'));
      return;
    }
    // Dialog responses are fire-and-forget, not commands expecting an
    // acknowledgement: the extension's own id is kept.
    const text = JSON.stringify({ type: 'extension_ui_response', id: message.id, cancelled: true });
    try {
      link.io.write(`${text}\n`);
      link.io.trace('out', text);
    } catch (error) {
      logger.warn('pi_dialog_response_failed', { error: safe(error) });
    }
  }

  function onTurnEvent(turn, type, message) {
    if (type === 'agent_start') {
      host.modelWorking(true);
    } else if (type === 'message_update') {
      const event = message.assistantMessageEvent ?? {};
      if (['thinking_start', 'thinking_delta', 'text_start', 'text_delta'].includes(event.type)) host.modelWorking(true);
      // One row per finished block; per-token deltas only flooded the feed.
      if (event.type === 'thinking_end') host.thinking(event.content ?? '');
      else if (event.type === 'text_end' && event.content) host.note(String(event.content));
      else if (event.type === 'error') turn.error = new Error(String(event.reason || 'pi assistant error'));
    } else if (type === 'message_end') {
      messageEnded(turn, message.message ?? {});
    } else if (type === 'tool_execution_start') {
      host.modelWorking(false);
      host.toolCalled({ id: message.toolCallId, name: String(message.toolName || 'unknown tool'), input: message.args });
    } else if (type === 'tool_execution_end') {
      host.toolEnded({
        id: message.toolCallId,
        failed: message.isError === true,
        output: message.result?.content ?? message.result,
      });
    } else if (type === 'agent_settled') {
      // Not agent_end: a run that will retry, or has queued messages to
      // deliver, goes on behind it.
      endTurn(turn, { error: turn.error });
    }
  }

  // The error of one assistant message. A later message of the same run that
  // ends with stop or toolUse clears it: Pi went on after a bad message (a
  // `length` cut that dropped an incomplete tool call), and the run recovered.
  function messageEnded(turn, { usage, stopReason, errorMessage }) {
    if (usage && Number.isFinite(usage.input)) {
      host.usage({
        inputScope: 'lastCall',
        inputTokens: usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
        cachedInputTokens: usage.cacheRead,
        outputTokens: usage.output,
        costUsd: usage.cost?.total,
      });
    }
    if (!stopReason) return;
    if (['stop', 'toolUse'].includes(stopReason)) {
      turn.error = null;
      return;
    }
    if (turn.error) return;
    const detail = stopReason === 'error' ? String(errorMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    turn.error = new Error(`pi stop: ${stopReason}${detail ? `: ${detail}` : ''}`);
    const failure = stopReason === 'error' ? piRequestFailure(errorMessage) : null;
    if (failure) turn.error.failure = failure;
  }

  // A skipped tool_execution_end still closes its tool in the activity log;
  // its id comes before the result on Pi's line.
  function onOversized(prefix) {
    const type = lineTypeFromPrefix(prefix);
    if (!SKIPPABLE_OVERSIZED_EVENTS.has(type)) return false;
    logger.warn('pi_oversized_line_skipped', { type, limitBytes: MAX_LINE_BYTES });
    if (type === 'tool_execution_end') {
      const toolCallId = stringFieldFromPrefix(prefix, 'toolCallId');
      if (toolCallId) host.toolEnded({ id: toolCallId, failed: false, output: `[omitted: event over ${MAX_LINE_BYTES} bytes]` });
    }
    return true;
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id: 'pi',
    policyVersion: 'pi-rpc-mcp-v2',
    startHint: 'check that built-in MCP is enabled, personal_agent is not overridden in mcp.json, and no extension blocks session start',

    async preflight() {
      const env = childEnv('');
      const run = (...args) => {
        const { command: bin, args: argv } = piCommand(config.piBin, args);
        return probe(bin, argv, env);
      };
      const banner = (await run('--version')).stdout;
      assertPiVersion(banner);
      version = banner.trim();
      // Pi loads every extension it discovers to list their flags,
      // OpenViking's own included (ov-isolation.mjs): the core flags are all
      // that is checked.
      assertPiHelp((await run('-ne', '--help')).stdout);
      extensionArgs = await isolationArgs(env, config.workspace);
    },

    launch({ dir, authorityToken, systemPrompt, resume, model, effort }) {
      link.launched = { sessionId: resume ?? randomUUID(), model, effort };
      const sessionDir = path.join(config.dataDir || os.tmpdir(), 'pi-sessions');
      fs.mkdirSync(sessionDir, { recursive: true });
      const promptFile = path.join(dir, 'system-prompt.md');
      fs.writeFileSync(promptFile, systemPrompt, { encoding: 'utf8', mode: 0o600 });
      const env = childEnv(authorityToken);
      env.PERSONAL_AGENT_MCP_CONFIG = JSON.stringify({
        ...agentToolServer(config, authorityToken),
        timeout: Math.ceil(toolCallTimeoutMs(config.sendTimeoutMs) / 1_000),
      });
      const sealing = piExtension(config.sealConfig, { keep: CORE_TOOLS });
      Object.assign(env, sealing.env);
      if (config.scheduler === 'workers') {
        // The router of the workers scheduler must not be held by its own
        // shell: the extension caps its commands and refuses sleep.
        env.PERSONAL_AGENT_SHELL_LIMIT_S = String(ROUTER_SHELL_LIMIT_S);
        env.PERSONAL_AGENT_WORK_TOOL_BUDGET = String(ROUTER_WORK_TOOL_BUDGET);
      } else {
        // A router that does the work itself may run long commands, but one
        // that never ends must not hold every chat (pi-runtime.mjs).
        Object.assign(env, piShellTimeoutEnv());
      }
      return {
        ...piCommand(config.piBin, [
          '--mode', 'rpc',
          '--append-system-prompt', promptFile,
          ...(effort ? ['--thinking', effort] : []),
          '--session-id', link.launched.sessionId,
          '--session-dir', sessionDir,
          '--approve',
          ...extensionArgs,
          '--extension', PI_MCP_EXTENSION,
          ...sealing.args,
          ...piToolArgs(),
          ...(model ? ['--model', model] : []),
        ]),
        env,
      };
    },

    attach(io) {
      const attached = {
        io,
        launched: null,
        // The model and effort this process was last given, by launch or command.
        given: { model: '', effort: '' },
        sequence: 0,
        // Commands Pi has not answered, by id: what to call with the response.
        commands: new Map(),
        // Pi reads commands: it has answered one.
        reading: false,
        turn: null,
      };
      // Resolves when the extension says the Core's tools are there; `failed`
      // rejects when the start cannot succeed, whatever it is waiting for.
      attached.tools = new Promise((resolve) => { attached.toolsLoaded = resolve; });
      attached.failed = new Promise((_, reject) => { attached.startFailed = reject; });
      attached.failed.catch(() => {});
      attached.reader = new BoundedLineReader({
        maxLineBytes: MAX_LINE_BYTES,
        label: 'pi stdout line',
        onLine: (line) => {
          try { onLine(line); } catch (error) {
            logger.warn('pi_line_error', { error: safe(error) });
          }
        },
        onOversized,
      });
      link = attached;
    },

    receive(chunk) {
      // A line the daemon cannot do without went over the bound.
      try { link.reader.push(chunk); } catch (error) { host.fatal(error); }
    },

    detach(error) {
      const { commands, turn, startFailed } = link;
      link = null;
      startFailed(error);
      for (const answered of [...commands.values()]) answered(null, error);
      for (const { reject } of turn?.cancels ?? []) reject(error);
    },

    // Pi reads stdin only after every session_start handler has returned, so
    // the MCP notice alone does not mean it can take prompts or dialog
    // answers. Its first command response does; until then a dialog fails the
    // start.
    async connect() {
      const attached = link;
      await Promise.race([attached.tools, attached.failed]);
      await Promise.race([rpc(attached, { type: 'set_steering_mode', mode: 'all' }, timeouts.startTimeoutMs), attached.failed]);
      attached.reading = true;
      return { version };
    },

    open() {
      return session(link);
    },

    // The same launch serves a session Pi has and one it makes: which it was
    // shows in the messages the session holds.
    resume() {
      return session(link);
    },

    // Between prompts, never while a run (its tools included) is going. A
    // model named with its provider is selected in the session; a bare name
    // only a launch can resolve.
    async applySettings({ model, effort }) {
      const attached = link;
      const applied = {};
      if (model && model !== attached.given.model) {
        const { provider, modelId } = parsePiModelSelector(model);
        if (!provider || !modelId) return null;
        await rpc(attached, { type: 'set_model', provider, modelId });
        attached.given.model = model;
      }
      if (model) applied.model = model;
      // Also after a model change: Pi can change the thinking level with it.
      if (effort) {
        await rpc(attached, { type: 'set_thinking_level', level: effort });
        attached.given.effort = effort;
        applied.effort = effort;
      }
      return applied;
    },

    // Null, the catalogue as it was, when Pi cannot say now.
    async listModels() {
      const response = await rpc(link, { type: 'get_available_models' }).catch((error) => {
        logger.info('pi_model_list_failed', { error: safe(error) });
        return null;
      });
      const models = response?.data?.models;
      if (!Array.isArray(models)) return null;
      return models.map((model) => ({
        id: formatPiModelId(model),
        effortsKnown: true,
        efforts: model?.reasoning ? [...PI_EFFORTS] : ['off'],
      })).filter((model) => model.id);
    },

    prompt(body, handle) {
      const attached = link;
      const turn = {
        handle,
        // Steers Pi has taken, as it may still hold them in its queue.
        steers: [],
        aborted: false,
        // The error of the run's last assistant message (see messageEnded).
        error: null,
        // cancel() calls waiting for the turn to be over.
        cancels: [],
      };
      attached.turn = turn;
      try {
        command(attached, { type: 'prompt', message: body }, (response, error) => {
          // detach() answered it: the process is gone and its turn with it.
          if (error || attached.turn !== turn) return;
          if (response.success === false) {
            endTurn(turn, { error: new Error(response.error || 'pi refused the prompt'), refused: true });
          } else if (response.data?.disposition === 'handled') {
            // An extension consumed it: no run starts, and none will settle.
            endTurn(turn, {});
          } else {
            turn.handle.acknowledged();
          }
        });
      } catch (error) {
        endTurn(turn, { error, refused: true });
      }
    },

    // A steer behind an abort would run after it.
    canSteer: () => !link.turn.aborted,

    steer(body, handle) {
      const attached = link;
      const { turn } = attached;
      try {
        command(attached, { type: 'steer', message: body }, (response, error) => {
          if (error) return;
          if (attached.turn !== turn) {
            // Answered after the run had settled: the message sits in Pi's
            // queue, and the engine has it for the next turn already.
            if (response.success !== false) clearQueue(attached);
            return;
          }
          if (response.success === false) {
            handle.dropped(new Error(response.error || 'pi refused the steer'));
            return;
          }
          turn.steers.push({ body, handle });
          handle.taken();
        });
      } catch (error) {
        handle.dropped(error);
      }
    },

    // Resolves when the run has settled. What Pi still holds in its queue is
    // taken out first: an abort goes on with it.
    cancel() {
      const attached = link;
      const { turn } = attached;
      turn.aborted = true;
      clearQueue(attached);
      try {
        command(attached, { type: 'abort' });
      } catch (error) {
        logger.warn('pi_turn_cancel_failed', { error: safe(error) });
      }
      return new Promise((resolve, reject) => { turn.cancels.push({ resolve, reject }); });
    },
  };
}
