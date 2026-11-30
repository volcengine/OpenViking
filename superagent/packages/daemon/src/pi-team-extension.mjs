// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

// Agent Teams for the Pi runtime: the Lead's tool that spawns teammates.
//
// A Pi worker that can split its task runs teammates as `pi --mode json -p`
// processes of its own, in the same workspace, each with its own context
// window, session directory and authority. They coordinate the way DeepSeek
// Harness's teams do (team-board.mjs): through the durable shared board the
// Core offers as team_task_create/list/get/update, not through this tool.
// This tool only starts a process and returns what it said.
//
// The extension is loaded by the daemon's Pi process only
// (worker-executor.mjs) and refuses to exist without a config: a teammate,
// which inherits the environment but not PERSONAL_AGENT_TEAM_CONFIG, can
// neither register the tool nor spawn a team of its own.
//
// The Lead's authority is in the config, never in the child's environment as
// such: each teammate gets a token of its own, minted by the daemon for this
// task and this name, which lets it reach the board and reads and nothing
// else, and which ends with the Lead's turn.

const MAX_CONCURRENT = 4;
const PER_MEMBER_OUTPUT = 20_000;
const POLICY_FILE = 'team-policy.md';

// What every teammate is told; the Lead sets the work in the brief.
export const TEAM_MEMBER_POLICY = [
  'You are a teammate on a shared task board, started by the Lead of this team.',
  '',
  'The board is the only place the team keeps its work: list it first (team_task_list), claim the task in your brief or, when the brief names none, a ready task in your area with status in_progress and the revision you read, do the work, then complete it (status done) with that task\'s current revision. Complete it even when you give up, and say why in the description.',
  'You, the Lead and the other members share one working directory and filesystem: your edits are immediately visible to everyone. Stay inside the write scopes of your task; if another in-progress task overlaps yours, say so instead of writing over it. Never take a task you cannot finish in one run, and never start a server or a command that waits forever.',
  'Board changes start nobody: the Lead reads your task\'s result when your run ends. Your last message is what the Lead sees, so end with a short, factual report: what you did, what you found, what is left, and the files or commands that matter.',
].join('\n');

function readConfig() {
  const raw = process.env.PERSONAL_AGENT_TEAM_CONFIG;
  if (!raw) return null;
  try {
    const config = JSON.parse(raw);
    if (!config || typeof config !== 'object') return null;
    if (!config.socketPath || !config.authority || !Array.isArray(config.args)) return null;
    return config;
  } catch {
    return null;
  }
}

// One teammate's token, minted under the Lead's authority for this task.
function mintMember(config, name, signal) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ name });
    const request = http.request({
      socketPath: config.socketPath,
      path: '/v1/team/member',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-agent-authority': config.authority,
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body); } catch { reject(new Error('the daemon answered with something that is not JSON')); return; }
        if (!parsed?.ok) reject(new Error(parsed?.error ?? 'the daemon refused a teammate'));
        else resolve(parsed.result);
      });
    });
    const abort = () => request.destroy(new Error('spawn aborted'));
    signal?.addEventListener?.('abort', abort, { once: true });
    request.once('close', () => signal?.removeEventListener?.('abort', abort));
    request.on('error', reject);
    request.setTimeout(10_000, () => request.destroy(new Error('the daemon did not answer within 10s')));
    request.end(payload);
  });
}

function tail(text, chars = 800) {
  const value = String(text ?? '').trim();
  return value.length > chars ? value.slice(-chars) : value;
}

// Runs one teammate to its end: its final assistant message, its usage and
// any error. A teammate that never ends is stopped at the configured limit.
function runMember({ config, member, brief, policyFile, signal, onProgress }) {
  return new Promise((resolve) => {
    const directory = path.join(config.sessionRoot, member.name);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const env = { ...process.env };
    // A teammate reaches the Core with its own authority, and cannot start a
    // team of its own.
    env.PERSONAL_AGENT_MCP_CONFIG = JSON.stringify({
      command: process.execPath,
      args: [config.mcpPath, '--socket', config.socketPath, '--authority', member.authority],
      timeout: config.mcpTimeoutMs,
    });
    delete env.PERSONAL_AGENT_TEAM_CONFIG;
    delete env.PERSONAL_AGENT_TASK_INPUTS;
    const args = [
      ...config.args,
      '--session-id', randomUUID(),
      '--session-dir', directory,
      '--append-system-prompt', policyFile,
      brief,
    ];
    let child;
    try {
      child = spawn(config.piBin, args, { cwd: config.workdir, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ name: member.name, text: '', error: `could not start: ${error.message}` });
      return;
    }
    const state = { text: '', error: null, turns: 0 };
    let stderr = '';
    let buffer = '';
    let settled = false;
    let timer = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ name: member.name, text: state.text, error: state.error ?? error ?? null, turns: state.turns, stderr: tail(stderr) });
    };
    const stop = (reason) => {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 5_000).unref?.();
      }
      state.error = state.error ?? reason;
    };
    const consume = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;
      state.turns += 1;
      const message = event.message;
      const text = (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('').trim();
      if (text) state.text = text;
      if (['error', 'aborted', 'length'].includes(message.stopReason)) {
        state.error = String(message.errorMessage || `teammate ${message.stopReason}`);
      }
      onProgress?.(state.text);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = tail(stderr + chunk, 4_000); });
    child.once('error', (error) => finish(`could not start: ${error.message}`));
    child.once('close', (code, signalName) => {
      if (buffer.trim()) consume(buffer);
      finish(code === 0 ? null : `exit ${code ?? signalName}: ${tail(stderr, 400)}`);
    });
    if (config.memberTimeoutMs > 0) {
      timer = setTimeout(() => stop(`stopped after ${Math.round(config.memberTimeoutMs / 60_000)} minutes`), config.memberTimeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener?.('abort', () => stop('aborted'), { once: true });
  });
}

async function mapLimit(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatResults(results) {
  return results.map((result) => {
    const head = `${result.name}: ${result.error ? `failed (${result.error})` : 'finished'}`;
    const body = result.text ? `\n${result.text.length > PER_MEMBER_OUTPUT ? `${result.text.slice(0, PER_MEMBER_OUTPUT)}\n[truncated]` : result.text}` : '';
    return `${head}${body}`;
  }).join('\n\n');
}

const MEMBER = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'brief'],
  properties: {
    name: {
      type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$',
      description: 'Teammate name, lowercase (reviewer, parser-2). It is how the board shows who owns a task, and how you address this member in a later spawn.',
    },
    brief: {
      type: 'string', minLength: 1, maxLength: 20_000,
      description: 'What this teammate does: the board task to claim (its id), what to produce, the files it may write, and how to prove it is done. It works alone, without your conversation, so write the whole brief.',
    },
  },
};

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    brief: { type: 'string', minLength: 1, maxLength: 20_000, description: 'Single teammate: what it does (the board task id, the deliverable, the files it may write, how to verify).' },
    name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$', description: 'Single teammate: its name. Defaults to teammate-1, teammate-2, …' },
    members: {
      type: 'array', minItems: 1, maxItems: 6, items: MEMBER,
      description: 'Several teammates in parallel (at most four run at once). Each needs a name and a brief; give them disjoint board tasks and write scopes.',
    },
  },
};

export default function piAgentTeam(pi) {
  const config = readConfig();
  // A teammate (or any Pi session the daemon did not set up for a team) gets
  // no such tool at all.
  if (!config) return;

  pi.registerTool({
    name: 'team_spawn',
    label: 'Spawn teammates',
    description: [
      'Start teammates for this task: Pi processes of their own, in this workspace, each with its own context window.',
      'They coordinate only through the shared board (team_task_create/list/get/update): create the board tasks first, then spawn members whose briefs name the task id to claim and the files they may write.',
      'Returns when every member has finished, with each one\'s final report; approve, correct or extend their work yourself before you report on the task.',
    ].join(' '),
    parameters: PARAMETERS,
    async execute(_toolCallId, params, signal, onUpdate) {
      const members = Array.isArray(params.members) && params.members.length
        ? params.members.map((member) => ({ name: String(member.name), brief: String(member.brief) }))
        : params.brief
          ? [{ name: String(params.name ?? 'teammate-1'), brief: String(params.brief) }]
          : null;
      if (!members) {
        return { content: [{ type: 'text', text: 'Spawn needs a brief, or members with a name and a brief each.' }], details: {} };
      }
      const names = new Set();
      for (const member of members) {
        if (names.has(member.name)) {
          return { content: [{ type: 'text', text: `Two members are named ${member.name}; give each one its own name.` }], details: {} };
        }
        names.add(member.name);
      }
      if (members.length > config.maxMembers) {
        return { content: [{ type: 'text', text: `This team holds at most ${config.maxMembers} teammates at once.` }], details: {} };
      }
      const policyFile = path.join(config.sessionRoot, POLICY_FILE);
      fs.mkdirSync(config.sessionRoot, { recursive: true, mode: 0o700 });
      fs.writeFileSync(policyFile, `${TEAM_MEMBER_POLICY}\n`, { mode: 0o600 });

      const started = [];
      const refused = [];
      for (const member of members) {
        try {
          const minted = await mintMember(config, member.name, signal);
          started.push({ ...member, authority: minted.authority });
        } catch (error) {
          refused.push(`${member.name}: ${error.message}`);
        }
      }
      if (!started.length) {
        return { content: [{ type: 'text', text: `No teammate started.\n${refused.join('\n')}` }], details: { refused } };
      }
      const progress = new Map();
      const emit = () => {
        const lines = [...progress.entries()].map(([name, text]) => `${name}: ${tail(text, 400) || '(starting…)'}`);
        onUpdate?.({ content: [{ type: 'text', text: lines.join('\n') }], details: {} });
      };
      const results = await mapLimit(started, MAX_CONCURRENT, async (member) => {
        progress.set(member.name, '');
        emit();
        return runMember({
          config, member, brief: member.brief, policyFile, signal,
          onProgress: (text) => { progress.set(member.name, text); emit(); },
        });
      });

      const text = [
        `Ran ${results.length} teammate(s) on this task's board.`,
        ...(refused.length ? [`Not started:\n${refused.join('\n')}`] : []),
        formatResults(results),
        'Their board tasks are theirs to complete; read the board before you change or reopen one.',
      ].join('\n\n');
      return {
        content: [{ type: 'text', text }],
        details: { results: results.map(({ name, error, turns }) => ({ name, error, turns })) },
      };
    },
  });
}

// Exported for tests: the daemon builds the same config for the extension
// (worker-executor.mjs). piBin and args are the invocation a teammate runs,
// already resolved by piCommand (a managed Pi runs under the daemon's Node).
export function teamEnv({ socketPath, mcpPath, authority, piBin, args, workdir, sessionRoot, maxMembers, memberTimeoutMs, mcpTimeoutMs }) {
  return JSON.stringify({
    socketPath, mcpPath, authority, piBin, args, workdir, sessionRoot, maxMembers, memberTimeoutMs, mcpTimeoutMs,
  });
}
