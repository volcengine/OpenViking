// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addInputUsage } from '../usage.mjs';
import { agentToolEnv, agentToolServer } from '../../actions/api.mjs';
import { CLAUDE_PREFLIGHT_FLAGS, parseClaudeModels, sanitizeClaudeEnv } from '../../claude-runtime.mjs';
import { createClaudeUsageRecorder } from '../../claude-usage.mjs';
import { BoundedLineReader, lineTypeFromPrefix, stringFieldFromPrefix } from '../../line-reader.mjs';
import { safeError as safe } from '../../logger.mjs';
import { claudeIsolationSettings, isOpenViking } from '../../ov-isolation.mjs';
import { findExecutable } from '../../platform/index.mjs';
import { routerToolHooks } from '../../router-tool-hook.mjs';
import { turnFailure } from '../../runtime-input.mjs';

const MAX_LINE_BYTES = 5_000_000;
// stream-json `user` lines echo tool results, base64 images included. The
// model already has them inside Claude Code and the daemon only logs them, so
// one too long for MAX_LINE_BYTES is skipped rather than failing the turn.
const SKIPPABLE_OVERSIZED_EVENTS = new Set(['user']);
const UNATTENDED = 'This unattended daemon cannot answer interactive requests. Ask the user through the messaging tools instead.';

// Claude Code as one long-lived `claude --print --input-format stream-json
// --output-format stream-json` process (engine.mjs, the driver contract),
// adapted from zouk-daemon v0.6.0's MIT-licensed Claude driver. One JSON
// object per line both ways: `user` messages in, `system` / `assistant` /
// `user` / `result` messages out, and `control_request` / `control_response`
// in both directions.
//
// The session and its settings are command-line arguments: `--session-id` for
// a new one (a UUID chosen here, for which the CLI writes no transcript until
// its first prompt), `--resume` for one it has, `--model` and `--effort`. A
// change of model or effort is therefore a new process resuming the session.
//
// Measured on Claude Code 2.1.327:
// - A `user` message written while a run is going is queued by the CLI and
//   read before the run's next model request, after the tool call that is
//   running. One that arrives after the run's last request is run right after
//   it, as a run of its own, with its own `result`.
// - A message that carries a `uuid` is reported in `command_lifecycle` frames
//   naming it: `queued`, then `started` when a run reads it, then `completed`
//   or `cancelled`.
// - The `interrupt` control request ends the run (`result` with subtype
//   `error_during_execution`) and answers with `still_queued`, the messages
//   it left in the queue; they would run next. `cancel_async_message` takes
//   one out of the queue (`cancelled`).
//
// A turn is therefore over at a `result` once every message written for it
// has been started or cancelled. A CLI that reports no lifecycle for the
// prompt is taken to have read every message by the turn's first `result`.
//
// The conversation policy is appended to the system prompt and the Core's MCP
// server is declared in a file under the process's directory. OpenViking's own
// plugin and servers are switched off by a settings layer (ov-isolation.mjs);
// the owner's other MCP servers load as they do in the terminal.
export function createClaudeDriver({ config, logger, host, timeouts, probe }) {
  // `claude --version`, once the preflight has read it.
  let version = '';
  // What lives and dies with one process: the session it was launched for,
  // its line reader, the control requests it has not answered, its catalogue,
  // and the turn (see `prompt` below).
  let link = null;

  const childEnv = (authorityToken) => sanitizeClaudeEnv(
    process.env, config.profile, authorityToken ? agentToolEnv(config, authorityToken) : null, config,
  );

  // Which file a launch runs now; an upgrade of the CLI changes it. Null while
  // there is none to be found, as in the middle of an upgrade.
  function installedCli() {
    try {
      const bin = config.claudeBin;
      const file = fs.realpathSync(path.isAbsolute(bin) ? bin : findExecutable(bin, childEnv('')));
      return `${file}:${fs.statSync(file).mtimeMs}`;
    } catch {
      return null;
    }
  }

  function send(attached, message) {
    const text = JSON.stringify(message);
    attached.io.write(`${text}\n`);
    attached.io.trace('out', text);
  }

  // ---- control requests ------------------------------------------------------

  // One control request; resolves with the `response` of its answer.
  function control(attached, request, timeoutMs = timeouts.controlTimeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        attached.controls.delete(requestId);
        reject(new Error('Claude control request timed out'));
      }, timeoutMs);
      timer.unref();
      const settle = (finish) => (value) => {
        clearTimeout(timer);
        attached.controls.delete(requestId);
        finish(value);
      };
      attached.controls.set(requestId, { resolve: settle(resolve), reject: settle(reject) });
      try {
        send(attached, { type: 'control_request', request_id: requestId, request });
      } catch (error) {
        attached.controls.get(requestId).reject(error);
      }
    });
  }

  function controlAnswered({ response }) {
    const pending = link.controls.get(response?.request_id);
    if (!pending) return;
    if (response.subtype === 'error') {
      pending.reject(new Error(response.error || 'Claude control request failed'));
    } else {
      pending.resolve(response.response);
    }
  }

  // Nobody is there to decide. A permission request is denied in its own
  // shape, so the model reads why; anything else is an error.
  function declineControl({ request_id: requestId, request }) {
    const subtype = safe(request?.subtype ?? 'unknown');
    const response = request?.subtype === 'can_use_tool'
      ? { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: UNATTENDED } }
      : { subtype: 'error', request_id: requestId, error: UNATTENDED };
    host.interactionDeclined(subtype);
    try {
      send(link, { type: 'control_response', response });
    } catch (error) {
      logger.warn('claude_control_response_failed', { error: safe(error) });
    }
  }

  // The `initialize` control request answers with the catalogue without a
  // prompt being sent; one answer serves the whole process. Null when the CLI
  // gave none: a catalogue is never invented.
  function catalogue(attached) {
    attached.catalogue ??= control(attached, { subtype: 'initialize' }, timeouts.startTimeoutMs).then((result) => {
      if (!Array.isArray(result?.models)) throw new Error('Claude returned no model catalog');
      return parseClaudeModels(result.models);
    }).catch((error) => {
      attached.catalogue = null;
      logger.info('claude_model_list_failed', { error: safe(error) });
      return null;
    });
    return attached.catalogue;
  }

  // What open() and resume() report: the session the process was launched
  // for, running what it was launched with.
  async function session(attached) {
    const models = await catalogue(attached);
    const { sessionId, model, effort } = attached.launched;
    return { sessionId, model, effort, ...(models ? { models } : {}) };
  }

  // ---- the turn --------------------------------------------------------------

  // One `user` message. `steer` is the engine's handle for a message written
  // into a live turn, null for the one that opened it.
  function writeMessage(turn, body, steer) {
    const uuid = randomUUID();
    turn.queued.set(uuid, steer);
    try {
      send(link, {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: body }] },
        uuid,
        // Only a session the CLI knows is named.
        ...(link.known ? { session_id: link.launched.sessionId } : {}),
      });
    } catch (error) {
      turn.queued.delete(uuid);
      if (steer) {
        steer.dropped(error);
        return;
      }
      turn.error = error;
      turn.refused = true;
      settle(turn);
    }
  }

  function lifecycle({ command_uuid: uuid, state }) {
    const { turn } = link;
    if (!turn?.queued.has(uuid)) return;
    turn.lifecycle = true;
    if (state !== 'started' && state !== 'cancelled') return;
    const steer = turn.queued.get(uuid);
    turn.queued.delete(uuid);
    if (state === 'started') {
      // A run reads the message: the one going, or one the CLI starts for it.
      turn.running = true;
      steer?.taken();
      return;
    }
    if (steer) {
      steer.dropped(new Error('claude took the message out of its queue'));
    } else {
      turn.error ??= new Error('claude cancelled the prompt before it ran');
      turn.refused = true;
    }
    settle(turn);
  }

  function runEnded(turn, message) {
    turn.running = false;
    turn.error ??= resultError(message);
    const usage = message.usage ?? {};
    if (Number.isFinite(usage.input_tokens)) {
      // Each run counts its own model calls; a steered message the CLI ran as
      // a run of its own adds to the turn's.
      addInputUsage(turn.usage, usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
      turn.usage.outputTokens += usage.output_tokens ?? 0;
      host.usage({ inputScope: 'turn', ...turn.usage, costUsd: message.total_cost_usd });
    }
    if (!turn.lifecycle) {
      // This CLI does not say which messages a run read: by its result it is
      // taken to have read them all.
      for (const steer of turn.queued.values()) steer?.taken();
      turn.queued.clear();
    }
    settle(turn);
  }

  // Over when no run is going and the CLI's queue holds nothing of the turn.
  function settle(turn) {
    if (turn.running || turn.queued.size > 0) return;
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    for (const { resolve } of turn.cancels) resolve();
    turn.handle.ended({ error: turn.error, refused: turn.refused });
  }

  // Claude reports some hard failures (usage and session limits, API errors)
  // as subtype `success` with `is_error`. It names the API's answer next to
  // the text it made of it ("API Error: Request rejected (429)"): the status
  // and the error type.
  function resultError(message) {
    const subtype = typeof message.subtype === 'string' ? message.subtype : '';
    let error = null;
    if (subtype && subtype !== 'success') {
      const details = Array.isArray(message.errors) ? message.errors.filter(Boolean).join(' | ') : '';
      error = new Error(details || String(message.result || `Claude error: ${subtype}`));
    } else if (message.is_error === true) {
      error = new Error(String(message.result || 'Claude error result'));
    }
    const failure = error && turnFailure({ status: message.api_error_status, code: message.api_error_type });
    return failure ? Object.assign(error, { failure }) : error;
  }

  // ---- what Claude sends -----------------------------------------------------

  function onLine(line) {
    link.io.trace('in', line);
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    const { type } = message;
    link.usage?.line(message);
    if (type === 'control_response') {
      controlAnswered(message);
    } else if (type === 'control_request' && message.request_id != null) {
      declineControl(message);
    } else if (type === 'command_lifecycle') {
      lifecycle(message);
    } else if (type === 'system' && message.subtype === 'permission_denied') {
      // --permission-prompts none: the CLI denied a prompt itself and told the
      // model nobody can approve it.
      host.interactionDeclined('permission_denied');
    } else if (type === 'system' && message.subtype === 'init') {
      initialized(message);
    } else if (type === 'assistant') {
      for (const block of contentOf(message)) assistantBlock(block);
    } else if (type === 'user') {
      for (const block of contentOf(message)) {
        if (block?.type !== 'tool_result') continue;
        const failed = block.is_error === true;
        host.toolEnded({ id: block.tool_use_id, failed, output: block.content });
      }
    } else if (type === 'result') {
      if (link.turn) runEnded(link.turn, message);
      // Before any prompt, it is the end of a process that could not load
      // the session it was launched to resume.
      else link.unloadable(resultError(message) ?? new Error('claude ended before a prompt'));
    }
  }

  const contentOf = (message) => (Array.isArray(message.message?.content) ? message.message.content : []);

  // Sent at the start of every run, the first one of a session included.
  function initialized(message) {
    link.known = true;
    link.turn?.handle.acknowledged();
    if (typeof message.model === 'string') host.settingsChanged({ model: message.model });
    const sessionId = message.session_id ?? message.sessionId;
    if (typeof sessionId === 'string' && sessionId && sessionId !== link.launched.sessionId) {
      logger.warn('claude_session_id_changed', { launched: link.launched.sessionId, reported: sessionId });
    }
    // The launch settings keep OpenViking's plugin and servers out; say so
    // loudly if a Claude Code release stops honoring them.
    const loaded = [...(message.plugins ?? []), ...(message.mcp_servers ?? [])]
      .map((item) => (typeof item === 'string' ? item : item?.name)).filter(isOpenViking);
    if (loaded.length > 0) host.openVikingLoaded(loaded);
  }

  function assistantBlock(block) {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'thinking') {
      host.modelWorking(true);
      // Hidden thinking stays out of the journal; the Activity page shows it.
      host.thinking(block.thinking ?? '');
    } else if (block.type === 'text' && block.text) {
      host.modelWorking(true);
      // Telemetry only: Claude reaches a person through a delivery tool.
      host.note(String(block.text));
    } else if (block.type === 'tool_use') {
      host.modelWorking(false);
      host.toolCalled({ id: block.id, name: String(block.name ?? 'unknown tool'), input: block.input });
    }
  }

  // A skipped tool result still closes its tool in the activity log when its
  // id is near the start of the line, as stream-json writes it.
  function onOversized(prefix) {
    const type = lineTypeFromPrefix(prefix);
    if (!SKIPPABLE_OVERSIZED_EVENTS.has(type)) return false;
    logger.warn('claude_oversized_line_skipped', { type, limitBytes: MAX_LINE_BYTES });
    const toolUseId = stringFieldFromPrefix(prefix, 'tool_use_id');
    if (toolUseId) host.toolEnded({ id: toolUseId, failed: false, output: `[omitted: event over ${MAX_LINE_BYTES} bytes]` });
    return true;
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id: 'claude',
    policyVersion: 'claude-stream-json-v1',

    async preflight() {
      const run = (...args) => probe(config.claudeBin, args, childEnv(''));
      const banner = (await run('--version')).stdout;
      if (!/Claude Code/i.test(banner)) throw new Error('claude preflight returned an unrecognised version');
      version = banner.trim();
      const help = (await run('--help')).stdout;
      for (const flag of CLAUDE_PREFLIGHT_FLAGS) {
        if (help.includes(flag)) continue;
        const hint = flag === '--permission-prompts' ? '; upgrade Claude Code to 2.1.259 or newer for unattended operation' : '';
        throw new Error(`claude preflight is missing required flag ${flag}${hint}`);
      }
      let status;
      try { status = JSON.parse((await run('auth', 'status', '--json')).stdout); } catch (error) {
        // A probe that failed says why itself.
        throw error instanceof SyntaxError ? new Error('claude auth status returned invalid JSON') : error;
      }
      if (status?.loggedIn !== true) throw new Error('claude is not logged in');
    },

    launch({ dir, authorityToken, systemPrompt, resume, model, effort }) {
      link.launched = { sessionId: resume ?? randomUUID(), model, effort };
      link.cli = installedCli();
      link.known = resume !== null;
      const mcpConfig = path.join(dir, 'mcp-config.json');
      fs.writeFileSync(mcpConfig, JSON.stringify({
        mcpServers: { personal_agent: agentToolServer(config, authorityToken) },
      }), { encoding: 'utf8', mode: 0o600 });
      const settingsFile = path.join(dir, 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({
        ...claudeIsolationSettings({ env: process.env, workspace: config.workspace }),
        ...(config.scheduler === 'workers' ? { hooks: routerToolHooks() } : {}),
      }), { encoding: 'utf8', mode: 0o600 });
      const args = [
        '--print',
        '--dangerously-skip-permissions',
        // Supported since Claude Code 2.1.259. Unanswered user-input and MCP
        // elicitation requests are denied/cancelled by the runtime itself.
        '--permission-prompts', 'none',
        '--verbose',
        '--output-format', 'stream-json',
        '--input-format', 'stream-json',
        // No --strict-mcp-config: the owner's other MCP servers load alongside
        // personal_agent. OpenViking's plugin and servers do not: OpenViking
        // SuperAgent owns OpenViking (ov-isolation.mjs).
        '--mcp-config', mcpConfig,
        // A file, like the MCP config and the policy: the deny list grows with
        // the owner's own servers, and Windows caps a command line.
        '--settings', settingsFile,
        '--disallowed-tools', 'EnterPlanMode,ExitPlanMode',
      ];
      // The policy goes through Claude's file option, still in the system role,
      // never the command line: Windows caps a command line, which the policy
      // can exceed.
      const promptFile = path.join(dir, 'system-prompt.md');
      fs.writeFileSync(promptFile, systemPrompt, { encoding: 'utf8', mode: 0o600 });
      args.push('--append-system-prompt-file', promptFile);
      args.push('--no-chrome');
      if (effort) args.push('--effort', effort);
      if (model) args.push('--model', model);
      args.push(resume === null ? '--session-id' : '--resume', link.launched.sessionId);
      return { command: config.claudeBin, args, env: childEnv(authorityToken) };
    },

    attach(io) {
      const attached = {
        io,
        launched: null,
        cli: null,
        // The CLI has a transcript for the session: it was resumed, or a run
        // has started in it.
        known: false,
        controls: new Map(),
        catalogue: null,
        turn: null,
        usage: host.agentUsage ? createClaudeUsageRecorder(host.agentUsage) : null,
      };
      // Rejects when the process ends its session before any prompt.
      attached.loaded = new Promise((_, reject) => { attached.unloadable = reject; });
      attached.loaded.catch(() => {});
      attached.reader = new BoundedLineReader({
        maxLineBytes: MAX_LINE_BYTES,
        label: 'claude stdout line',
        onLine: (line) => {
          try { onLine(line); } catch (error) {
            logger.warn('claude_line_error', { error: safe(error) });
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
      const { controls, turn, usage } = link;
      link = null;
      usage?.close();
      for (const pending of [...controls.values()]) pending.reject(error);
      for (const { reject } of turn?.cancels ?? []) reject(error);
    },

    // Claude has no handshake: who it is was read by the preflight, and the
    // session answers for itself in open() and resume().
    async connect() {
      return { version };
    },

    async open() {
      // No transcript until the first prompt: nothing to resume before it.
      return { ...await session(link), ready: false };
    },

    // The process was launched with --resume: it answers a control request
    // once it has loaded the transcript, and ends with a `result` when it has
    // none ("No conversation found with session ID").
    async resume() {
      const attached = link;
      const resumed = await Promise.race([session(attached), attached.loaded]).catch((error) => {
        throw Object.assign(error, { relaunch: true });
      });
      return { ...resumed, empty: false };
    },

    // Model and effort are command-line arguments.
    applySettings: async () => null,

    // A process knows only the models of the CLI it was launched from.
    needsReload() {
      const cli = link && installedCli();
      return Boolean(cli && cli !== link.cli);
    },

    listModels: () => catalogue(link),

    prompt(body, handle) {
      const turn = {
        handle,
        // Messages written for the turn that no run has read yet, by uuid:
        // the steer handle, null for the opening message.
        queued: new Map(),
        // A run is going, as far as the lifecycle frames have said.
        running: false,
        // The CLI reports lifecycle frames for this turn's messages.
        lifecycle: false,
        interrupted: false,
        error: null,
        refused: false,
        usage: { outputTokens: 0 },
        // cancel() calls waiting for the turn to be over.
        cancels: [],
      };
      link.turn = turn;
      writeMessage(turn, body, null);
    },

    // A message queued behind an interrupt would run after it.
    canSteer: () => !link.turn.interrupted,

    steer(body, handle) {
      writeMessage(link.turn, body, handle);
    },

    // Resolves when the turn is over: at the interrupted run's `result`, with
    // what the interrupt left in the queue taken out of it. A CLI that never
    // gets there is the engine's to kill.
    cancel() {
      const attached = link;
      const { turn } = attached;
      turn.interrupted = true;
      control(attached, { subtype: 'interrupt' }).then((response) => {
        for (const uuid of response?.still_queued ?? []) {
          if (!turn.queued.has(uuid)) continue;
          control(attached, { subtype: 'cancel_async_message', message_uuid: uuid }).catch(() => {});
        }
      }, (error) => {
        logger.warn('claude_turn_cancel_failed', { error: safe(error) });
      });
      return new Promise((resolve, reject) => { turn.cancels.push({ resolve, reject }); });
    },
  };
}
