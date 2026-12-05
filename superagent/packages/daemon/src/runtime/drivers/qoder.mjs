// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentToolServer } from '../../actions/api.mjs';
import { BoundedLineReader } from '../../line-reader.mjs';
import { safeError as safe } from '../../logger.mjs';
import {
  QODER_RUNTIME_ID,
  assertSupportedQoderVersion,
  qoderAuthPayload,
  qoderCliBin,
  qoderLaunchEnv,
  qoderModelEntries,
  qoderAdditionalMcpServers,
} from '../../qoder-runtime.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { turnFailure as runtimeFailure } from '../../runtime-input.mjs';

const MAX_LINE_BYTES = 64 * 1024 * 1024;
// The daemon protocol this driver speaks (daemon.initialize). Measured on
// qoderclicn 1.1.104; the daemon answers its own version in the handshake.
const DAEMON_PROTOCOL_VERSION = 2;
// What the daemon records in QODER_AGENT_SDK_VERSION and the initialize
// request. The protocol, not this string, decides compatibility.
const CLIENT_VERSION = '1.0.61';
const UNATTENDED = 'This unattended daemon cannot answer interactive requests. Ask the user through the messaging tools instead.';
// The daemon says the transcript a resume named is not there. Any other
// resume failure (auth, a busy daemon) is reported as it is.
const SESSION_LOST = /找不到源会话 transcript|No conversation found|Invalid session identifier|no rollout found|transcript.*(?:不存在|not found)/i;

// Qoder as one long-lived `qoderclicn --sdk` daemon (engine.mjs, the driver
// contract). The CLI's private daemon protocol runs one NDJSON frame per line
// both ways: `control_request` / `control_response` (daemon and session
// scopes), and session frames (`initialize`, `user` in; `system`, `assistant`,
// `user`, `result` out). Measured on qoderclicn 1.1.104:
// - `daemon.initialize` opens the daemon; `daemon.open_session` starts a
//   worker CLI process for a session from `worker_args` (the arguments a plain
//   `qoderclicn --print ...` run would take).
// - The session's first `initialize` control request answers with the command
//   list and starts the worker; `system`/`init` follows each user message.
// - A message written while a turn runs joins that turn: the worker reads it
//   before its next model request and answers both with one `result`, and it
//   says which message it took with a `command_lifecycle` frame (measured on
//   1.1.104, so the runtime declares steer).
// - `interrupt`, `set_model` and `cancel_async_message` are session control
//   requests; `interrupt` names the messages it left unread, and the driver
//   takes those back for the next turn. `daemon.get_models` answers the
//   account's catalogue.
// - Resuming an id with no transcript fails at `open_session` with a clear
//   "找不到源会话 transcript" error: the engine relaunches with a fresh
//   session.
//
// The worker argv carries the isolation and the Core's MCP server; the policy
// is appended to Qoder's preset through the session initialize.
export function createQoderDriver({ config, logger, host, timeouts, probe }) {
  // What lives and dies with one process: the daemon connection, its requests,
  // the session worker it started, and the live turn.
  let link = null;
  // The engine attaches transport before RuntimeProcess calls launch().
  let transport = null;

  const childEnv = (authorityToken) => {
    const env = {
      ...runtimeChildEnv(config, authorityToken),
      ...qoderLaunchEnv(config),
      QODER_AGENT_SDK_DAEMON: '1',
      QODER_AGENT_SDK_ENTRYPOINT: 'sdk-ts',
      QODER_AGENT_SDK_VERSION: CLIENT_VERSION,
    };
    // The SDK's own launcher drops it: a host NODE_OPTIONS must not reach the CLI.
    delete env.NODE_OPTIONS;
    return env;
  };

  const cliBin = () => qoderCliBin(config, process.env) || config.qoderBin || '';

  function send(attached, message) {
    const text = JSON.stringify(message);
    attached.io.write(`${text}\n`);
    attached.io.trace('out', text);
  }

  // One daemon-scope request (`daemon.<method>`). `sessionId` scopes it to a
  // session (close_session); it also routes the answer.
  function daemonRequest(attached, method, params = {}, { sessionId, timeoutMs = timeouts.controlTimeoutMs } = {}) {
    const requestId = `sdk_daemon_${attached.nextRequestId++}`;
    return controlCall(attached, attached.daemonPending, requestId, timeoutMs, (requestIdValue) => ({
      type: 'control_request',
      request_id: requestIdValue,
      ...(sessionId ? { session_id: sessionId } : {}),
      request: { type: `daemon.${method}`, ...params },
    }));
  }

  // One session-scope control request (`initialize`, `interrupt`, `set_model`).
  function sessionRequest(attached, request, timeoutMs = timeouts.controlTimeoutMs) {
    const requestId = randomUUID();
    return controlCall(attached, attached.sessionPending, requestId, timeoutMs, (requestIdValue) => ({
      type: 'control_request',
      request_id: requestIdValue,
      ...(attached.sessionId ? { session_id: attached.sessionId } : {}),
      request,
    }));
  }

  function controlCall(attached, pending, requestId, timeoutMs, frame) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Qoder control request timed out`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        send(attached, frame(requestId));
      } catch (error) {
        pending.delete(requestId);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function answer(attached, requestId, response) {
    try {
      send(attached, { type: 'control_response', response: { request_id: requestId, ...response } });
    } catch (error) {
      logger.warn('qoder_control_response_failed', { error: safe(error) });
    }
  }

  // A `control_response` settles the daemon or session request that asked.
  function controlResponse(attached, response) {
    const requestId = response?.request_id;
    if (typeof requestId !== 'string') return;
    const pending = attached.daemonPending.get(requestId) ?? attached.sessionPending.get(requestId);
    if (!pending) return;
    attached.daemonPending.delete(requestId);
    attached.sessionPending.delete(requestId);
    if (response.subtype === 'error') {
      const error = new Error(response.error || 'Qoder control request failed');
      if (response.code) error.code = response.code;
      pending.reject(error);
      return;
    }
    pending.resolve(response.response ?? {});
  }

  // A request for a person's decision. Nothing can answer it here.
  function declineRequest(attached, message) {
    const subtype = safe(message.request?.subtype ?? message.request?.type ?? 'unknown');
    host.interactionDeclined(subtype);
    answer(attached, message.request_id, { subtype: 'error', error: UNATTENDED });
  }

  function resultError(message) {
    const subtype = typeof message.subtype === 'string' ? message.subtype : '';
    const detail = typeof message.result === 'string' && message.result
      ? message.result
      : Array.isArray(message.errors) ? message.errors.filter(Boolean).join(' | ') : '';
    let error = null;
    if (subtype && subtype !== 'success') error = new Error(detail || `qoder turn ended: ${subtype}`);
    else if (message.is_error === true) error = new Error(detail || 'qoder turn failed');
    if (error && /not logged in|please run \/login/i.test(error.message)) error.kind = 'auth';
    // Bun's HTTP proxy transport reports tunnel refusals only in this exact
    // CLI error format (measured on 1.1.106), without error_notification.
    const tunnelStatus = /^Proxy refused to open a tunnel:\s*([1-5]\d\d)(?:\s|$)/.exec(detail)?.[1];
    if (error) error.failure = runtimeFailure({ status: message.status_code ?? tunnelStatus,
      code: String(message.error_code ?? '') });
    return error;
  }

  function turnFailure(turn, message) {
    turn.error ??= resultError(message);
    if (turn.error && turn.reportedFailure) turn.error.failure = { ...turn.reportedFailure, ...turn.error.failure };
  }

  function turnUsage(turn, message) {
    const usage = message?.usage;
    if (!usage || typeof usage !== 'object') return;
    const input = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
    const cacheRead = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
    const cacheWrite = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
    const output = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
    turn.usage.inputTokens += input + cacheRead + cacheWrite;
    turn.usage.cachedInputTokens += cacheRead;
    turn.usage.outputTokens += output;
    // The CN gateway bills `auto` in credits and leaves the token counts at zero;
    // whatever it does report goes up as it stands.
    host.usage({ ...turn.usage, ...(Number.isFinite(message.total_cost_usd) ? { costUsd: message.total_cost_usd } : {}) });
  }

  // One `user` frame. Its uuid is what the worker's lifecycle frames name, so
  // every message the turn was given is tracked until it says what it did.
  function writeMessage(attached, turn, body, steer) {
    const uuid = randomUUID();
    turn.queued.set(uuid, steer);
    try {
      send(attached, {
        type: 'user',
        ...(attached.sessionId ? { session_id: attached.sessionId } : {}),
        uuid,
        message: { role: 'user', content: [{ type: 'text', text: body }] },
        parent_tool_use_id: null,
      });
    } catch (error) {
      turn.queued.delete(uuid);
      if (steer) {
        steer.dropped(error);
        return;
      }
      attached.turn = null;
      turn.error = error;
      turn.handle.ended({ error, refused: true });
    }
  }

  function settle(attached, turn, message) {
    if (attached.turn !== turn) return;
    turnFailure(turn, message);
    turnUsage(turn, message);
    attached.turn = null;
    if (!turn.error) {
      // A run that answered has drained what it held: the worker reads a queued
      // message before its next model request, so a steer with no lifecycle of
      // its own went into this turn. A turn that ended on an error may not have:
      // those stay unseen, and the engine queues them for the next turn.
      for (const steer of turn.queued.values()) steer?.taken();
    }
    turn.queued.clear();
    for (const { resolve } of turn.cancels) resolve();
    turn.handle.ended({ error: turn.error });
  }

  // `msg_lifecycle_v1`: what the worker did with one message it was given.
  // `queued` only says it holds it; `started` is that the run has read it, and
  // `cancelled` that it was taken out again.
  function messageLifecycle(attached, message) {
    const turn = attached.turn;
    const uuid = message.command_uuid;
    if (!turn || typeof uuid !== 'string' || !turn.queued.has(uuid)) return;
    const steer = turn.queued.get(uuid);
    if (!steer) return;
    if (message.state === 'started') {
      turn.queued.delete(uuid);
      steer.taken();
    } else if (message.state === 'cancelled') {
      turn.queued.delete(uuid);
      steer.dropped(new Error('qoder took the steer out of its queue'));
    }
  }

  // An interrupt reports the messages the worker still holds. They would run as
  // a turn of their own once the interrupted one lets go, so the driver takes
  // them back (the engine queues them for the next turn) and asks the worker to
  // forget them.
  function releaseQueued(attached, turn, queued) {
    for (const uuid of Array.isArray(queued) ? queued : []) {
      if (typeof uuid !== 'string' || !turn.queued.has(uuid)) continue;
      const steer = turn.queued.get(uuid);
      turn.queued.delete(uuid);
      sessionRequest(attached, { subtype: 'cancel_async_message', message_uuid: uuid }, timeouts.controlTimeoutMs)
        .catch((error) => logger.warn('qoder_cancel_queued_failed', { error: safe(error) }));
      steer?.dropped(new Error('qoder ended its turn with the steer still queued'));
    }
  }

  function sessionFrame(attached, message) {
    const { type } = message;
    if (type === 'control_response') {
      controlResponse(attached, message.response);
    } else if (type === 'control_request') {
      declineRequest(attached, message);
    } else if (type === 'command_lifecycle') {
      messageLifecycle(attached, message);
    } else if (type === 'system' && message.subtype === 'init') {
      const turn = attached.turn;
      if (turn) {
        // The worker has the prompt in its transcript.
        if (!turn.acknowledged) {
          turn.acknowledged = true;
          turn.handle.acknowledged();
        }
        if (typeof message.model === 'string' && message.model) host.settingsChanged({ model: message.model });
      }
      const loaded = [...(message.plugins ?? []), ...(message.mcp_servers ?? [])]
        .map((item) => (typeof item === 'string' ? item : item?.name))
        .filter((name) => /openviking/i.test(String(name ?? '')));
      if (loaded.length > 0) host.openVikingLoaded(loaded);
    } else if (type === 'system' && message.subtype === 'available_models_update') {
      const models = message.models ?? message.available_models ?? message.availableModels ?? message.data?.models;
      if (Array.isArray(models) && models.length > 0) {
        attached.catalogue = qoderModelEntries(models, attached.launched.model);
      }
    } else if (type === 'error_notification' && attached.turn) {
      const detail = message.error_details;
      attached.turn.reportedFailure = runtimeFailure({
        status: message.status_code ?? detail?.status_code,
        code: String(message.error_code ?? detail?.code ?? ''),
      });
    } else if (type === 'assistant') {
      assistantFrame(attached, message);
    } else if (type === 'user') {
      toolResults(attached, message);
    } else if (type === 'result') {
      if (attached.turn) {
        settle(attached, attached.turn, message);
      } else if (!attached.ready) {
        // The worker ended before its session was initialized: the transcript
        // it was launched to resume is not there, or it refused to start.
        attached.unloadableReject(resultError(message) ?? new Error('qoder session ended before initialization'));
      }
    }
  }

  function assistantFrame(attached, message) {
    if (!attached.turn) return;
    const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking') {
        host.modelWorking(true);
        host.thinking(block.thinking ?? '');
      } else if (block.type === 'text' && block.text) {
        host.modelWorking(true);
        host.note(String(block.text));
      } else if (block.type === 'tool_use') {
        host.modelWorking(false);
        // 1.1.106 wraps actual MCP invocations in mcp_call. Discovery via
        // mcp_get does not invoke the named tool and must stay separate.
        const wrapped = block.name === 'mcp_call' && typeof block.input?.toolName === 'string'
          && /^mcp__.+__.+$/.test(block.input.toolName);
        host.toolCalled({ id: block.id, name: wrapped ? block.input.toolName : String(block.name ?? 'unknown tool'),
          ...(wrapped ? { label: 'mcp_call' } : {}), input: wrapped ? block.input.arguments : block.input });
      }
    }
  }

  function toolResults(attached, message) {
    if (!attached.turn) return;
    const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of blocks) {
      if (block?.type !== 'tool_result') continue;
      host.toolEnded({ id: block.tool_use_id, failed: block.is_error === true, output: block.content });
    }
  }

  // The complete argv the daemon starts the session's worker with. `resume`
  // and the settings are what this process was launched for, so the engine can
  // ask for exactly one session per process.
  function workerArgs(attached, authorityToken) {
    const { resume, sessionId, model } = attached.launched;
    const mcpConfig = path.join(attached.dir, 'mcp-config.json');
    fs.writeFileSync(mcpConfig, JSON.stringify({
      mcpServers: { ...qoderAdditionalMcpServers(config), personal_agent: agentToolServer(config, authorityToken) },
    }), { encoding: 'utf8', mode: 0o600 });
    return [
      '--print',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--permission-mode', 'bypassPermissions',
      '--disallowed-tools', 'AskUserQuestion',
      // The owner's own instruction files, plugins and skills stay out; the
      // init frame reports anything a release still loads.
      '--setting-sources', '',
      '--disable-builtin-skills',
      '--tools', 'default',
      '--strict-mcp-config',
      '--mcp-config', mcpConfig,
      ...(model ? ['--model', model] : []),
      ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    ];
  }

  // The session's first control request: the appended policy and what the
  // session runtime should report. Resolves with the daemon's answer, or with
  // the worker's end when it could not start at all.
  function startSession(attached) {
    const params = attached.params;
    const pending = sessionRequest(attached, {
      type: 'initialize',
      modelPolicyProvider: false,
      supportsCatalogReadyInitialize: true,
      supportsAvailableModelsUpdate: true,
      supportsCommandsChanged: true,
      initializeTimeoutMs: timeouts.startTimeoutMs,
      ...(params.systemPrompt ? { appendSystemPrompt: params.systemPrompt } : {}),
    }, timeouts.startTimeoutMs);
    pending.catch(() => {});
    return Promise.race([pending, attached.unloadable]).then((response) => {
      attached.ready = true;
      if (Array.isArray(response.models)) attached.catalogue = qoderModelEntries(response.models, attached.launched.model);
      return response;
    });
  }

  function sessionResult(attached, empty = false) {
    return {
      sessionId: attached.launched.sessionId,
      ...(attached.launched.model ? { model: attached.launched.model } : {}),
      ...(attached.catalogue ? { models: attached.catalogue } : {}),
      ...(empty ? { empty: true } : {}),
    };
  }

  async function openSession(attached, resume) {
    const opened = await daemonRequest(attached, 'open_session', {
      cwd: config.workspace,
      worker_args: workerArgs(attached, attached.authorityToken),
    }, { timeoutMs: timeouts.startTimeoutMs }).catch((error) => {
      if (resume && SESSION_LOST.test(error.message)) throw Object.assign(error, { relaunch: true });
      throw error;
    });
    attached.sessionId = opened?.session_id ?? attached.launched.sessionId;
    try {
      await startSession(attached);
    } catch (error) {
      if (resume && SESSION_LOST.test(error.message)) throw Object.assign(error, { relaunch: true });
      throw error;
    }
    return sessionResult(attached, false);
  }

  return {
    id: QODER_RUNTIME_ID,
    policyVersion: 'qoder-daemon-v1',
    startHint: 'is the Qoder CLI installed and signed in? (QODER_BIN, or run qoderclicn)',

    async preflight() {
      const bin = cliBin();
      if (!bin) throw new Error('qoderclicn was not found; install the Qoder CLI or set QODER_BIN');
      const result = await probe(bin, ['--version'], childEnv(''));
      assertSupportedQoderVersion(result.stdout || result.stderr);
    },

    launch({ dir, authorityToken, systemPrompt, resume, model }) {
      const bin = cliBin();
      if (!bin) throw new Error('qoderclicn was not found; install the Qoder CLI or set QODER_BIN');
      link = {
        io: transport,
        dir,
        authorityToken,
        params: { systemPrompt, model },
        launched: { sessionId: resume ?? randomUUID(), resume: Boolean(resume), model: model ?? '' },
        sessionId: null,
        ready: false,
        daemonPending: new Map(),
        sessionPending: new Map(),
        catalogue: null,
        turn: null,
        nextRequestId: 1,
        daemonVersion: '',
      };
      // Rejects when the worker ends before its session is initialized.
      link.unloadable = new Promise((_, reject) => { link.unloadableReject = reject; });
      link.unloadable.catch(() => {});
      link.reader = new BoundedLineReader({
        maxLineBytes: MAX_LINE_BYTES,
        label: 'qoder daemon stdout line',
        onLine: (line) => {
          link.io.trace('in', line);
          let message;
          try { message = JSON.parse(line); } catch { return; }
          if (!message || typeof message !== 'object') return;
          try { sessionFrame(link, message); } catch (error) {
            logger.warn('qoder_line_error', { error: safe(error) });
          }
        },
      });
      return {
        command: bin,
        args: ['--sdk'],
        env: childEnv(authorityToken),
      };
    },

    attach(io) {
      transport = io;
      if (link) link.io = io;
    },

    receive(chunk) {
      try { link.reader.push(chunk); } catch (error) { host.fatal(error); }
    },

    detach(error) {
      const attached = link;
      if (!attached) return;
      link = null;
      transport = null;
      for (const pending of [...attached.daemonPending.values()]) pending.reject(error);
      for (const pending of [...attached.sessionPending.values()]) pending.reject(error);
      for (const { reject } of attached.turn?.cancels ?? []) reject(error);
      attached.unloadableReject?.(error);
    },

    async connect() {
      const response = await daemonRequest(link, 'initialize', {
        daemon_protocol_version: DAEMON_PROTOCOL_VERSION,
        sdk_version: CLIENT_VERSION,
        capabilities: ['multi_session_v2'],
        auth: qoderAuthPayload(config, process.env),
      }, { timeoutMs: timeouts.startTimeoutMs });
      link.daemonVersion = String(response?.daemon_version ?? '');
      // The worker folds a message written mid-turn into its run (measured on
      // qoderclicn 1.1.104); what it left unread comes back on the interrupt.
      return { version: link.daemonVersion, steer: true };
    },

    // A fresh session has no transcript until its first prompt.
    open: () => openSession(link, false),

    // The worker was launched with --resume: a transcript the daemon cannot
    // find fails the open, and the engine relaunches with a fresh session.
    resume: () => openSession(link, true),

    // The model is applied to the live session; effort is not a Qoder setting.
    async applySettings({ model }) {
      if (!model) return {};
      await sessionRequest(link, { subtype: 'set_model', model });
      return { model };
    },

    async listModels() {
      const response = await daemonRequest(link, 'get_models', {});
      const models = response?.models;
      if (Array.isArray(models) && models.length > 0) {
        link.catalogue = qoderModelEntries(models, link.launched.model);
      }
      return link.catalogue;
    },

    prompt(body, handle) {
      const turn = {
        handle,
        acknowledged: false,
        error: null,
        cancelling: false,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        cancels: [],
        queued: new Map(),
      };
      link.turn = turn;
      writeMessage(link, turn, body, null);
    },

    // The worker takes a message into the run it is on: it reads it before its
    // next model request, and says so in the message's lifecycle (or with the
    // turn's result, whatever it had held).
    canSteer: () => Boolean(link?.turn) && !link.turn.cancelling,

    steer(body, handle) {
      const turn = link?.turn;
      if (!turn) {
        handle.dropped(new Error('qoder has no turn to steer'));
        return;
      }
      writeMessage(link, turn, body, handle);
    },

    // Resolves when the interrupted turn is over, at its result. What the worker
    // still held is taken back, so it does not answer it on its own.
    cancel() {
      const attached = link;
      const { turn } = attached;
      if (!turn) return Promise.resolve();
      turn.cancelling = true;
      const settled = new Promise((resolve, reject) => { turn.cancels.push({ resolve, reject }); });
      sessionRequest(attached, { subtype: 'interrupt' }, timeouts.controlTimeoutMs)
        .then((response) => releaseQueued(attached, turn, response?.still_queued))
        .catch((error) => logger.warn('qoder_turn_cancel_failed', { error: safe(error) }));
      return settled;
    },
  };
}
