// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn, spawnDetached } from '../platform/index.mjs';
import { terminateProcessTree } from '../process-utils.mjs';
import { sanitizeClaudeEnv } from '../claude-runtime.mjs';
import { sanitizeCodexEnv } from '../codex-runtime.mjs';
import { claudeIsolationSettings, codexConfigFile, codexIsolationArgs } from '../ov-isolation.mjs';
import { isOpenVikingEnvKey } from '../openviking.mjs';
import { compilePrompt } from './prompt.mjs';

// VikingBot's bounds for a Skill's attachments (skill_resources.py): at most
// 32 files, 256 KiB each, 1 MiB in all. Past them a file stays in OpenViking
// and the prompt names its URI.
export const SKILL_LIMITS = Object.freeze({ files: 32, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 });
const MAX_OUTPUT_BYTES = 20_000_000;

export class CompileFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// The OpenViking HTTP API as the user who asked for the Compile: the headers
// OpenViking forwarded with the task (X-API-Key and the identity headers).
export function ovClient(baseUrl, identity, { fetch = globalThis.fetch } = {}) {
  const headers = {};
  if (identity.apiKey) headers['X-API-Key'] = identity.apiKey;
  if (identity.account) headers['X-OpenViking-Account'] = identity.account;
  if (identity.user) headers['X-OpenViking-User'] = identity.user;
  if (identity.actorPeer) headers['X-OpenViking-Actor-Peer'] = identity.actorPeer;
  const get = async (route, params) => {
    const url = `${baseUrl.replace(/\/+$/, '')}${route}?${new URLSearchParams(params)}`;
    const response = await fetch(url, { headers });
    if (response.status === 404) throw new CompileFailure('NOT_FOUND', `${params.uri} not found`);
    if (response.status === 401) throw new CompileFailure('UNAUTHENTICATED', 'OpenViking rejected the forwarded API key');
    if (response.status === 403) throw new CompileFailure('PERMISSION_DENIED', `no access to ${params.uri}`);
    if (!response.ok) throw new CompileFailure('UNAVAILABLE', `OpenViking ${route} answered HTTP ${response.status}`);
    return response;
  };
  return {
    async ls(uri) {
      const body = await (await get('/api/v1/fs/ls', { uri, recursive: 'true', output: 'original', node_limit: '1000' })).json();
      return Array.isArray(body.result) ? body.result : [];
    },
    async bytes(uri) {
      return Buffer.from(await (await get('/api/v1/content/download', { uri })).arrayBuffer());
    },
  };
}

// The Skill directory a request names, with or without /SKILL.md.
export function skillRoot(uri) {
  return String(uri).trim().replace(/\/+$/, '').replace(/\/SKILL\.md$/, '');
}

// SKILL.md as text and the attachments copied under <workdir>/skill/.
export async function loadSkill(client, uri, workdir, limits = SKILL_LIMITS) {
  const root = skillRoot(uri);
  let text;
  try {
    text = (await client.bytes(`${root}/SKILL.md`)).toString('utf8');
  } catch (error) {
    if (error.code === 'NOT_FOUND') throw new CompileFailure('SKILL_INVALID', `${root} has no SKILL.md`);
    throw error;
  }
  const attachments = [];
  const skipped = [];
  let total = 0;
  const entries = (await client.ls(root))
    .filter((entry) => !(entry.isDir ?? entry.is_dir) && typeof entry.uri === 'string' && entry.uri.startsWith(`${root}/`))
    .sort((a, b) => a.uri.localeCompare(b.uri));
  for (const entry of entries) {
    const relative = entry.uri.slice(root.length + 1);
    if (relative === 'SKILL.md') continue;
    const parts = relative.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) continue;
    const size = Number(entry.size ?? 0);
    if (attachments.length >= limits.files || size > limits.fileBytes || total + size > limits.totalBytes) {
      skipped.push(entry.uri);
      continue;
    }
    const bytes = await client.bytes(entry.uri);
    if (bytes.length > limits.fileBytes || total + bytes.length > limits.totalBytes) {
      skipped.push(entry.uri);
      continue;
    }
    const file = path.join(workdir, 'skill', ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    total += bytes.length;
    attachments.push(relative);
  }
  return { uri: root, text, attachments, skipped };
}

// The `ov` CLI configuration the agent runs with: the requesting user's
// identity, never the host's own (OPENVIKING_* is stripped from the env).
export function writeOvConfig(file, ovUrl, identity) {
  const config = { url: ovUrl };
  if (identity.apiKey) config.api_key = identity.apiKey;
  if (identity.account) config.account = identity.account;
  if (identity.user) config.user = identity.user;
  if (identity.actorPeer) config.actor_peer_id = identity.actorPeer;
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
}

function agentEnv(sanitize, settings, ovConfigFile) {
  const env = sanitize(process.env, '', null, settings.config ?? {});
  for (const key of Object.keys(env)) if (isOpenVikingEnvKey(key)) delete env[key];
  env.OPENVIKING_CLI_CONFIG_FILE = ovConfigFile;
  if (path.isAbsolute(settings.ovBin)) env.PATH = [path.dirname(settings.ovBin), env.PATH].filter(Boolean).join(path.delimiter);
  return env;
}

// One CLI run per task, prompt on stdin (a Skill can be longer than one argv
// entry may be). No MCP server is attached: the agent reaches OpenViking
// through the `ov` CLI only, and the owner's OpenViking plugins and servers
// stay off (ov-isolation.mjs).
export const COMPILE_RUNTIMES = Object.freeze({
  claude: {
    command({ settings, workdir, ovConfigFile }) {
      const env = agentEnv(sanitizeClaudeEnv, settings, ovConfigFile);
      const args = [
        '--print', '--dangerously-skip-permissions', '--permission-prompts', 'none', '--verbose', '--output-format', 'stream-json',
        '--strict-mcp-config',
        '--settings', JSON.stringify(claudeIsolationSettings({ env, workspace: workdir })),
        '--disallowed-tools', 'EnterPlanMode,ExitPlanMode,AskUserQuestion',
        '--no-chrome',
        ...(settings.effort ? ['--effort', settings.effort] : []),
        ...(settings.model ? ['--model', settings.model] : []),
        '--session-id', crypto.randomUUID(),
      ];
      return { command: settings.claudeBin || 'claude', args, env };
    },
    reader() {
      const state = { text: '', error: null, usage: emptyUsage(), costUsd: null, nativeSession: null };
      // Claude Code prints the run's total only in its last event; a run
      // that is cancelled or times out never gets there. Until then the
      // total is the sum over the model calls seen so far (one usage per
      // message id, which repeats across a message's content blocks).
      const calls = new Map();
      const add = (usage) => {
        const cached = Number(usage.cache_read_input_tokens ?? 0);
        return {
          inputTokens: Number(usage.input_tokens ?? 0) + cached + Number(usage.cache_creation_input_tokens ?? 0),
          cachedInputTokens: cached,
          outputTokens: Number(usage.output_tokens ?? 0),
        };
      };
      return {
        state,
        line(event) {
          if (event.type === 'system' && event.subtype === 'init' && event.session_id) state.nativeSession = String(event.session_id);
          if (event.type === 'assistant' && event.message?.id && event.message.usage) {
            calls.set(event.message.id, add(event.message.usage));
            state.usage = [...calls.values()].reduce((sum, call) => ({
              inputTokens: sum.inputTokens + call.inputTokens,
              cachedInputTokens: sum.cachedInputTokens + call.cachedInputTokens,
              outputTokens: sum.outputTokens + call.outputTokens,
            }), emptyUsage());
          }
          if (event.type !== 'result') return;
          if (typeof event.result === 'string') state.text = event.result.trim();
          if (event.is_error) state.error = String(event.result || event.subtype || 'claude run failed');
          if (event.usage) state.usage = add(event.usage);
          if (typeof event.total_cost_usd === 'number') state.costUsd = event.total_cost_usd;
        },
      };
    },
  },
  codex: {
    command({ settings, workdir, ovConfigFile }) {
      const env = agentEnv(sanitizeCodexEnv, settings, ovConfigFile);
      const args = [
        'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-C', workdir,
        '-c', 'features.plugins=false', '-c', 'features.tool_suggest=false', '-c', 'features.apps=false',
        ...codexIsolationArgs(codexConfigFile(process.env)),
        ...(settings.model ? ['-m', settings.model] : []),
        ...(settings.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(settings.effort)}`] : []),
        '-',
      ];
      return { command: settings.codexBin || 'codex', args, env };
    },
    reader() {
      const state = { text: '', error: null, usage: emptyUsage(), costUsd: null, nativeSession: null };
      return {
        state,
        line(event) {
          if (event.type === 'thread.started' && event.thread_id) state.nativeSession = String(event.thread_id);
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) state.text = String(event.item.text).trim();
          if (event.type === 'turn.completed' && event.usage) {
            // Codex counts cached tokens inside input_tokens.
            state.usage.inputTokens += Number(event.usage.input_tokens ?? 0);
            state.usage.cachedInputTokens += Number(event.usage.cached_input_tokens ?? 0);
            state.usage.outputTokens += Number(event.usage.output_tokens ?? 0);
          }
          if (event.type === 'turn.failed' || event.type === 'error') state.error = String(event.error?.message ?? event.message ?? 'codex run failed');
        },
      };
    },
  },
});

function emptyUsage() {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

// What goes into the task's meta: input counts every prompt token, cached
// ones included, so input + output is what the model was billed for.
export function tokenUsage(usage) {
  return {
    input_tokens: usage.inputTokens,
    cached_input_tokens: usage.cachedInputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

function tail(text, chars) {
  const value = String(text ?? '').trim();
  return value.length > chars ? value.slice(-chars) : value;
}

// Prepare and run one task. Resolves with {text, error, usage, costUsd};
// stop() ends the CLI. Throws CompileFailure for what fails before the CLI starts.
export function startCompileRun({ request, identity, settings, dir, onStage = () => {}, spawn = nodeSpawn, fetch }) {
  let child = null;
  let stopped = false;
  let timedOut = false;
  const done = (async () => {
    const workdir = path.join(dir, 'work');
    const ovConfigFile = path.join(dir, 'ovcli.conf');
    fs.mkdirSync(workdir, { recursive: true, mode: 0o700 });
    try {
      onStage('preparing');
      const skill = await loadSkill(ovClient(settings.ovUrl, identity, { fetch }), request.skill, workdir, settings.skillLimits);
      if (stopped) return { text: '', error: 'stopped', usage: emptyUsage(), costUsd: null };
      writeOvConfig(ovConfigFile, settings.ovUrl, identity);
      const definition = COMPILE_RUNTIMES[settings.runtime];
      const prompt = compilePrompt({ request, skill, attachments: skill.attachments, ovBin: settings.ovBin || 'ov' });
      fs.writeFileSync(path.join(dir, 'prompt.md'), prompt, { mode: 0o600 });
      const { command, args, env } = definition.command({ settings, workdir, ovConfigFile });
      const reader = definition.reader();
      onStage('agent');
      return await new Promise((resolve) => {
        let stderr = '';
        let bytes = 0;
        let buffer = '';
        child = spawn(command, args, { cwd: workdir, env, shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'] });
        const timer = settings.maxRunMs ? setTimeout(() => {
          timedOut = true;
          if (child.exitCode === null) terminateProcessTree(child, 'SIGTERM');
        }, settings.maxRunMs) : null;
        timer?.unref?.();
        child.stdin.on('error', () => {});
        child.stdin.end(prompt);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_OUTPUT_BYTES) return;
          buffer += chunk;
          let index;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line.startsWith('{')) continue;
            try { reader.line(JSON.parse(line)); } catch { /* not an event */ }
          }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr = tail(stderr + chunk, 4_000); });
        child.once('error', (error) => {
          if (timer) clearTimeout(timer);
          resolve({ ...reader.state, error: `cannot start ${command}: ${error.message}` });
        });
        child.once('close', (code, signal) => {
          if (timer) clearTimeout(timer);
          const error = stopped ? 'stopped'
            : timedOut ? `timed out after ${Math.round(settings.maxRunMs / 1000)}s`
              : reader.state.error ?? (code === 0 ? null : `exit ${code ?? signal}: ${tail(stderr, 600)}`);
          resolve({ ...reader.state, error, timedOut });
        });
      });
    } finally {
      // The key goes with the run; the work directory stays for audit until swept.
      fs.rmSync(ovConfigFile, { force: true });
    }
  })();
  return {
    done,
    stop() {
      stopped = true;
      if (child && child.exitCode === null) terminateProcessTree(child, 'SIGTERM');
    },
  };
}
