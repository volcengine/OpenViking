// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn, spawnDetached } from './platform/index.mjs';
import { terminateProcessTree } from './process-utils.mjs';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import { assembleWorkerPolicy } from './conversation-policy.mjs';
import { sanitizePiEnv } from './pi.mjs';
import { sanitizeClaudeEnv } from './claude.mjs';
import { sanitizeCodexEnv } from './codex.mjs';
import { sanitizeTraexEnv } from './traex.mjs';
import { sanitizeOpencodeEnv } from './opencode.mjs';
import { AGENT_TERMINATED } from './agy.mjs';
import { PI_MCP_EXTENSION, PI_SHELL_MAX_S, piCommand, piShellTimeoutEnv, piToolArgs } from './pi-runtime.mjs';
import { OMP_LAUNCHER } from './omp.mjs';
import { claudeIsolationSettings, codexConfigFile, codexIsolationArgs, ompIsolationArgs, piIsolationArgs, prepareAgyGeminiDir, traexConfigFile } from './ov-isolation.mjs';
import { safeError } from './logger.mjs';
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

export const WORKER_RUNTIMES = Object.freeze(['pi', 'omp', 'codex', 'traex', 'claude', 'agy']);
const MAX_OUTPUT_BYTES = 20_000_000;
const TRANSIENT = /\b(429|5\d\d)\b|rate.?limit|overloaded|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|timed? ?out|temporarily/i;
// What Claude Code, Codex and agy say when the session a turn resumes is gone
// (`claude --resume`, `codex exec resume`, `agy --conversation`): the task
// starts a new session from its record instead of failing.
const SESSION_LOST = /No conversation found with session ID|no rollout found for thread id|Session "[^"]*" not found|conversation "[^"]*" not found/i;

function tail(text, chars = 1_500) {
  const value = String(text ?? '').trim();
  return value.length > chars ? value.slice(-chars) : value;
}

// Read a CLI's JSON-lines stdout as it arrives. The cumulative limit bounds
// retained data; once exceeded, drain the pipe and fail the turn on close rather
// than silently dropping a later final answer or error frame.
function jsonLines(stream, onLine) {
  let buffer = '';
  let bytes = 0;
  let overflow = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (overflow) return;
    if (bytes > MAX_OUTPUT_BYTES) {
      overflow = true;
      buffer = '';
      return;
    }
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith('{')) continue;
      try { onLine(JSON.parse(line)); } catch { /* not ours */ }
    }
  });
  return () => overflow;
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

// A Pi or OMP worker session's file in its task's session directory, if it is there.
function piSessionFile(config, taskId, sessionId) {
  let names;
  try { names = fs.readdirSync(path.join(config.dataDir, 'workers', taskId)); } catch { return null; }
  const name = names.find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
  return name ? path.join(config.dataDir, 'workers', taskId, name) : null;
}

// An OMP JSONL checkpoint must be complete and parseable before native resume
// or a fork copy. Size alone accepts a truncated final write as resumable.
function validNativeCheckpoint(file, maxBytes = FORK_MAX_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return false;
    const text = fs.readFileSync(file, 'utf8');
    const entries = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    if (entries.length === 0 || entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) return false;
    // OMP's fixed-width title slot is optional; the next entry owns the
    // session identity. A complete header-only session can be materialized.
    const header = entries[0].type === 'title' ? entries[1] : entries[0];
    return Boolean(header?.type === 'session' && typeof header.id === 'string' && header.id);
  } catch {
    return false;
  }
}

function resumableSessionFile(file) {
  return file && validNativeCheckpoint(file) ? file : null;
}

// OMP has no --fork: -r appends to the file it opens. Copy the parent into
// this task's directory first, so following a task never mutates its session.
function ompForkFile(config, task, fork) {
  const parent = fork?.runtime === 'omp' && !task.native_session ? forkableSession(config, fork) : null;
  if (!parent) return null;
  const directory = path.join(config.dataDir, 'workers', task.id);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, path.basename(parent));
  try { fs.copyFileSync(parent, target, fs.constants.COPYFILE_EXCL); } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // A previous interrupted attempt may have left this path behind. Reuse it
    // only when it is the complete parent checkpoint, never another session.
    if (!validNativeCheckpoint(target) || !fs.readFileSync(target).equals(fs.readFileSync(parent))) {
      return null;
    }
  }
  return resumableSessionFile(target);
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

// Codex keeps a thread as sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl
// in its home; TraeX the same way, under its home's cli/.
function codexSessionFile(env, threadId) {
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
// config home links (prepareAgyGeminiDir).
function agySessionFile(env, conversationId) {
  const file = path.join(env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'brain', conversationId,
    '.system_generated', 'logs', 'transcript_full.jsonl');
  return fs.existsSync(file) ? file : null;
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
function sessionFile(config, env, runtime, taskId, sessionId) {
  if (runtime === 'claude') return claudeSessionFile(env, sessionId);
  if (runtime === 'codex') return codexSessionFile(env, sessionId);
  if (runtime === 'traex') return traexSessionFile(env, sessionId);
  if (runtime === 'agy') return agySessionFile(env, sessionId);
  return piSessionFile(config, taskId, sessionId);
}

// The session file of the task a new one follows, when it can be forked.
export function forkableSession(config, fork, env = process.env) {
  if (!fork?.taskId || !fork.sessionId) return null;
  const file = sessionFile(config, env, fork.runtime, fork.taskId, fork.sessionId);
  if (!file) return null;
  // Codex and Claude session stores keep their own format. Pi/OMP checkpoints
  // share JSONL, but Pi forks its own files without opening them here.
  if (fork.runtime !== 'omp') {
    try { return fs.statSync(file).size <= FORK_MAX_BYTES ? file : null; } catch { return null; }
  }
  return resumableSessionFile(file);
}

// A turn of Codex or TraeX: `exec --json`, then `exec resume <thread>`; the
// first turn of a task that follows one on the same runtime forks its thread.
// New task inputs reach the run through -c hook overrides (task-input-hook.mjs).
function appServerExec({ runtime, bin, configFile, sanitizeEnv, shellTimeoutS = 0 }) {
  return {
    async command({ config, task, prompt, authority, model, effort, policy, fork }) {
      const forked = !task.native_session && fork?.runtime === runtime && forkableSession(config, fork) ? fork.sessionId : null;
      const tools = agentToolServer(config, authority);
      const args = [
        'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-C', task.workdir,
        ...(shellTimeoutS ? ['--shell-tool-timeout', `${shellTimeoutS}s`] : []),
        ...codexTaskInputHookArgs(),
        '-c', `developer_instructions=${JSON.stringify(policy)}`,
        '-c', 'features.plugins=false', '-c', 'features.tool_suggest=false', '-c', 'features.apps=false',
        ...codexIsolationArgs(configFile(process.env)),
        '-c', `mcp_servers.personal_agent.command=${JSON.stringify(tools.command)}`,
        '-c', `mcp_servers.personal_agent.args=${JSON.stringify(tools.args)}`,
        '-c', 'mcp_servers.personal_agent.startup_timeout_sec=10',
        '-c', `mcp_servers.personal_agent.tool_timeout_sec=${Math.max(10, Math.ceil(config.sendTimeoutMs / 1_000) + 5)}`,
        ...(model ? ['-m', model] : []),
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
  pi: {
    async command({ config, task, prompt, authority, model, effort, policyFile, fork, ompFreshSession = false, isolationArgs = piIsolationArgs }) {
      const env = sanitizePiEnv(process.env, config.profile, agentToolEnv(config, authority), config);
      env.PERSONAL_AGENT_MCP_CONFIG = JSON.stringify({
        ...agentToolServer(config, authority),
        timeout: Math.max(10, Math.ceil(config.sendTimeoutMs / 1_000) + 5),
      });
      // New task inputs reach the running worker (pi-mcp-extension.mjs).
      env.PERSONAL_AGENT_TASK_INPUTS = '1';
      // A command that never ends must not hold the task (pi-runtime.mjs);
      // a worker is not capped like its router.
      Object.assign(env, piShellTimeoutEnv());
      const isolation = await isolationArgs(env, task.workdir);
      const args = [
        '--mode', 'json', '-p',
        '--append-system-prompt', policyFile,
        ...(effort ? ['--thinking', effort] : []),
        // A retried OMP turn without a native checkpoint must not reopen a
        // partial transcript through OMP's directory auto-resume.
        ...(ompFreshSession ? ['--fresh-session'] : []),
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
  // OMP uses Pi's command and reader contracts through the bundled launcher.
  omp: {
    async command(input) {
      const patchedConfig = { ...input.config, piBin: input.config.ompBin || OMP_LAUNCHER };
      // A native checkpoint is resumed by its exact path. A failed or lost
      // session has no eligible file, so do not let the shim infer one from
      // the private worker directory. An explicit fork remains authoritative.
      const ompResume = input.task.native_session
        ? resumableSessionFile(piSessionFile(input.config, input.task.id, input.task.native_session))
        : input.fork?.runtime === 'omp' ? ompForkFile(input.config, input.task, input.fork) : null;
      const ompFreshSession = !ompResume;
      const command = await RUNTIMES.pi.command({ ...input, config: patchedConfig, ompFreshSession, isolationArgs: input.isolationArgs ?? ompIsolationArgs });
      if (ompResume) {
        command.args.splice(command.args.indexOf('--mode'), 0, '-r', ompResume);
      }
      return command;
    },
    reader() {
      const inner = RUNTIMES.pi.reader();
      return {
        state: inner.state,
        line(event) {
          // OMP opens its own session. Keep the id it reports so the next
          // round can find the file OMP wrote, rather than a daemon uuid.
          if (event.type === 'session' && event.id) inner.state.nativeSession = String(event.id);
          inner.line(event);
        },
      };
    },
  },
  codex: appServerExec({ runtime: 'codex', bin: 'codexBin', configFile: codexConfigFile, sanitizeEnv: sanitizeCodexEnv }),
  // TraeX's exec is Codex's: the same flags, events, hooks and thread files,
  // its own binary, config and home. Unlike Codex it waits for a command to
  // end, so one that never ends would hold the task: each is stopped after the
  // longest a Pi worker's may run (its policy says so).
  traex: appServerExec({ runtime: 'traex', bin: 'traexBin', configFile: traexConfigFile, sanitizeEnv: sanitizeTraexEnv, shellTimeoutS: PI_SHELL_MAX_S }),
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
    reader() {
      const state = { text: '', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, error: null };
      return {
        state,
        line(event) {
          if (event.type !== 'result') return;
          if (typeof event.result === 'string') state.text = event.result.trim();
          if (event.is_error) state.error = String(event.result || event.subtype || 'claude turn failed');
          state.usage.inputTokens += Number(event.usage?.input_tokens ?? 0);
          state.usage.cachedInputTokens += Number(event.usage?.cache_read_input_tokens ?? 0);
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
      return { command: config.agyBin, args, env: sanitizeOpencodeEnv(process.env, config.profile, agentToolEnv(config, authority), config) };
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
          // A failed agent loop may end with only this line (agy.mjs).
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
  constructor({ config, logger = null, settings = () => ({}), spawn = nodeSpawn, preferences = null, isolationArgs = null }) {
    Object.assign(this, { config, logger, settings, spawn, preferences, isolationArgs });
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
  // 'deleted' (no longer on disk), 'large' or 'corrupt'. OMP sessions are JSONL
  // files the daemon keeps (and the sweep deletes); other runtimes keep their
  // own formats and clean them up themselves.
  sessionState(task, { maxBytes = FORK_MAX_BYTES } = {}) {
    if (!task.native_session || !WORKER_RUNTIMES.includes(task.runtime)) return 'kept';
    const file = sessionFile(this.config, process.env, task.runtime, task.id, task.native_session);
    if (!file) return 'deleted';
    try {
      if (fs.statSync(file).size > maxBytes) return 'large';
      return task.runtime === 'omp' && !validNativeCheckpoint(file, maxBytes) ? 'corrupt' : 'kept';
    } catch { return 'deleted'; }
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

  start({ task, prompt, authority, fork = null }) {
    const definition = RUNTIMES[task.runtime];
    if (!definition) throw new Error(`workers do not run on ${task.runtime}; they need ${WORKER_RUNTIMES.join(', ')}`);
    let child = null;
    let stopped = false;
    const done = (async () => {
      const scratch = path.join(this.config.dataDir, 'workers', task.id);
      fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
      fs.mkdirSync(task.workdir, { recursive: true });
      const policy = assembleWorkerPolicy(this.config, { runtime: task.runtime, preferences: await this.preferencesFor(task) });
      const policyFile = path.join(scratch, 'worker-policy.md');
      fs.writeFileSync(policyFile, policy, { mode: 0o600 });
      const { model, effort } = this.modelFor(task);
      const { command, args, env } = await definition.command({
        config: this.config, task, prompt, authority, model, effort, policy, policyFile, scratch, fork,
        ...(task.runtime === 'omp' && this.isolationArgs ? { isolationArgs: this.isolationArgs } : {}),
      });
      if (stopped) return { text: '', error: 'stopped' };
      const reader = definition.reader();
      let stderr = '';
      return await new Promise((resolve) => {
        child = this.spawn(command, args, {
          cwd: task.workdir, env, shell: false, detached: spawnDetached, stdio: ['ignore', 'pipe', 'pipe'],
        });
        const stdoutOverflowed = jsonLines(child.stdout, (event) => reader.line(event));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr = tail(stderr + chunk, 4_000); });
        const failure = (error) => {
          if (stopped) return { error: 'stopped', transient: false };
          const overflow = stdoutOverflowed();
          const runtimeError = reader.state.error ?? error;
          // A real terminal error keeps its retry/quota classification. Output
          // overflow still makes an otherwise successful turn fail visibly.
          const message = runtimeError ?? (overflow
            ? `worker stdout exceeded ${MAX_OUTPUT_BYTES} bytes; the final result is incomplete` : null);
          return {
            error: message && overflow && runtimeError ? `${message}; worker stdout exceeded ${MAX_OUTPUT_BYTES} bytes` : message,
            transient: Boolean(message && !stopped && TRANSIENT.test(message)),
            ...(message && task.native_session && SESSION_LOST.test(`${message}\n${stderr}`) ? { sessionLost: true } : {}),
          };
        };
        child.once('error', (error) => resolve({ ...reader.state, ...failure(safeError(error)) }));
        // exit can precede the last stdout/stderr data. Wait for both pipes
        // to close so the final result or model error is included.
        child.once('close', (code, signal) => resolve({ ...reader.state,
          ...failure(code === 0 ? null : `exit ${code ?? signal}: ${tail(stderr, 600)}`) }));
      });
    })();
    return {
      done,
      stop: () => {
        stopped = true;
        if (child && child.exitCode === null) terminateProcessTree(child, 'SIGTERM');
      },
    };
  }
}
