// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { DshWorkerPool, dshWorkerConcurrency, dshWorkerReader } from './dsh-worker.mjs';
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

// One worker turn is one run of the router's own runtime CLI in its
// non-interactive mode, resuming the task's own session: `pi --mode json -p`,
// `codex exec --json [resume]`, `claude --print --resume`,
// `agy -p --output-format stream-json [--conversation]`. Nothing runs
// between turns, so an idle task holds no process, and a crash or restart
// loses at most the turn in flight. The worker reaches the Core through the
// same MCP adapter as the router, with an authority that allows only its task
// tools and reads (ActionService.workerTools).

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

// A task that follows another starts from a copy of that task's own session
// (its whole conversation, and so the provider's prefix cache) unless the
// session is this large or gone; then the brief's summary of it is the start.
// Pi copies the file (--fork), Claude Code forks a session it keeps
// (--resume --fork-session), Codex and TraeX a thread they keep (exec fork).
// Claude Code records the new directory as an update after the copied
// history; for Pi, whose providers may fold that update into the first system
// message, the worker's system prompt names one directory for every task
// (pi-mcp-extension.mjs). TraeX keeps the copy cached. Codex keys its prompt
// cache by thread, so a fork there starts with the copied history uncached;
// resuming a task's own thread (a later turn or round) does not. agy cannot
// fork a conversation: its first turn starts from the brief.
export const FORK_MAX_BYTES = 4 * 1024 * 1024;

// A Pi worker session's file in its task's session directory, if it is there.
function piSessionFile(config, taskId, sessionId) {
  let names;
  try { names = fs.readdirSync(path.join(config.dataDir, 'workers', taskId)); } catch { return null; }
  const name = names.find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
  return name ? path.join(config.dataDir, 'workers', taskId, name) : null;
}

// Claude Code keeps a session as projects/<its directory, encoded>/<id>.jsonl.
function claudeSessionFile(env, sessionId) {
  const root = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Qoder sessions are scoped to the selected site's config home and cwd.
function qoderSessionFile(config, env, sessionId) {
  const home = config.qoderConfigDir || env[qoderConfigDirEnv(config)] || qoderDefaultConfigDir(config, env);
  const root = path.join(home, 'projects');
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

// agy keeps a conversation's transcript in its own home, which a worker's
// config home links (prepareAgyGeminiDir). When a worker created its own
// antigravity-cli directory before ~/.gemini/antigravity-cli existed, check
// the task's isolated config home as well.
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
  if (runtime === 'dsh') return null; // SDK persistence is not a Pi JSONL file.
  if (runtime === 'claude') return claudeSessionFile(env, sessionId);
  if (runtime === 'qoder') return qoderSessionFile(config, env, sessionId);
  if (runtime === 'codex') return codexSessionFile(env, sessionId);
  if (runtime === 'traex') return traexSessionFile(env, sessionId);
  if (runtime === 'agy') return agySessionFile(config, env, taskId, sessionId);
  return piSessionFile(config, taskId, sessionId);
}

// The session file of the task a new one follows, when it can be forked.
export function forkableSession(config, fork, env = process.env) {
  if (!fork?.taskId || !fork.sessionId) return null;
  const file = sessionFile(config, env, fork.runtime, fork.taskId, fork.sessionId);
  if (!file) return null;
  try { return fs.statSync(file).size <= FORK_MAX_BYTES ? file : null; } catch { return null; }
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
    reader() {
      const state = { text: '', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, error: null, nativeSession: null };
      return {
        state,
        line(event) {
          if (event.type === 'thread.started' && event.thread_id) state.nativeSession = String(event.thread_id);
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) state.text = String(event.item.text).trim();
          if (event.type === 'turn.completed' && event.usage) {
            state.usage.inputTokens += Number(event.usage.input_tokens ?? 0);
            state.usage.cachedInputTokens += Number(event.usage.cached_input_tokens ?? 0);
            state.usage.outputTokens += Number(event.usage.output_tokens ?? 0);
          }
          if (event.type === 'turn.failed' || event.type === 'error') state.error = String(event.error?.message ?? event.message ?? `${runtime} turn failed`);
        },
      };
    },
  };
}

// Each runtime: how to build one turn's command, and how to read its result.
const RUNTIMES = {
  // A DSH task runs as a lease on the daemon's shared client (dshPool);
  // there is no per-turn private host any more.
  dsh: { command: () => { throw new Error('a dsh task requires the daemon DSH client'); }, reader: dshWorkerReader },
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
      const command = piCommand(config.piBin, args);
      return { ...command, env };
    },
    reader() {
      const state = { text: '', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, error: null };
      return {
        state,
        line(event) {
          const message = event.type === 'message_end' ? event.message : null;
          if (message?.role !== 'assistant') return;
          const text = (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('').trim();
          if (text) state.text = text;
          // Pi retries a failed model call itself (auto_retry_start), so an
          // error is the turn's only if no assistant message got past it.
          // JSON print mode also exits zero on aborted or truncated responses;
          // neither is a successful recovery from the earlier model error.
          state.error = ['error', 'aborted', 'length'].includes(message.stopReason)
            ? String(message.errorMessage || `pi turn ${message.stopReason}`) : null;
          state.usage.inputTokens += Number(message.usage?.input ?? 0);
          state.usage.cachedInputTokens += Number(message.usage?.cacheRead ?? 0);
          state.usage.outputTokens += Number(message.usage?.output ?? 0);
        },
      };
    },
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
      const mcpConfig = path.join(scratch, 'mcp-config.json');
      fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { personal_agent: agentToolServer(config, authority) } }), { mode: 0o600 });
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
  // A Qoder worker is one `qoderclicn --print` turn of the CLI's own session,
  // resumed with --resume after the first. Session lookup is per working
  // directory (the CLI searches only the current project), so it cannot resume
  // a session another task's directory started: a task that follows one starts
  // from the brief, as an Antigravity one does. The launch isolation is the
  // router's: no settings sources, so neither the owner's
  // OpenViking plugin nor an MCP server of theirs joins the turn, and the only
  // server is this turn's Core tools.
  qoder: {
    async command({ config, task, prompt, authority, model, policyFile, scratch }) {
      const mcpConfig = path.join(scratch, 'mcp-config.json');
      fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { personal_agent: agentToolServer(config, authority) } }), { mode: 0o600 });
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
  // agy takes its MCP servers and rules only from its config home, so each
  // turn builds its own, as the router's is built, and adds this turn's tools
  // and the worker policy (always-on rules). Print mode spells the flag
  // --gemini_dir. The conversation id is the CLI's own; the first turn reports
  // it. No task-input hook is attached: new task inputs reach the worker when
  // it calls task_check, or on its next turn.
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
    reader() {
      const state = { text: '', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, error: null, nativeSession: null };
      return {
        state,
        line(event) {
          if (event.event === 'init' && event.conversation_id) state.nativeSession = String(event.conversation_id);
          const result = event.event === 'result' ? event.result : null;
          if (!result) return;
          state.text = String(result.response ?? '').trim();
          state.error = result.status === 'SUCCESS' ? null : String(result.error || result.finished_reason || 'agy turn failed');
          // A failed agent loop may end with only this line (agy-runtime.mjs).
          if (!state.error && state.text.endsWith(AGENT_TERMINATED)) state.error = 'agy agent execution terminated due to error';
          state.usage.inputTokens += Number(result.usage?.input_tokens ?? 0);
          state.usage.cachedInputTokens += Number(result.usage?.cache_read_tokens ?? 0);
          state.usage.outputTokens += Number(result.usage?.output_tokens ?? 0);
        },
      };
    },
  },
};

export class WorkerExecutor {
  // settings(): the router's { runtime, model, effort }, which a task without
  // a model of its own follows on the router's runtime (tasks from before
  // workers had settings of their own). preferences(task): the owner's and
  // the requester's preferences for the turn's policy (daemon.mjs), or null.
  // dshClient: the instance's shared DSH session client (SPEC §5.3); a DSH
  // worker turn is a lease on it, and without it the old per-turn host stands
  // in until the composition root is switched over.
  constructor({ config, logger = null, settings = () => ({}), spawn = nodeSpawn, preferences = null, skills = null, onAgentSession = null, onAgentUsage = null, dshClient = null }) {
    Object.assign(this, { config, logger, settings, spawn, preferences, skills, onAgentSession, onAgentUsage });
    this.dshWorkerLimit = dshWorkerConcurrency(config);
    this.dshPool = dshClient
      ? new DshWorkerPool({ client: dshClient, config, limit: this.dshWorkerLimit, logger })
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
  // 'deleted' (no longer on disk) or 'large'. Pi's sessions are files the
  // daemon keeps (and the sweep deletes); Claude Code and Codex keep their own,
  // and clean them up themselves (Claude Code after 30 days by default).
  sessionState(task, { maxBytes = FORK_MAX_BYTES } = {}) {
    if (!task.native_session || !WORKER_RUNTIMES.includes(task.runtime)) return 'kept';
    // DSH owns its persistence layout; session/resume is the existence check.
    if (task.runtime === 'dsh') return 'kept';
    const file = sessionFile(this.config, process.env, task.runtime, task.id, task.native_session);
    if (!file) return 'deleted';
    try { return fs.statSync(file).size > maxBytes ? 'large' : 'kept'; } catch { return 'deleted'; }
  }

  // The model and effort a task took when it started, reopened or moved to
  // another runtime (worker-settings.mjs; '' is the CLI's own default). A
  // task from before that follows the router's, when it runs on the router's
  // runtime.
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
      if (task.native_session && cachedPolicy(task.id) !== policy) {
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
      // the pool caps how many run at once (D5) and keeps each task's session.
      if (task.runtime === 'dsh' && this.dshPool) {
        const turn = this.dshPool.start({ task, prompt: turnPrompt, authority, policy, model, effort, onSession: notifySession });
        stopTurn = () => turn.stop();
        if (stopped) { turn.stop(); return { text: '', error: 'stopped' }; }
        const result = await turn.done;
        const failed = Boolean(result.error) && !stopped;
        return { ...result,
          transient: Boolean(failed && (result.connectionLost || TRANSIENT.test(result.error) || classifyModelError(result.failure).retryable)) };
      }
      const { command, args, env } = await definition.command({
        config: this.config, task, prompt: turnPrompt, authority, model, effort, policy, policyFile, scratch, fork: compatibleFork,
      });
      if (stopped) return { text: '', error: 'stopped' };
      const reader = definition.reader();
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
          resolve({ ...reader.state, error: failed, transient: Boolean(failed && !stopped && (TRANSIENT.test(failed) || classifyModelError(reader.failure).retryable)), ...(sessionLost ? { sessionLost } : {}) });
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
