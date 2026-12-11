// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { agentToolEnv, agentToolServer, toolCallTimeoutMs } from '../../actions/api.mjs';
import { CodexAuthMonitor, codexAccountSummary } from '../../codex-auth.mjs';
import { parseAppServerModels, turnErrorFailure, turnErrorText } from '../../codex-runtime.mjs';
import { safeError as safe } from '../../logger.mjs';
import { codexIsolationArgs } from '../../ov-isolation.mjs';
import { routerToolHookArgs } from '../../router-tool-hook.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

/**
 * One CLI that serves the Codex app-server protocol: where it differs from
 * the next, as data and pure functions.
 *
 * @typedef {object} AppServerDialect
 * @property {string} id  catalog id
 * @property {string} policyVersion  part of the policy hash: a new one retires stored sessions
 * @property {string} bin  the config key of the CLI's binary
 * @property {string[]} configArgs  `-c` overrides for this daemon-owned app-server
 * @property {(env: object) => string} configFile  the owner's config file, read for the
 *   OpenViking pieces the launch switches off (ov-isolation.mjs)
 * @property {(environment: object, profile: string, actions: object, config: object) => object} sanitizeEnv
 * @property {string} [startHint]  see the driver contract
 */

const MODEL_ITEMS = new Set(['reasoning', 'agentMessage', 'agent_message']);
const tomlString = (value) => JSON.stringify(value);

// What approvalPolicy 'never' leaves to answer: each denial lets the turn
// continue, so the model can still reply. An empty answer map means no
// answer, never an invented choice.
const UNATTENDED_ANSWERS = Object.freeze({
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  execCommandApproval: { decision: 'denied' },
  applyPatchApproval: { decision: 'denied' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'item/tool/requestUserInput': { answers: {} },
  'mcpServer/elicitation/request': { action: 'cancel', content: null },
});

function cleanToolPart(value, fallback) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 80) : fallback;
}

// A tool item as the activity log names it: the tool, the label the viewer
// shows, the MCP server or namespace it belongs to, and its input.
function toolCall(item) {
  switch (item.type) {
    case 'mcpToolCall': {
      const server = cleanToolPart(item.server, 'mcp');
      const name = cleanToolPart(item.tool, 'tool');
      return { name, label: `${server} · ${name}`, server, input: item.arguments };
    }
    case 'dynamicToolCall': {
      const server = cleanToolPart(item.namespace, 'dynamic');
      const name = cleanToolPart(item.tool, 'tool');
      return { name, label: `${server} · ${name}`, server, input: item.arguments };
    }
    case 'commandExecution': {
      const name = cleanToolPart(item.commandActions?.find((action) => action?.name)?.name, 'shell');
      return { name, label: name === 'shell' ? '运行命令' : `运行命令 · ${name}`, input: item.command };
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return {
        name: 'file_change',
        label: changes.length > 0 ? `修改文件 · ${changes.length}` : '修改文件',
        input: changes.map((change) => `${change?.kind?.type ?? change?.kind ?? ''} ${change?.path ?? ''}`.trim()).join('\n'),
      };
    }
    case 'webSearch':
      return { name: 'web_search', label: '搜索网页', input: item.query };
    case 'imageView':
      return { name: 'image_view', label: '查看图片', input: item.path };
    case 'imageGeneration':
      return { name: 'image_generation', label: '生成图片', input: item.revisedPrompt };
    case 'collabAgentToolCall':
      return {
        name: cleanToolPart(typeof item.tool === 'string' ? item.tool : item.tool?.type, 'collaboration'),
        label: '协作 Agent',
        input: item.prompt,
      };
    default:
      return null;
  }
}

function toolOutput(item) {
  switch (item.type) {
    case 'mcpToolCall': return item.result?.content ?? item.result?.structuredContent;
    case 'dynamicToolCall': return item.contentItems;
    case 'commandExecution': return item.aggregatedOutput;
    case 'fileChange': return Array.isArray(item.changes) ? item.changes.map((change) => change?.diff ?? '').join('\n') : undefined;
    case 'webSearch': return item.results;
    case 'imageGeneration': return item.savedPath;
    default: return undefined;
  }
}

// The Codex app-server (`codex app-server --listen stdio://`, and TraeX's
// `traecli app-server`, which speaks the same protocol) as an engine driver
// (engine.mjs, the driver contract): JSON-RPC without the `jsonrpc` member,
// one object per line. One thread serves every inbound line.
//
// Measured on codex-cli 0.160.0 (handshake and model/list) and traecli
// 0.217.0 (turns):
// - `turn/start` answers with the turn's id at once; `turn/started` follows,
//   and `turn/completed` names the turn with its status: `completed`,
//   `failed` (with the error), `interrupted`.
// - `turn/steer { expectedTurnId }` answers once the app-server has taken the
//   message for the turn, which then runs until the model has read it; it
//   answers `no active turn to steer` when the turn is over.
// - `turn/interrupt` answers `{}` and the turn completes as `interrupted`.
// - Model and effort ride on every `turn/start`: a thread/resume does not
//   apply its config to a thread that is already loaded.
//
// The conversation policy goes in as developer instructions, the Core's MCP
// server and the switches that keep OpenViking's own plugin out as `-c`
// overrides of the launch.
export function createAppServerDriver(dialect, { config, logger, host, timeouts, auth = {} }) {
  // What lives and dies with one process: its peer, the thread it serves,
  // what the next turn/start asks for, and the turn (see `prompt` below).
  let link = null;
  let authGeneration = 0;
  let loadedAuthGeneration = 0;
  let requiresOpenaiAuth = true;
  let signedOut = false;
  let accountSummary = null;
  let accountReadSeq = 0;
  const monitor = dialect.id === 'codex' && auth.authMonitor !== false
    ? new CodexAuthMonitor(auth.authFile ?? path.join(path.dirname(dialect.configFile(process.env)), 'auth.json'), () => {
      authGeneration += 1;
      signedOut = requiresOpenaiAuth && monitor.identity === 'signed-out';
      host.accountChanged();
    }, auth.authMonitorOptions)
    : null;
  const switchingAccount = () => authGeneration !== loadedAuthGeneration;

  const request = (attached, method, params, timeoutMs = timeouts.controlTimeoutMs, id = undefined) => attached.peer
    .request(method, params, timeoutMs, id);

  async function readAccount(attached) {
    const sequence = ++accountReadSeq;
    try {
      const result = await request(attached, 'account/read', { refreshToken: false },
        auth.accountReadTimeoutMs ?? 10_000, `sa-account-${sequence}`);
      if (link !== attached || attached.authGeneration !== authGeneration || sequence !== accountReadSeq
        || !result || !Object.hasOwn(result, 'account')) return;
      accountSummary = codexAccountSummary(result);
      if (typeof result.requiresOpenaiAuth === 'boolean') {
        requiresOpenaiAuth = result.requiresOpenaiAuth;
        signedOut = requiresOpenaiAuth && result.account === null;
      } else if (result.account !== null) {
        signedOut = false;
      }
      host.accountReady();
    } catch {
      // Older app-servers may lack account/read. Thread startup and file monitoring continue.
      if (link === attached) logger.info('codex_account_read_failed');
    }
  }

  function threadParams({ model, effort, systemPrompt }) {
    const workers = config.scheduler === 'workers';
    return {
      // The policy rides thread/start and thread/resume, never the command
      // line: Windows caps a command line, which the policy can exceed.
      developerInstructions: systemPrompt,
      cwd: config.workspace,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      ...(effort || workers ? { config: {
        ...(effort ? { model_reasoning_effort: effort } : {}),
        // Headless sessions cannot approve the daemon-installed hook interactively.
        // App-server reads this override on both thread/start and thread/resume.
        ...(workers ? { bypass_hook_trust: true } : {}),
      } } : {}),
      ...(model ? { model } : {}),
    };
  }

  // Adopt a thread result as the process's thread. The thread was given the
  // requested model and effort; where none was requested, it says its own.
  function adopt(attached, threadId, result, { model, effort }) {
    attached.threadId = threadId;
    attached.settings = { model, effort };
    loadedAuthGeneration = attached.authGeneration;
    return {
      sessionId: threadId,
      model: model || (typeof result?.model === 'string' ? result.model : ''),
      effort: effort || (typeof result?.reasoningEffort === 'string' ? result.reasoningEffort : ''),
    };
  }

  // ---- the turn --------------------------------------------------------------

  // The app-server has named the turn: from here on it can be steered and
  // interrupted.
  function started(turn, turnId) {
    if (turn.id !== null || !turnId) return;
    turn.id = turnId;
    turn.handle.acknowledged();
    if (turn.interrupted) interrupt(turn);
  }

  function interrupt(turn) {
    request(link, 'turn/interrupt', { threadId: link.threadId, turnId: turn.id }).catch((error) => {
      logger.warn(`${dialect.id}_turn_cancel_failed`, { error: safe(error) });
    });
  }

  function endTurn(turn, outcome) {
    // First: ended() may start the next turn before it returns.
    link.turn = null;
    for (const { resolve } of turn.cancels) resolve();
    turn.handle.ended(outcome);
  }

  // ---- what the app-server sends ---------------------------------------------

  // The answer to a turn/steer, read in pipe order: where it stands relative
  // to turn/completed decides whether the turn had the message.
  function onFrame(message) {
    const { turn } = link;
    if (message.method !== undefined || !turn?.steers.has(message.id)) return;
    const steer = turn.steers.get(message.id);
    turn.steers.delete(message.id);
    if (message.error) steer.dropped(new Error(message.error.message || `${dialect.id} rpc error`));
    else steer.taken();
  }

  function onMessage({ id, method, params = {} }) {
    if (id !== undefined) {
      // Also for a thread this connection has replaced: its turn must be able
      // to finish shutting down.
      const result = UNATTENDED_ANSWERS[method];
      link.peer.respond(id, result === undefined
        ? { error: { code: -32601, message: 'This unattended daemon does not support this server request.' } }
        : { result });
      host.interactionDeclined(safe(method));
      return;
    }
    if (method === 'account/updated' && monitor) {
      void readAccount(link);
      return;
    }
    // A thread this connection has replaced by a fresh one may still emit
    // notifications; they are not this thread's turn.
    const threadId = params.threadId ?? params.turn?.threadId ?? null;
    if (threadId && link.threadId && threadId !== link.threadId) return;
    const { turn } = link;
    if (!turn) return;
    if (method === 'error') {
      // What the app-server is retrying, with its kind (`willRetry`).
      if (params.willRetry === true) turn.retrying = turnErrorFailure(params.error) ?? turn.retrying;
    } else if (method === 'turn/started') {
      started(turn, params.turn?.id ?? params.turnId ?? null);
    } else if (method === 'turn/completed') {
      turnCompleted(turn, {
        id: params.turn?.id ?? params.turnId ?? null,
        status: params.turn?.status ?? params.status,
        error: params.turn?.error ?? params.error,
      });
    } else if (method === 'item/started') {
      itemStarted(turn, params.item ?? {});
    } else if (method === 'item/completed') {
      itemCompleted(turn, params.item ?? {});
    } else if (method === 'thread/tokenUsage/updated') {
      const last = params.tokenUsage?.last;
      // The last model call: what it sent is the context so far.
      if (last) {
        host.usage({
          inputTokens: last.inputTokens,
          cachedInputTokens: last.cachedInputTokens,
          outputTokens: last.outputTokens,
          reasoningTokens: last.reasoningOutputTokens,
          contextWindow: params.tokenUsage.modelContextWindow,
        });
      }
    }
  }

  function turnCompleted(turn, { id, status, error }) {
    // The end of another turn: one an interrupt abandoned before this one.
    if (turn.id && id && id !== turn.id) return;
    // A very fast turn may complete without a turn/started. `interrupted` is
    // an end like `completed`: the engine names a turn it cancelled.
    if (status !== 'failed') {
      endTurn(turn, {});
      return;
    }
    // A turn that failed after retries may end on an error that only says
    // "other" (TraeX): what the app-server was retrying is then the cause.
    const reported = turnErrorFailure(error);
    const failure = reported && (reported.status || reported.code !== 'OTHER') ? reported : turn.retrying ?? reported;
    endTurn(turn, { error: Object.assign(new Error(turnErrorText(error) || '未知错误'), failure ? { failure } : {}) });
  }

  function itemStarted(turn, item) {
    host.modelWorking(MODEL_ITEMS.has(item.type));
    // Running tools are visible before they finish.
    toolCalled(turn, item);
  }

  function toolCalled(turn, item) {
    const tool = toolCall(item);
    if (!tool || turn.tools.has(item.id)) return;
    turn.tools.add(item.id);
    host.toolCalled({ id: item.id, title: tool.label, ...tool });
  }

  function itemCompleted(turn, item) {
    if (MODEL_ITEMS.has(item.type)) host.modelWorking(false);
    if (item.type === 'reasoning') {
      host.thinking([...(item.summary ?? []), ...(item.content ?? [])]
        .filter((part) => typeof part === 'string').join('\n').trim());
      return;
    }
    const text = item.text ?? item.message?.text;
    if (MODEL_ITEMS.has(item.type)) {
      // Telemetry only: the model reaches a person through a delivery tool.
      if (text) host.note(String(text));
      return;
    }
    if (!toolCall(item)) return;
    // A call that finished before its start was reported is still a call.
    toolCalled(turn, item);
    const error = item.error?.message ?? item.failure;
    const failed = item.status === 'failed' || item.status === 'declined' || Boolean(error);
    const output = toolOutput(item);
    host.toolEnded({
      id: item.id,
      failed,
      output: failed ? error ?? output : output,
      ...(Number.isInteger(item.exitCode) ? { exitCode: item.exitCode } : {}),
    });
  }

  // ---- the driver ------------------------------------------------------------

  return {
    id: dialect.id,
    policyVersion: dialect.policyVersion,
    ...(dialect.startHint ? { startHint: dialect.startHint } : {}),

    get account() {
      if (!monitor || (!switchingAccount() && !requiresOpenaiAuth && accountSummary?.type === 'signed-out')) return null;
      return { ...accountSummary, switching: switchingAccount(), signedOut };
    },
    startAuthMonitor: () => monitor?.start(),
    stopAuthMonitor: () => monitor?.stop(),

    launch({ authorityToken }) {
      // The daemon's agent tools ride along as an MCP stdio adapter to the Core.
      const tools = agentToolServer(config, authorityToken);
      return {
        command: config[dialect.bin],
        args: [
          'app-server', '--listen', 'stdio://',
          ...dialect.configArgs,
          ...(config.scheduler === 'workers' ? routerToolHookArgs() : []),
          // The CLI's own OpenViking plugin stays off (ov-isolation.mjs).
          ...codexIsolationArgs(dialect.configFile(process.env)),
          '-c', `mcp_servers.personal_agent.command=${tomlString(tools.command)}`,
          '-c', `mcp_servers.personal_agent.args=${JSON.stringify(tools.args)}`,
          '-c', 'mcp_servers.personal_agent.startup_timeout_sec=10',
          '-c', `mcp_servers.personal_agent.tool_timeout_sec=${Math.ceil(toolCallTimeoutMs(config.sendTimeoutMs) / 1_000)}`,
        ],
        env: dialect.sanitizeEnv(process.env, config.profile, agentToolEnv(config, authorityToken), config),
      };
    },

    attach(io) {
      link = { threadId: null, settings: { model: '', effort: '' }, turn: null, authGeneration };
      accountSummary = null;
      signedOut = requiresOpenaiAuth && authGeneration > 0 && monitor?.identity === 'signed-out';
      link.peer = new JsonRpcPeer({
        ...io,
        // Account frames can carry the full email. Keep the trace entry without its payload.
        ...(monitor ? { trace: (direction, frame) => io.trace?.(direction,
          direction === 'in' && /"(?:id"\s*:\s*"sa-account-\d+"|method"\s*:\s*"account\/updated")/.test(frame)
            ? '{"accountFrame":"redacted"}' : frame) } : {}),
        label: dialect.id,
        logger,
        idPrefix: 'sa',
        defaultTimeoutMs: timeouts.controlTimeoutMs,
        // The app-server's frames carry no `jsonrpc` member.
        envelope: ({ jsonrpc, ...frame }) => frame,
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
      peer.close(error);
      for (const { reject } of turn?.cancels ?? []) reject(error);
    },

    async connect() {
      const attached = link;
      const initialized = await request(attached, 'initialize', {
        clientInfo: { name: 'ov-superagent', version: '1' },
        capabilities: { experimentalApi: true },
      }, timeouts.startTimeoutMs);
      attached.peer.notify('initialized', {});
      if (monitor) void readAccount(attached);
      return { version: String(initialized?.userAgent ?? '') };
    },

    async open(params) {
      const attached = link;
      const result = await request(attached, 'thread/start', threadParams(params), timeouts.startTimeoutMs);
      if (!result?.thread?.id) throw new Error('thread/start returned no thread id');
      return adopt(attached, result.thread.id, result, params);
    },

    // The app-server keeps the resumed thread's context.
    async resume(sessionId, params) {
      const attached = link;
      try {
        const result = await request(attached, 'thread/resume', { ...threadParams(params), threadId: sessionId }, timeouts.startTimeoutMs);
        return { ...adopt(attached, result?.thread?.id ?? sessionId, result, params), empty: false };
      } catch (error) {
        // A superseded connection says nothing about the stored transcript.
        if (link === attached && attached.authGeneration !== authGeneration) error.relaunch = 'account';
        else if (link === attached && signedOut) error.kind = 'auth';
        throw error;
      }
    },

    // Nothing to send: the next turn/start carries them. '' is no override,
    // and names nothing the session runs.
    async applySettings({ model, effort }) {
      link.settings = { model, effort };
      return { ...(model ? { model } : {}), effort };
    },

    // Null, the catalogue as it was, when the server cannot say (it lacks
    // model/list, or does not answer).
    async listModels() {
      try {
        const result = await request(link, 'model/list', {});
        return parseAppServerModels(result?.data);
      } catch (error) {
        logger.info(`${dialect.id}_model_list_failed`, { error: safe(error) });
        return null;
      }
    },

    prompt(body, handle) {
      const attached = link;
      const turn = {
        handle,
        // Named by the answer to turn/start, or by turn/started.
        id: null,
        // turn/steer requests the app-server has not answered, by request id.
        steers: new Map(),
        interrupted: false,
        // The failure of the model request the app-server retried last.
        retrying: null,
        // Tool items reported as called.
        tools: new Set(),
        // cancel() calls waiting for the turn to be over.
        cancels: [],
      };
      attached.turn = turn;
      const { model, effort } = attached.settings;
      // Never timed out: an answer that is late is still the turn's.
      request(attached, 'turn/start', {
        threadId: attached.threadId,
        input: [{ type: 'text', text: body }],
        ...(model ? { model } : {}),
        effort: effort || null,
      }, Infinity).then((result) => {
        if (link === attached && attached.turn === turn) started(turn, result?.turn?.id ?? null);
      }, (error) => {
        // detach() answered it: the process is gone and its turn with it.
        if (link !== attached || attached.turn !== turn) return;
        logger.warn(`${dialect.id}_turn_start_failed`, { error: safe(error) });
        endTurn(turn, { error, refused: true });
      });
    },

    // A steer names the turn it joins.
    canSteer: () => link.turn.id !== null && !link.turn.interrupted,

    steer(body, handle) {
      const attached = link;
      const { turn } = attached;
      const id = attached.peer.nextId();
      turn.steers.set(id, handle);
      request(attached, 'turn/steer', {
        threadId: attached.threadId,
        expectedTurnId: turn.id,
        input: [{ type: 'text', text: body }],
      }, Infinity, id).catch((error) => {
        // Could not be written. An answer was read as its frame arrived.
        if (link === attached && attached.turn === turn && turn.steers.delete(id)) handle.dropped(error);
      });
    },

    // Resolves when the turn is over. A turn/start still unanswered has no id
    // to interrupt yet: its turn is interrupted when it is named.
    cancel() {
      const { turn } = link;
      turn.interrupted = true;
      if (turn.id !== null) interrupt(turn);
      return new Promise((resolve, reject) => { turn.cancels.push({ resolve, reject }); });
    },
  };
}
