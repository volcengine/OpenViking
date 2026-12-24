// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { DshWorkerPool, dshWorkerConcurrency } from './dsh-worker.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn, spawnDetached } from './platform/index.mjs';
import { terminateProcessTree } from './process-utils.mjs';
import { agentToolEnv, agentToolServer, toolCallTimeoutMs } from './actions/api.mjs';
import { assembleWorkerPolicy, workerPreferencesContext } from './conversation-policy.mjs';
import { addInputUsage } from './runtime/usage.mjs';
import { sanitizePiEnv } from './pi-runtime.mjs';
import { sanitizeClaudeEnv } from './claude-runtime.mjs';
import { createClaudeUsageRecorder } from './claude-usage.mjs';
import { sanitizeCodexEnv, sanitizeTraexEnv } from './codex-runtime.mjs';
import { sanitizeRuntimeEnv } from './runtime/child-env.mjs';
import { qoderCliBin, qoderConfigDirEnv, qoderDefaultConfigDir, qoderDefaultCli, qoderLaunchEnv, qoderResultError, qoderToken, qoderTokenEnvVars } from './qoder-runtime.mjs';
import { AGENT_TERMINATED } from './agy-runtime.mjs';
import { PI_MCP_EXTENSION, PI_SHELL_MAX_S, piCommand, piShellTimeoutEnv, piToolArgs } from './pi-runtime.mjs';
import { claudeIsolationSettings, codexConfigFile, codexIsolationArgs, piIsolationArgs, prepareAgyGeminiDir, traexConfigFile } from './ov-isolation.mjs';
import { safeError } from './logger.mjs';
import { isEventStreamLossText } from './notices.mjs';
import { RUNTIME_CATALOG, RUNTIME_IDS, classifyModelError } from './runtime-catalog.mjs';
import { turnFailure } from './runtime-input.mjs';
import { traexModelProvider } from './traex-models.mjs';
import { TASK_INPUT_EVENTS, taskInputHookCommand } from './task-input-hook.mjs';

// The hooks that bring new task inputs into a running Claude Code or Codex
// worker (task-input-hook.mjs), in the format both CLIs share.
function taskInputHooks() {
  const command = taskInputHookCommand();
  return Object.fromEntries(TASK_INPUT_EVENTS.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]]));
}

// The same hooks as Codex -c overrides, for this run only. Codex runs a hook
// that is not in its persisted trust store only with --dangerously-bypass-hook-trust.
function codexTaskInputHookArgs() {
  const command = taskInputHookCommand();
  return ['--dangerously-bypass-hook-trust',
    ...TASK_INPUT_EVENTS.flatMap((event) => ['-c', `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command)}}]}]`])];
}

// One worker turn is one run of the router's own CLI in its non-interactive
// mode, resuming the task's session. Nothing runs between turns, so an idle
// task holds no process; the worker reaches the Core through the router's MCP
// adapter with an authority limited to its task tools (ActionService.workerTools).

export const WORKER_RUNTIMES = Object.freeze(RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].capabilities.worker));
const MAX_OUTPUT_BYTES = 20_000_000;
const TRANSIENT = /\b(429|5\d\d)\b|rate.?limit|overloaded|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|timed? ?out|temporarily/i;
// What Claude Code, Codex and agy say when the session a turn resumes is gone
// (`claude --resume`, `codex exec resume`, `agy --conversation`): the task
// starts a new session from its record instead of failing.
const SESSION_LOST = /No conversation found with session ID|Invalid session identifier|找不到源会话 transcript|transcript.*(?:不存在|not found)|no rollout found for thread id|conversation "[^"]*" not found|session "[^"]*" does not exist/i;

function tail(text, chars = 1_500) {
  const value = String(text ?? '').trim();
  return value.length > chars ? value.slice(-chars) : value;
}

// A failed turn the scheduler should retry on the same runtime. A turn whose
// events were lost ran with unknown effects, and so did one whose error is the
// stream gap: a retry could repeat side effects DSH already performed. That is
// final even when the same turn also lost its process or its session.
function isTransient(error, failure, connectionLost, stopped, eventsLost = false) {
  if (eventsLost || isEventStreamLossText(error)) return false;
  return Boolean(!stopped && error && (connectionLost || TRANSIENT.test(error) || classifyModelError(failure).retryable));
}

// The MCP server a CLI worker turn reaches the Core through, private to the turn.
function writeMcpConfig(scratch, config, authority) {
  const file = path.join(scratch, 'mcp-config.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { personal_agent: agentToolServer(config, authority) } }), { mode: 0o600 });
  return file;
}

// Read a CLI's JSON-lines stdout as it arrives.
function jsonLines(stream, onLine) {
  let buffer = '';
  let bytes = 0;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_OUTPUT_BYTES) return;
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith('{')) continue;
      try { onLine(JSON.parse(line)); } catch { /* not ours */ }
    }
  });
}

// A task that follows another starts from a copy of that task's session (and
// so its provider prefix cache) unless the session is this large or gone: Pi
// copies the file, Claude Code/Codex/TraeX fork a session or thread they keep.
// Codex keys its prompt cache by thread, so a fork there starts uncached; agy
// cannot fork and starts from the brief.
export const FORK_MAX_BYTES = 4 * 1024 * 1024;

// A Pi worker session's file in its task's session directory, if it is there.
function piSessionFile(config, taskId, sessionId) {
  let names;
  try { names = fs.readdirSync(path.join(config.dataDir, 'workers', taskId)); } catch { return null; }
  const name = names.find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
  return name ? path.join(config.dataDir, 'workers', taskId, name) : null;
}

// A CLI that indexes sessions as projects/<its directory, encoded>/<id>.jsonl.
function projectSessionFile(root, sessionId) {
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Codex keeps a thread as sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl
// in its home; TraeX the same way, under its home's cli/.
export function codexSessionFile(env, threadId) {
  return rolloutFile(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'sessions'), threadId);
}

function traexSessionFile(env, threadId) {
  return rolloutFile(path.join(env.TRAE_HOME || path.join(env.HOME || os.homedir(), '.trae'), 'cli', 'sessions'), threadId);
}

function rolloutFile(root, threadId) {
  const suffix = `-${threadId}.jsonl`;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (depth === 0 && entry.isFile() && entry.name.endsWith(suffix)) return file;
      if (depth > 0 && entry.isDirectory()) {
        const found = walk(file, depth - 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(root, 3);
}

// agy keeps a transcript in its own home, linked by a worker's config home;
// a worker that created one before ~/.gemini/antigravity-cli existed keeps it
// under the task's isolated home.
function agySessionFile(config, env, taskId, conversationId) {
  const roots = [path.join(env.HOME || os.homedir(), '.gemini', 'antigravity-cli')];
  if (config?.dataDir && taskId) roots.push(path.join(config.dataDir, 'workers', taskId, 'gemini', 'antigravity-cli'));
  for (const root of roots) {
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = path.join(root, 'brain', conversationId, '.system_generated', 'logs', name);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// agy cuts off a rule's ending past 24 KB, and preferences in Chinese can take
// the worker policy past that: it goes in parts, split between its sections.
const AGY_RULE_BYTES = 20_000;
function agyRuleParts(policy) {
  const parts = [];
  for (const section of policy.split(/\n(?=## )/)) {
    if (parts.length && Buffer.byteLength(`${parts.at(-1)}\n${section}`) <= AGY_RULE_BYTES) parts[parts.length - 1] += `\n${section}`;
    else parts.push(section);
  }
  return parts;
}

// Where a runtime keeps one of a task's sessions, if it is still there.
export function sessionFile(config, env, runtime, taskId, sessionId) {
  const home = (key, fallback, ...rest) => path.join(env[key] || path.join(env.HOME || os.homedir(), fallback), ...rest);
  switch (runtime) {
    case 'dsh': return null; // SDK persistence is not a Pi JSONL file.
    case 'claude': return projectSessionFile(home('CLAUDE_CONFIG_DIR', '.claude', 'projects'), sessionId);
    case 'codex': return codexSessionFile(env, sessionId);
    case 'traex': return traexSessionFile(env, sessionId);
    case 'qoder': {
      const qoderHome = config.qoderConfigDir || env[qoderConfigDirEnv(config)] || qoderDefaultConfigDir(config, env);
      return projectSessionFile(path.join(qoderHome, 'projects'), sessionId);
    }
    case 'agy': return agySessionFile(config, env, taskId, sessionId);
    default: return piSessionFile(config, taskId, sessionId);
  }
}

// The session file of the task a new one follows, when it can be forked.
export function forkableSession(config, fork, env = process.env) {
  if (!fork?.taskId || !fork.sessionId) return null;
  const file = sessionFile(config, env, fork.runtime, fork.taskId, fork.sessionId);
  if (!file) return null;
  try { return fs.statSync(file).size <= FORK_MAX_BYTES ? file : null; } catch { return null; }
}

// One CLI turn's result, accumulated from its events.
function cliReader(read, extra = {}) {
  const state = { text: '', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, error: null, ...extra };
  return { state, line: event => read(state, event) };
}

function addUsage(state, input = 0, cached = 0, output = 0) {
  state.usage.inputTokens += Number(input ?? 0);
  state.usage.cachedInputTokens += Number(cached ?? 0);
  state.usage.outputTokens += Number(output ?? 0);
}

function readCodexEvent(state, event, runtime = 'codex') {
  if (event.type === 'thread.started' && event.thread_id) state.nativeSession = String(event.thread_id);
  if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) state.text = String(event.item.text).trim();
  if (event.type === 'turn.completed' && event.usage) {
    addUsage(state, event.usage.input_tokens, event.usage.cached_input_tokens, event.usage.output_tokens);
  }
  if (event.type === 'turn.failed' || event.type === 'error') {
    state.error = String(event.error?.message ?? event.message ?? `${runtime} turn failed`);
  }
}

function readPiEvent(state, event) {
  const message = event.type === 'message_end' ? event.message : null;
  if (message?.role !== 'assistant') return;
  const text = (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('').trim();
  if (text) state.text = text;
  // Pi retries a failed model call itself (auto_retry_start), so an error is
  // the turn's only if no assistant message got past it. JSON print mode also
  // exits zero on aborted or truncated responses; neither is a recovery.
  state.error = ['error', 'aborted', 'length'].includes(message.stopReason)
    ? String(message.errorMessage || `pi turn ${message.stopReason}`) : null;
  addUsage(state, message.usage?.input, message.usage?.cacheRead, message.usage?.output);
}

function readAgyEvent(state, event) {
  if (event.event === 'init' && event.conversation_id) state.nativeSession = String(event.conversation_id);
  const result = event.event === 'result' ? event.result : null;
  if (!result) return;
  state.text = String(result.response ?? '').trim();
  state.error = result.status === 'SUCCESS' ? null : String(result.error || result.finished_reason || 'agy turn failed');
  // A failed agent loop may end with only this line (agy-runtime.mjs).
  if (!state.error && state.text.endsWith(AGENT_TERMINATED)) state.error = 'agy agent execution terminated due to error';
  addUsage(state, result.usage?.input_tokens, result.usage?.cache_read_tokens, result.usage?.output_tokens);
}

// A turn of Codex or TraeX: `exec --json`, then `exec resume <thread>`; the
// first turn of a task that follows one on the same runtime forks its thread.
// New task inputs reach the run through -c hook overrides (task-input-hook.mjs).
function appServerExec({ runtime, bin, configFile, sanitizeEnv, shellTimeoutS = 0, modelProvider = null }) {
  return {
    async command({ config, task, prompt, authority, model, effort, policy, fork }) {
      const forked = !task.native_session && fork?.runtime === runtime && forkableSession(config, fork) ? fork.sessionId : null;
      const tools = agentToolServer(config, authority);
      const provider = await modelProvider?.(config, model);
      const args = [
        'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-C', task.workdir,
        ...(shellTimeoutS ? ['--shell-tool-timeout', `${shellTimeoutS}s`] : []),
        ...codexTaskInputHookArgs(),
        '-c', `developer_instructions=${JSON.stringify(policy)}`,
        // The owner's own plugins and connectors load as in the terminal; offers
        // to install more need a person.
        '-c', 'features.tool_suggest=false',
        ...codexIsolationArgs(configFile(process.env)),
        '-c', `mcp_servers.personal_agent.command=${JSON.stringify(tools.command)}`,
        '-c', `mcp_servers.personal_agent.args=${JSON.stringify(tools.args)}`,
        '-c', 'mcp_servers.personal_agent.startup_timeout_sec=10',
        '-c', `mcp_servers.personal_agent.tool_timeout_sec=${Math.ceil(toolCallTimeoutMs(config.sendTimeoutMs) / 1_000)}`,
        ...(model ? ['-m', model] : []),
        ...(provider ? ['-c', `model_provider=${JSON.stringify(provider)}`] : []),
        ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
        // The thread id is the CLI's own; the first turn reports it.
        ...(task.native_session ? ['resume', task.native_session] : forked ? ['fork', forked] : []),
        prompt,
      ];
      return { command: config[bin], args, env: sanitizeEnv(process.env, config.profile, agentToolEnv(config, authority), config) };
    },
    reader: () => cliReader((state, event) => readCodexEvent(state, event, runtime), { nativeSession: null }),
  };
}

// Each runtime: how to build one turn's command, and how to read its result.
const RUNTIMES = {
  // A DSH task runs as a lease on the daemon's shared client (dshPool);
  // one turn never spawns a DSH process of its own.
  dsh: { command: () => { throw new Error('a dsh task requires the daemon DSH client'); } },
  pi: {
    async command({ config, task, prompt, authority, model, effort, policyFile, fork }) {
      const env = sanitizePiEnv(process.env, config.profile, agentToolEnv(config, authority), config);
      env.PERSONAL_AGENT_MCP_CONFIG = JSON.stringify({
        ...agentToolServer(config, authority),
        timeout: Math.ceil(toolCallTimeoutMs(config.sendTimeoutMs) / 1_000),
      });
      // New task inputs reach the running worker (pi-mcp-extension.mjs).
      env.PERSONAL_AGENT_TASK_INPUTS = '1';
      // A command that never ends must not hold the task (pi-runtime.mjs);
      // a worker is not capped like its router.
      Object.assign(env, piShellTimeoutEnv());
      const isolation = await piIsolationArgs(env, task.workdir);
      const args = [
        '--mode', 'json', '-p',
        '--append-system-prompt', policyFile,
        ...(effort ? ['--thinking', effort] : []),
        // The first turn of a task that follows a Pi task continues a copy of
        // that task's session under this task's own id.
        ...(fork?.runtime === 'pi' && !task.native_session && forkableSession(config, fork) ? ['--fork', forkableSession(config, fork)] : []),
        '--session-id', task.session_id,
        '--session-dir', path.join(config.dataDir, 'workers', task.id),
        '--approve',
        ...isolation,
        '--extension', PI_MCP_EXTENSION,
        ...piToolArgs(),
        ...(model ? ['--model', model] : []),
        prompt,
      ];
      return { ...piCommand(config.piBin, args), env };
    },
    reader: () => cliReader(readPiEvent),
  },
  codex: appServerExec({ runtime: 'codex', bin: 'codexBin', configFile: codexConfigFile, sanitizeEnv: sanitizeCodexEnv }),
  // TraeX's exec is Codex's: the same flags, events, hooks and thread files,
  // its own binary, config and home. Unlike Codex it waits for a command to
  // end, so one that never ends would hold the task: each is stopped after the
  // longest a Pi worker's may run (its policy says so). Its model goes with
  // the provider that serves it (traex-models.mjs).
  traex: appServerExec({ runtime: 'traex', bin: 'traexBin', configFile: traexConfigFile, sanitizeEnv: sanitizeTraexEnv, shellTimeoutS: PI_SHELL_MAX_S, modelProvider: traexModelProvider }),
  claude: {
    async command({ config, task, prompt, authority, model, effort, policyFile, scratch, fork }) {
      // The first turn of a task that follows a Claude Code task forks that
      // task's session under this task's own id.
      const forked = !task.native_session && fork?.runtime === 'claude' && forkableSession(config, fork) ? fork.sessionId : null;
      const mcpConfig = writeMcpConfig(scratch, config, authority);
      const args = [
        '--print', '--dangerously-skip-permissions', '--permission-prompts', 'none', '--verbose', '--output-format', 'stream-json',
        '--mcp-config', mcpConfig,
        '--settings', JSON.stringify({ ...claudeIsolationSettings({ env: process.env, workspace: task.workdir }), hooks: taskInputHooks() }),
        '--disallowed-tools', 'EnterPlanMode,ExitPlanMode',
        '--append-system-prompt-file', policyFile,
        '--no-chrome',
        ...(effort ? ['--effort', effort] : []),
        ...(model ? ['--model', model] : []),
        ...(task.native_session ? ['--resume', task.native_session]
          : forked ? ['--resume', forked, '--fork-session', '--session-id', task.session_id] : ['--session-id', task.session_id]),
        prompt,
      ];
      return { command: config.claudeBin, args, env: sanitizeClaudeEnv(process.env, config.profile, agentToolEnv(config, authority), config) };
    },
    reader(onUsage) {
      const usage = onUsage ? createClaudeUsageRecorder(onUsage) : null;
      const state = { text: '', usage: { outputTokens: 0 }, error: null };
      return {
        state,
        close: usage?.close,
        line(event) {
          usage?.line(event);
          if (event.type !== 'result') return;
          if (typeof event.result === 'string') state.text = event.result.trim();
          if (event.is_error) state.error = String(event.result || event.subtype || 'claude turn failed');
          addInputUsage(state.usage, event.usage?.input_tokens, event.usage?.cache_read_input_tokens, event.usage?.cache_creation_input_tokens);
          state.usage.outputTokens += Number(event.usage?.output_tokens ?? 0);
        },
      };
    },
  },
  // A Qoder worker is one `qoderclicn --print` turn of the CLI's own session.
  // Session lookup is per working directory, so a following task starts from
  // the brief; the launch isolation is the router's, with only this turn's
  // Core tools as an MCP server.
  qoder: {
    async command({ config, task, prompt, authority, model, policyFile, scratch }) {
      const mcpConfig = writeMcpConfig(scratch, config, authority);
      const args = [
        '--print', '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--disallowed-tools', 'AskUserQuestion',
        '--setting-sources', '',
        '--disable-builtin-skills',
        '--tools', 'default',
        '--strict-mcp-config',
        '--mcp-config', mcpConfig,
        '--append-system-prompt-file', policyFile,
        ...(model ? ['--model', model] : []),
        ...(task.native_session ? ['--resume', task.native_session] : ['--session-id', task.session_id]),
        prompt,
      ];
      const env = {
        ...sanitizeRuntimeEnv(process.env, config.profile, agentToolEnv(config, authority), config),
        ...qoderLaunchEnv(config, process.env),
      };
      const token = qoderToken(config, process.env);
      if (token) env[qoderTokenEnvVars(config)[0]] = token;
      delete env.NODE_OPTIONS;
      return { command: qoderCliBin(config, process.env) || config.qoderBin || process.env.QODERCLI_PATH || qoderDefaultCli(config), args, env };
    },
    reader() {
      const state = { text: '', usage: { outputTokens: 0 }, error: null, nativeSession: null };
      let failure = null;
      let completed = false;
      return {
        state,
        get failure() { return failure; },
        get incompleteError() { return completed ? null : 'qoder exited without a result'; },
        line(event) {
          if (event.type === 'system' && event.subtype === 'init' && event.session_id) state.nativeSession = String(event.session_id);
          // A later notice without a status or code must not erase what an
          // earlier one named: the classification is decided at the result.
          if (event.type === 'error_notification') failure = turnFailure({
            status: event.status_code ?? event.error_details?.status_code,
            code: event.error_code ?? event.error_details?.code,
          }) ?? failure;
          if (event.type !== 'result') return;
          completed = true;
          if (typeof event.result === 'string') state.text = event.result.trim();
          const error = qoderResultError(event);
          state.error = error?.message ?? null;
          failure = error ? { ...failure, ...error.failure } : null;
          addInputUsage(state.usage, event.usage?.input_tokens, event.usage?.cache_read_input_tokens, event.usage?.cache_creation_input_tokens);
          state.usage.outputTokens += Number(event.usage?.output_tokens ?? 0);
        },
      };
    },
  },
  // agy takes MCP servers and rules only from its config home, so each turn
  // builds one with this turn's tools and the worker policy. The conversation
  // id is the CLI's own; no task-input hook is attached.
  agy: {
    async command({ config, task, prompt, authority, model, policy, scratch }) {
      const home = prepareAgyGeminiDir(path.join(scratch, 'gemini'), process.env);
      const mcpConfig = path.join(home, 'config', 'mcp_config.json');
      const mcp = JSON.parse(fs.readFileSync(mcpConfig, 'utf8'));
      // agy caches a server's tool schemas by its name in the linked
      // antigravity-cli, so the worker's name is not the router's.
      fs.writeFileSync(mcpConfig, JSON.stringify({ ...mcp, mcpServers: { ...mcp.mcpServers, superagent_worker: agentToolServer(config, authority) } }), { mode: 0o600 });
      // The owner's rules are links here: one by these names goes, never written through.
      agyRuleParts(policy).forEach((part, index) => {
        const rule = path.join(home, 'config', 'rules', `superagent-worker-${index + 1}.md`);
        fs.rmSync(rule, { recursive: true, force: true });
        fs.writeFileSync(rule, `---\ntrigger: always_on\n---\n\n${part}\n`, { mode: 0o600 });
      });
      const args = [
        `--gemini_dir=${home}`, '--output-format', 'stream-json', '--dangerously-skip-permissions',
        ...(model ? ['--model', model] : []),
        ...(task.native_session ? ['--conversation', task.native_session] : []),
        '-p', prompt,
      ];
      return { command: config.agyBin, args, env: sanitizeRuntimeEnv(process.env, config.profile, agentToolEnv(config, authority), config) };
    },
    reader: () => cliReader(readAgyEvent, { nativeSession: null }),
  },
};

export class WorkerExecutor {
  // settings(): the router's { runtime, model, effort }, followed by a task
  // without a model of its own; preferences(task): the turn's policy context;
  // skills: agents[].ovSkillRecall lookups pushed with a turn's brief;
  // onAgentSession/onAgentUsage: instance usage reporting for a CLI worker;
  // dshClient: the shared DSH client a DSH turn leases (SPEC §5.3);
  // ensureClient: starts that shared client before a worker turn when the
  // instance did not boot on DSH.
  constructor({
    config, logger = null, settings = () => ({}), spawn = nodeSpawn, preferences = null,
    skills = null, onAgentSession = null, onAgentUsage = null, dshClient = null, sessionBook = null,
    ensureClient = null,
  }) {
    Object.assign(this, { config, logger, settings, spawn, preferences, skills, onAgentSession, onAgentUsage, sessionBook });
    this.dshWorkerLimit = dshWorkerConcurrency(config);
    this.dshPool = dshClient
      ? new DshWorkerPool({ client: dshClient, config, limit: this.dshWorkerLimit, logger, book: sessionBook, ensureClient })
      : null;
  }

  // Stop the shared-client sessions a worker kept: the leases are sealed, so
  // later turns of those tasks restore their sessions on a fresh client.
  async close() {
    await this.dshPool?.close();
  }

  // Read for every turn, so a preference changed while the task works counts
  // from its next turn. A turn goes on without them when OpenViking is slow or
  // down: the recall bounds the read and never rejects.
  async preferencesFor(task) {
    try {
      return this.preferences ? await this.preferences(task) : null;
    } catch (error) {
      this.logger?.warn?.('worker_preferences_failed', { task: task.id, error: safeError(error) });
      return null;
    }
  }

  supports(runtime) {
    return WORKER_RUNTIMES.includes(runtime);
  }

  // The file a runtime keeps one of a task's sessions in, if it is still
  // there: what a worker that takes the task over on another runtime reads.
  transcriptFile(runtime, taskId, sessionId) {
    if (!sessionId || !WORKER_RUNTIMES.includes(runtime)) return null;
    const file = sessionFile(this.config, process.env, runtime, taskId, sessionId);
    // The file itself, not a link to it: the path is handed to another worker.
    try { return file ? fs.realpathSync(file) : null; } catch { return null; }
  }

  // Whether a task's last session can go on into a new round: 'kept',
  // 'deleted' or 'large'. Each CLI keeps its own sessions and cleans them up.
  sessionState(task, { maxBytes = FORK_MAX_BYTES } = {}) {
    if (!task.native_session || !WORKER_RUNTIMES.includes(task.runtime)) return 'kept';
    // DSH owns its persistence layout; session/resume is the existence check.
    if (task.runtime === 'dsh') return 'kept';
    const file = sessionFile(this.config, process.env, task.runtime, task.id, task.native_session);
    if (!file) return 'deleted';
    try { return fs.statSync(file).size > maxBytes ? 'large' : 'kept'; } catch { return 'deleted'; }
  }

  // The model and effort a task took when it started ('' is the CLI default);
  // a task from before that follows the router's on the router's runtime.
  modelFor(task) {
    if (task.model != null || task.effort != null) return { model: task.model || null, effort: task.effort || null };
    const { runtime, model, effort } = this.settings();
    if (runtime !== task.runtime) return { model: null, effort: null };
    return { model: model && model !== runtime ? model : null, effort: effort || null };
  }

  start({ task, prompt, skillQuery = '', authority, fork = null, onSession = null }) {
    const definition = RUNTIMES[task.runtime];
    if (!definition) throw new Error(`workers do not run on ${task.runtime}; they need ${WORKER_RUNTIMES.join(', ')}`);
    let child = null;
    let stopped = false;
    let stopTurn = null;
    const done = (async () => {
      const scratch = path.join(this.config.dataDir, 'workers', task.id);
      fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
      fs.mkdirSync(task.workdir, { recursive: true });
      const profile = task.worker_profile && this.config.workerProfiles?.find((p) => p.id === task.worker_profile);
      if (task.worker_profile && !profile) {
        // Still configured, but left out at startup for a file it cannot read
        // (config.mjs), or gone from the configuration.
        const unread = this.config.unavailableWorkerProfiles?.find((p) => p.id === task.worker_profile);
        const error = unread
          ? `Worker profile ${task.worker_profile} cannot be used here: ${unread.reason}. Restore the file and restart, or start a new task.`
          : `Worker profile ${task.worker_profile} is no longer configured. Restore it or start a new task.`;
        return { text: '', error, transient: false };
      }
      const policy = assembleWorkerPolicy(this.config, { runtime: task.runtime, profile });
      const policyFile = path.join(scratch, 'worker-policy.md');
      const cachedPolicy = (taskId) => {
        try { return fs.readFileSync(path.join(this.config.dataDir, 'workers', taskId, 'worker-policy.md'), 'utf8'); }
        catch { return null; }
      };
      // Native resume keeps the original developer/system prompt. Rebuild from
      // the task ledger rather than silently resume a different or legacy policy.
      // The ledger is authoritative for a dsh task: after the crash window
      // between its publish and settleInputs the projection is still empty.
      const ledgerRecord = task.runtime === 'dsh' ? this.sessionBook?.taskSession?.(task.id) ?? null : null;
      const resumeSession = ledgerRecord ? ledgerRecord.sessionId ?? null : task.native_session ?? null;
      if (resumeSession && cachedPolicy(task.id) !== policy) {
        // The ledger, not the task projection, is authoritative for a DSH
        // task: clear it under a fresh owner claim too, or every retry keeps
        // resuming the session the changed policy refuses and never opens one.
        if (task.runtime === 'dsh') this.sessionBook?.resetTask?.(task.id);
        return { text: '', error: 'The fixed Worker policy changed; rebuild this session from the task record.', sessionLost: true, policyChanged: true };
      }
      // A followed task is still useful through its brief and artifacts when
      // its native session predates this fixed policy; do not fork that policy.
      const compatibleFork = fork?.taskId && cachedPolicy(fork.taskId) === policy ? fork : null;
      const preferences = workerPreferencesContext(await this.preferencesFor(task));
      // Skills that may fit the request, pushed after the brief of a turn
      // that starts the task or a round (TaskManager.skillQuery).
      let skills = '';
      if (this.skills && skillQuery) {
        try {
          skills = await this.skills(task, skillQuery) || '';
        } catch (error) {
          this.logger?.warn?.('worker_skills_failed', { task: task.id, error: safeError(error) });
        }
      }
      const turnPrompt = [prompt, preferences, skills].filter(Boolean).join('\n\n');
      fs.writeFileSync(policyFile, policy, { mode: 0o600 });
      const { model, effort } = this.modelFor(task);
      let reportedSession = task.native_session || null;
      const notifySession = (sessionId) => {
        if (!sessionId || sessionId === reportedSession) return;
        reportedSession = sessionId;
        this.onAgentSession?.(task.runtime, sessionId);
        try { onSession?.(sessionId); } catch { /* best-effort live visibility */ }
      };
      // A DSH turn is a lease on the instance's one process, not a CLI run:
      // the pool keeps each task's session and, when configured, caps how many
      // run at once; the scheduler's slots remain the concurrency gate.
      if (task.runtime === 'dsh' && this.dshPool) {
        const turn = this.dshPool.start({ task, prompt: turnPrompt, authority, policy, model, effort, onSession: notifySession });
        stopTurn = () => turn.stop();
        if (stopped) { turn.stop(); return { text: '', error: 'stopped' }; }
        const result = await turn.done;
        return { ...result, transient: isTransient(result.error, result.failure, result.connectionLost, stopped, result.eventsLost === true) };
      }
      const { command, args, env } = await definition.command({
        config: this.config, task, prompt: turnPrompt, authority, model, effort, policy, policyFile, scratch, fork: compatibleFork,
      });
      if (stopped) return { text: '', error: 'stopped' };
      const reader = definition.reader(this.onAgentUsage && ((usage) => this.onAgentUsage(task.runtime, usage)));
      if (!task.native_session && ['pi', 'claude', 'qoder'].includes(task.runtime) && task.session_id) {
        notifySession(task.session_id);
      }
      let stderr = '';
      return await new Promise((resolve) => {
        child = this.spawn(command, args, {
          cwd: task.workdir, env, shell: false, detached: spawnDetached, stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (task.native_session) this.onAgentSession?.(task.runtime, task.native_session);
        jsonLines(child.stdout, (event) => {
          reader.line(event);
          if (reader.state.nativeSession) notifySession(reader.state.nativeSession);
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr = tail(stderr + chunk, 4_000); });
        child.once('error', (error) => resolve({ ...reader.state, error: safeError(error), transient: false }));
        // exit can precede the last stdout/stderr data. Wait for both pipes
        // to close so the final result or model error is included.
        child.once('close', (code, signal) => {
          reader.close?.();
          const failed = stopped ? 'stopped' : reader.state.error ?? (code === 0 ? reader.incompleteError ?? null : `exit ${code ?? signal}: ${tail(stderr, 600)}`);
          const sessionLost = Boolean(failed && !stopped && task.native_session && SESSION_LOST.test(`${failed}\n${stderr}`));
          resolve({ ...reader.state, error: failed, transient: isTransient(failed, reader.failure, false, stopped), ...(sessionLost ? { sessionLost } : {}) });
        });
      });
    })();
    return {
      done,
      stop: () => {
        stopped = true;
        stopTurn?.();
        if (child && child.exitCode === null) terminateProcessTree(child, 'SIGTERM');
      },
    };
  }
}
