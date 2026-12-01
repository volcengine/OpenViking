// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { FORK_MAX_BYTES, WorkerExecutor } from '../src/worker-executor.mjs';
import { PI_MCP_EXTENSION } from '../src/pi-runtime.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { installNodeCommand } from './fake-executable.mjs';

// A CLI stand-in: records its argv, cwd and the agent env, then prints the
// JSON lines the test gives it and exits with the given code.
function fakeCli(dir, name, lines, code = 0) {
  const file = installNodeCommand(dir, name, { commonjs: true, body: `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(path.join(dir, `${name}.calls`))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),
  mcp: process.env.PERSONAL_AGENT_MCP_CONFIG ?? null, authority: process.env.PERSONAL_AGENT_AUTHORITY ?? null,
  shellLimit: process.env.PERSONAL_AGENT_SHELL_LIMIT_S ?? null, shellDefault: process.env.PERSONAL_AGENT_SHELL_DEFAULT_S ?? null,
  shellMax: process.env.PERSONAL_AGENT_SHELL_MAX_S ?? null }) + '\\n');
for (const line of ${JSON.stringify(lines)}) process.stdout.write(JSON.stringify(line) + '\\n');
${code ? `process.stderr.write('upstream said HTTP 429'); process.exit(${code});` : ''}
` });
  return file;
}

const calls = (dir, name) => fs.readFileSync(path.join(dir, `${name}.calls`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-exec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(dir, 'pi-agent');
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const config = {
    dataDir: path.join(dir, 'data'), workspace: path.join(dir, 'workspace'), sendTimeoutMs: 30_000,
    actionSocketPath: localSocketPath(path.join(dir, 'data')), actionMcpPath: '/core/actions/mcp.mjs',
    agentName: 'Vika', profile: 'test-profile',
  };
  const task = (fields = {}) => ({ id: 't1', runtime: 'pi', session_id: '6d0f2a51-0000-4000-8000-000000000001', native_session: null,
    workdir: path.join(dir, 'workspace', 'tasks', 't1'), turns: 1, ...fields });
  return { dir, config, task };
}

// A home of the test's own: an agy worker's config home links the owner's
// ~/.gemini, and its transcripts are there.
function agyHome(t, dir) {
  const saved = process.env.HOME;
  process.env.HOME = path.join(dir, 'home');
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  return path.join(process.env.HOME, '.gemini');
}

// What `agy -p --output-format stream-json` printed for one turn (tools and
// steps trimmed).
const CONVERSATION = '5f2996e0-43cb-4aea-a56e-402b14e1cefd';
const AGY_TURN = [
  { event: 'init', conversation_id: CONVERSATION, init: { model: 'gemini-4-hydrogen-low', cwd: '/tmp/p1', tools: ['call_mcp_tool', 'run_command'], permission_mode: 'always-proceed' } },
  { event: 'step_update', step_update: { conversation_id: CONVERSATION, step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'The codeword' } },
  { event: 'result', result: { conversation_id: CONVERSATION, status: 'SUCCESS', response: 'The codeword is **MANGO**.\n\nThe command printed:\n```\nhello-probe\n```\n',
    duration_seconds: 5.6209050000000005, num_turns: 1,
    usage: { input_tokens: 13354, output_tokens: 186, thinking_tokens: 117, cache_read_tokens: 9026, total_tokens: 13540 } } },
];

describe('WorkerExecutor', () => {
  it('reads the remaining CLI output after process exit before completing a turn', async (t) => {
    const { config, task } = setup(t);
    config.piBin = 'fake-pi';
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.emit('exit', 0, null);
        // Node may observe exit before the stdout pipe has drained.
        child.stdout.end(JSON.stringify({ type: 'message_end', message: {
          role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 429',
        } }) + '\n');
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    };
    const result = await new WorkerExecutor({ config, spawn }).start({ task: task(), prompt: 'p', authority: 'x' }).done;
    assert.equal(result.error, 'HTTP 429');
    assert.equal(result.transient, true);
  });

  it('selects the platform shell tool in a Pi worker argv', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      { type: 'agent_settled' },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'pi', model: null, effort: null }) });
    await executor.start({ task: task(), prompt: 'p', authority: 'x' }).done;
    const argv = calls(dir, 'pi')[0].argv;
    if (process.platform === 'win32') {
      assert.ok(argv.includes('+powershell,-bash'), 'worker selects the PowerShell tool');
      assert.equal(argv.includes('+bash,-powershell'), false);
    } else {
      assert.equal(argv.includes('--tools'), false, 'POSIX keeps Pi bash default');
    }
  });
  it('runs a Pi worker turn in json print mode in its own session, with the worker authority and policy', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'looking' }], usage: { input: 100, output: 5, cacheRead: 50 } } },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '原因是 A' }], usage: { input: 200, output: 20, cacheRead: 150 } } },
      { type: 'agent_settled' },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'pi', model: 'ark/deepseek', effort: 'medium' }) });
    const result = await executor.start({ task: task(), prompt: '[task t1] 查一下', authority: 'worker-token' }).done;
    assert.deepEqual(result, { text: '原因是 A', usage: { inputTokens: 300, cachedInputTokens: 200, outputTokens: 25 }, error: null, transient: false });
    const [call] = calls(dir, 'pi');
    assert.deepEqual(call.argv.slice(0, 3), ['--mode', 'json', '-p']);
    assert.equal(call.argv.at(-1), '[task t1] 查一下');
    const arg = (flag) => call.argv[call.argv.indexOf(flag) + 1];
    assert.equal(arg('--session-id'), '6d0f2a51-0000-4000-8000-000000000001');
    assert.equal(arg('--session-dir'), path.join(config.dataDir, 'workers', 't1'));
    assert.equal(arg('--model'), 'ark/deepseek');
    assert.equal(arg('--thinking'), 'medium');
    assert.ok(call.argv.includes(PI_MCP_EXTENSION));
    assert.match(fs.readFileSync(arg('--append-system-prompt'), 'utf8'), /^## Worker\n\nYou are a worker for Vika\./);
    assert.equal(call.cwd, task().workdir);
    assert.deepEqual(JSON.parse(call.mcp).args.slice(-2), ['--authority', 'worker-token']);
    assert.equal(call.shellLimit, null, 'a worker shell is not capped like the router\'s');
    // but a command that never ends cannot hold the task, and the policy says so.
    assert.deepEqual([call.shellDefault, call.shellMax], ['300', '3600']);
    const policy = fs.readFileSync(arg('--append-system-prompt'), 'utf8');
    assert.match(policy, /\n## Shell\n\n- Search file contents with .*rg.* rather than `grep -r`/);
    assert.match(policy, /A shell command without a `timeout` of its own is stopped after 5 minutes, and none runs longer than 60/);
  });

  it('reads the owner\'s and the requester\'s preferences for every turn into its policy, and runs on without them', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [{ type: 'agent_settled' }]);
    const asked = [];
    let preferences = { owner: '## 例子\n- 解释技术概念时举一个例子', requester: '## 称呼\n- 叫我老刘' };
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'pi', model: null, effort: null }),
      preferences: async (current) => { asked.push(current.id); if (preferences instanceof Error) throw preferences; return preferences; } });
    const policyOf = (index) => {
      const call = calls(dir, 'pi')[index];
      return fs.readFileSync(call.argv[call.argv.indexOf('--append-system-prompt') + 1], 'utf8');
    };
    await executor.start({ task: task(), prompt: '[task t1] 解释下 BM25', authority: 'worker-token' }).done;
    assert.match(policyOf(0), /\n## Standing preferences\n[\s\S]*<memory who="owner" type="preferences">\n### 例子\n- 解释技术概念时举一个例子\n<\/memory>\n<memory who="requester" type="preferences">\n### 称呼\n- 叫我老刘\n<\/memory>/);
    preferences = { owner: '## 例子\n- 例子要能跑', requester: null };
    await executor.start({ task: task({ turns: 2 }), prompt: 'Continue', authority: 'worker-token' }).done;
    assert.match(policyOf(1), /- 例子要能跑/);
    assert.doesNotMatch(policyOf(1), /叫我老刘|who="requester"/);
    preferences = new Error('OpenViking down');
    const result = await executor.start({ task: task({ turns: 3 }), prompt: 'Continue', authority: 'worker-token' }).done;
    assert.equal(result.error, null);
    assert.doesNotMatch(policyOf(2), /## Standing preferences/);
    assert.deepEqual(asked, ['t1', 't1', 't1']);
  });

  it('starts a task that follows a Pi task from a copy of that task\'s session, unless it is gone or too large', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [{ type: 'agent_settled' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'pi', model: null, effort: null }) });
    const parentDir = path.join(config.dataDir, 'workers', 't3');
    fs.mkdirSync(parentDir, { recursive: true });
    const parentFile = path.join(parentDir, '2026-11-16T09-00-00-000Z_aaaaaaaa-0000-4000-8000-000000000003.jsonl');
    fs.writeFileSync(parentFile, '{"type":"session"}\n');
    const fork = { taskId: 't3', runtime: 'pi', sessionId: 'aaaaaaaa-0000-4000-8000-000000000003' };
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork }).done;
    await executor.start({ task: task({ native_session: '6d0f2a51-0000-4000-8000-000000000001', turns: 2 }), prompt: 'p', authority: 'x', fork }).done;
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork: { ...fork, sessionId: 'missing' } }).done;
    fs.writeFileSync(parentFile, Buffer.alloc(FORK_MAX_BYTES + 1));
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork }).done;
    const forks = calls(dir, 'pi').map((call) => (call.argv.includes('--fork') ? call.argv[call.argv.indexOf('--fork') + 1] : null));
    assert.deepEqual(forks, [parentFile, null, null, null], 'first turn only, and only a session that is there and not too large');
    const [first] = calls(dir, 'pi');
    assert.equal(first.argv[first.argv.indexOf('--session-id') + 1], '6d0f2a51-0000-4000-8000-000000000001', 'under the new task\'s own id');
  });

  it('says whether a task\'s last session can go on into a new round, on every runtime: kept, deleted or too large', (t) => {
    const { dir, config, task } = setup(t);
    const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, TRAE_HOME: process.env.TRAE_HOME, HOME: process.env.HOME };
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude-home');
    process.env.CODEX_HOME = path.join(dir, 'codex-home');
    process.env.TRAE_HOME = path.join(dir, 'traex-home');
    process.env.HOME = path.join(dir, 'home');
    t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    const executor = new WorkerExecutor({ config });
    const id = 'bbbbbbbb-0000-4000-8000-000000000001';
    const ompId = '01a229cf-7ff3-73cf-8504-9bb3938980ac';
    const files = {
      pi: path.join(config.dataDir, 'workers', 't1', `2026-11-18T10-00-00-000Z_${id}.jsonl`),
      omp: path.join(config.dataDir, 'workers', 't1', `2026-11-18T10-00-00-000Z_${ompId}.jsonl`),
      claude: path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-srv-workspace-tasks-t1', `${id}.jsonl`),
      codex: path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '18', `rollout-2026-11-18T10-00-00-${id}.jsonl`),
      traex: path.join(process.env.TRAE_HOME, 'cli', 'sessions', '2026', '11', '18', `rollout-2026-11-18T10-00-00-${id}.jsonl`),
      agy: path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'),
    };
    for (const [runtime, file] of Object.entries(files)) {
      const current = task({ runtime, native_session: runtime === 'omp' ? ompId : id, turns: 1 });
      assert.equal(executor.sessionState(current), 'deleted', `${runtime}: no file`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, runtime === 'omp' ? `{"type":"session","id":"${ompId}"}\n` : '{"type":"session"}\n');
      assert.equal(executor.sessionState(current), 'kept', runtime);
      assert.equal(executor.sessionState(current, { maxBytes: 4 }), 'large', runtime);
    }
    assert.equal(executor.transcriptFile('agy', 't1', id), fs.realpathSync(files.agy), 'what a handover from agy names');
    assert.equal(executor.sessionState(task({ runtime: 'claude', native_session: null })), 'kept', 'no checkpoint: nothing to judge');
  });

  it('keeps the session id OMP reports for its own session, under the file it names', async (t) => {
    const { dir, config, task } = setup(t);
    const piExtensions = path.join(process.env.PI_CODING_AGENT_DIR, 'extensions');
    fs.mkdirSync(piExtensions, { recursive: true });
    fs.writeFileSync(path.join(piExtensions, 'pi-only.ts'), 'export default function (pi) {}\n');
    config.ompBin = fakeCli(dir, 'omp', [
      { type: 'session', version: 3, id: '01a229cf-7ff3-73cf-8504-9bb3938980ac', timestamp: '2026-11-30T00-16-34-291Z' },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input: 10, output: 2 } } },
      { type: 'agent_settled' },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    const result = await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x' }).done;
    assert.equal(result.nativeSession, '01a229cf-7ff3-73cf-8504-9bb3938980ac');
    const argv = calls(dir, 'omp')[0].argv;
    assert.deepEqual(argv.flatMap((arg, index) => (arg === '--extension' ? [argv[index + 1]] : [])),
      [PI_MCP_EXTENSION],
      'OMP discovery is off while the daemon bridge stays explicit');
    assert.ok(argv.includes('-ne'), 'OMP disables its own extension discovery');
    const file = path.join(config.dataDir, 'workers', 't1', '2026-11-18T10-00-00-000Z_01a229cf-7ff3-73cf-8504-9bb3938980ac.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"session","id":"01a229cf-7ff3-73cf-8504-9bb3938980ac"}\n');
    assert.equal(executor.sessionState(task({ runtime: 'omp', native_session: '01a229cf-7ff3-73cf-8504-9bb3938980ac', turns: 1 })), 'kept');
    await executor.start({ task: task({ runtime: 'omp', native_session: '01a229cf-7ff3-73cf-8504-9bb3938980ac', turns: 1 }), prompt: 'continue', authority: 'x' }).done;
    assert.equal(calls(dir, 'omp')[1].argv[calls(dir, 'omp')[1].argv.indexOf('-r') + 1], file,
      'the normal next turn resumes the native checkpoint by path');
    assert.equal(executor.sessionState(task({ runtime: 'omp', native_session: task().session_id, turns: 1 })), 'deleted',
      'the daemon id names no OMP file');
  });

  it('starts an OMP native checkpoint that is too large fresh, without resuming its path', async (t) => {
    const { dir, config, task } = setup(t);
    config.ompBin = fakeCli(dir, 'omp', [{ type: 'agent_settled' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    const nativeSession = '01a229cf-7ff3-73cf-8504-9bb3938980ac';
    const checkpoint = path.join(config.dataDir, 'workers', 't1', `2026-11-30T00-00-00-000Z_${nativeSession}.jsonl`);
    fs.mkdirSync(path.dirname(checkpoint), { recursive: true });
    fs.writeFileSync(checkpoint, Buffer.alloc(FORK_MAX_BYTES + 1));
    await executor.start({ task: task({ runtime: 'omp', native_session: nativeSession, turns: 2 }), prompt: 'retry', authority: 'x' }).done;
    const [call] = calls(dir, 'omp');
    assert.ok(call.argv.includes('--fresh-session'), 'an oversized checkpoint cannot be auto-resumed by the private-directory fallback');
    assert.ok(!call.argv.includes('-r'), 'fresh recovery never passes the oversized checkpoint to OMP');
    assert.ok(!call.argv.includes('--resume'));
    assert.equal(call.argv.at(-1), 'retry');
  });

  it('classifies a truncated native checkpoint as corrupt and starts OMP fresh', async (t) => {
    const { dir, config, task } = setup(t);
    config.ompBin = fakeCli(dir, 'omp', [{ type: 'agent_settled' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    const nativeSession = '01a229cf-7ff3-73cf-8504-9bb3938980ac';
    const checkpoint = path.join(config.dataDir, 'workers', 't1', `2026-11-30T00-00-00-000Z_${nativeSession}.jsonl`);
    fs.mkdirSync(path.dirname(checkpoint), { recursive: true });
    fs.writeFileSync(checkpoint, '{"type":"session","id":"native"}\n{"type":"message","message":');
    const current = task({ runtime: 'omp', native_session: nativeSession, turns: 2 });
    assert.equal(executor.sessionState(current), 'corrupt');
    await executor.start({ task: current, prompt: 'retry', authority: 'x' }).done;
    const [call] = calls(dir, 'omp');
    assert.ok(call.argv.includes('--fresh-session'));
    assert.ok(!call.argv.includes('-r'));
  });

  it('says when the session a Claude Code or Codex turn resumed is gone, so the task starts a new one', async (t) => {
    const { dir, config, task } = setup(t);
    const cli = (name, lines, stderr, code) => installNodeCommand(dir, name, {
      commonjs: true,
      body: `#!/usr/bin/env node\nfor (const line of ${JSON.stringify(lines)}) process.stdout.write(JSON.stringify(line) + '\\n');\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exit(${code});\n`,
    });
    config.claudeBin = cli('claude', [{ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0 }], 'No conversation found with session ID: x', 0);
    config.codexBin = cli('codex', [], 'Error: thread/resume: thread/resume failed: no rollout found for thread id th_gone (code -32600)', 1);
    config.traexBin = cli('traex', [], 'Error: thread/resume: thread/resume failed: no rollout found for thread id th_gone (code -32600)', 1);
    const executor = new WorkerExecutor({ config });
    const claude = await executor.start({ task: task({ runtime: 'claude', native_session: 'gone', turns: 2 }), prompt: 'p', authority: 'x' }).done;
    const codex = await executor.start({ task: task({ runtime: 'codex', native_session: 'th_gone', turns: 2 }), prompt: 'p', authority: 'x' }).done;
    assert.equal(claude.sessionLost, true);
    assert.equal(codex.sessionLost, true);
    const traex = await executor.start({ task: task({ runtime: 'traex', native_session: 'th_gone', turns: 2 }), prompt: 'p', authority: 'x' }).done;
    assert.equal(traex.sessionLost, true);
    const fresh = await executor.start({ task: task({ runtime: 'codex', native_session: null, turns: 0 }), prompt: 'p', authority: 'x' }).done;
    assert.equal(fresh.sessionLost, undefined, 'only a turn that resumed a session lost it');
  });

  it('says when the session an OMP turn resumed is gone, from what OMP prints', async (t) => {
    const { dir, config, task } = setup(t);
    config.ompBin = installNodeCommand(dir, 'omp', {
      commonjs: true,
      body: '#!/usr/bin/env node\nprocess.stderr.write(\'Error: Session "/tmp/gone.jsonl" not found.\\n\');\nprocess.exit(1);\n',
    });
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    const lost = await executor.start({ task: task({ runtime: 'omp', native_session: '01a229cf-7ff3-73cf-8504-9bb3938980ac', turns: 2 }), prompt: 'p', authority: 'x' }).done;
    assert.equal(lost.sessionLost, true);
    const fresh = await executor.start({ task: task({ runtime: 'omp', native_session: null, turns: 0 }), prompt: 'p', authority: 'x' }).done;
    assert.equal(fresh.sessionLost, undefined, 'only a turn that resumed a session lost it');
  });

  it('starts an OMP retry without a native checkpoint fresh, without resuming or forking', async (t) => {
    const { dir, config, task } = setup(t);
    config.ompBin = fakeCli(dir, 'omp', [{ type: 'agent_settled' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    await executor.start({ task: task({ runtime: 'omp', turns: 2 }), prompt: 'retry', authority: 'x' }).done;
    const retry = calls(dir, 'omp')[0].argv;
    assert.ok(retry.includes('--fresh-session'), 'recovery bypasses OMP directory auto-resume');
    assert.ok(!retry.includes('-r'), 'recovery does not resume a partial or private transcript');
    assert.ok(!retry.includes('--fork'), 'recovery does not fork another session');

    const checkpoint = path.join(config.dataDir, 'workers', 't1', '2026-11-30T00-00-00-000Z_01a229cf-7ff3-73cf-8504-9bb3938980ac.jsonl');
    fs.writeFileSync(checkpoint, '{"type":"session","id":"01a229cf-7ff3-73cf-8504-9bb3938980ac"}\n');
    await executor.start({ task: task({ runtime: 'omp', native_session: '01a229cf-7ff3-73cf-8504-9bb3938980ac', turns: 2 }), prompt: 'continue', authority: 'x' }).done;
    const continuation = calls(dir, 'omp')[1].argv;
    assert.ok(!continuation.includes('--fresh-session'), 'normal continuation keeps its native session');
    assert.equal(continuation[continuation.indexOf('-r') + 1], checkpoint, 'normal continuation resumes its exact native checkpoint');
  });

  it('starts a task that follows another OMP task from a copy of that task\'s session, resumed by path', async (t) => {
    const { dir, config, task } = setup(t);
    config.ompBin = fakeCli(dir, 'omp', [{ type: 'agent_settled' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'omp', model: null, effort: null }), isolationArgs: async () => ['-ne'] });
    const parentDir = path.join(config.dataDir, 'workers', 't3');
    fs.mkdirSync(parentDir, { recursive: true });
    const parentFile = path.join(parentDir, '2026-11-16T09-00-00-000Z_01a229cf-7ff3-73cf-8504-9bb3938980ac.jsonl');
    fs.writeFileSync(parentFile, '{"type":"session","id":"01a229cf-7ff3-73cf-8504-9bb3938980ac"}\n');
    const fork = { taskId: 't3', runtime: 'omp', sessionId: '01a229cf-7ff3-73cf-8504-9bb3938980ac' };
    await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x', fork }).done;
    await executor.start({ task: task({ runtime: 'omp', native_session: '01a229cf-7ff3-73cf-8504-9bb3938980ac', turns: 2 }), prompt: 'p', authority: 'x', fork }).done;
    const childFile = path.join(config.dataDir, 'workers', 't1', path.basename(parentFile));
    assert.notEqual(childFile, parentFile, 'the child never opens the parent\'s file for append');
    assert.deepEqual(fs.readFileSync(childFile), fs.readFileSync(parentFile), 'resumes a copy of the parent');
    assert.equal(fs.readFileSync(parentFile, 'utf8'), '{"type":"session","id":"01a229cf-7ff3-73cf-8504-9bb3938980ac"}\n', 'the parent remains untouched');
    await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x', fork: { ...fork, sessionId: 'missing' } }).done;
    const copied = fs.readFileSync(childFile);
    fs.writeFileSync(childFile, '{"type":"session","id":"unrelated-session"}\n');
    await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x', fork }).done;
    assert.equal(calls(dir, 'omp').at(-1).argv.includes('-r'), false,
      'an unrelated existing checkpoint must not be accepted as this fork');
    fs.writeFileSync(childFile, copied);
    assert.deepEqual(fs.readFileSync(childFile), fs.readFileSync(parentFile), 'the restored target exactly matches the parent checkpoint');
    await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x', fork }).done;
    assert.equal(calls(dir, 'omp').at(-1).argv[calls(dir, 'omp').at(-1).argv.indexOf('-r') + 1], childFile,
      'an exact checkpoint copy left by an interrupted attempt is reusable');
    fs.writeFileSync(parentFile, Buffer.alloc(FORK_MAX_BYTES + 1));
    await executor.start({ task: task({ runtime: 'omp' }), prompt: 'p', authority: 'x', fork }).done;
    const resumes = calls(dir, 'omp').map((call) => (call.argv.includes('-r') ? call.argv[call.argv.indexOf('-r') + 1] : null));
    assert.deepEqual(resumes, [childFile, childFile, null, null, childFile, null],
      'an unrelated target is refused; an exact interrupted copy is reusable');
    assert.deepEqual(calls(dir, 'omp').map((call) => call.argv.includes('--fresh-session')), [false, false, true, true, false, true],
      'an unusable fork also bypasses private-directory recovery');
  });

  it('starts a task that follows a Claude Code or Codex task from a fork of that task\'s session, unless it is gone or too large', async (t) => {
    const { dir, config, task } = setup(t);
    const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude-home');
    process.env.CODEX_HOME = path.join(dir, 'codex-home');
    t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    const parent = 'cccccccc-0000-4000-8000-000000000003';
    const claudeFile = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-srv-workspace-tasks-t3', `${parent}.jsonl`);
    const codexFile = path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '19', `rollout-2026-11-19T03-24-10-${parent}.jsonl`);
    for (const file of [claudeFile, codexFile]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}\n'); }
    config.claudeBin = fakeCli(dir, 'claude', [{ type: 'result', result: 'ok', is_error: false }]);
    config.codexBin = fakeCli(dir, 'codex', [{ type: 'thread.started', thread_id: 'th_child' }]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: null, model: null, effort: null }) });
    const run = async (runtime, fields = {}, fork = { taskId: 't3', runtime, sessionId: parent }) => {
      await executor.start({ task: task({ runtime, turns: 0, ...fields }), prompt: 'p', authority: 'x', fork }).done;
    };
    await run('claude');
    await run('claude', { native_session: task().session_id, turns: 1 });
    await run('claude', {}, { taskId: 't3', runtime: 'claude', sessionId: 'missing' });
    await run('codex');
    await run('codex', { native_session: 'th_child', turns: 1 });
    await run('codex', {}, { taskId: 't3', runtime: 'codex', sessionId: 'missing' });
    fs.writeFileSync(claudeFile, Buffer.alloc(FORK_MAX_BYTES + 1));
    fs.writeFileSync(codexFile, Buffer.alloc(FORK_MAX_BYTES + 1));
    await run('claude');
    await run('codex');
    const claude = calls(dir, 'claude').map((call) => call.argv.slice(call.argv.indexOf('--no-chrome') + 1, -1));
    assert.deepEqual(claude, [
      ['--resume', parent, '--fork-session', '--session-id', task().session_id],
      ['--resume', task().session_id],
      ['--session-id', task().session_id],
      ['--session-id', task().session_id],
    ], 'a fork under its own id on the first turn only, of a session that is there and not too large');
    const codex = calls(dir, 'codex').map((call) => call.argv.slice(call.argv.lastIndexOf('-c') + 2, -1));
    assert.deepEqual(codex, [['fork', parent], ['resume', 'th_child'], [], []]);
    assert.ok(calls(dir, 'codex').every((call) => call.argv.includes('-C')), 'in its own directory');
  });

  for (const [name, filler] of [
    ['one oversized line', 'x'.repeat(20_000_001)],
    ['many lines', ('{"type":"message_update"}\n').repeat(1_000_001)],
  ]) {
    it(`fails visibly instead of returning an earlier answer after stdout overflow from ${name}`, async (t) => {
      const { config, task } = setup(t);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => true;
      const executor = new WorkerExecutor({ config, spawn: () => child, isolationArgs: async () => [] });
      const done = executor.start({ task: task(), prompt: 'p', authority: 'x' }).done;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const answer = (text) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
      child.stdout.write(answer('before'));
      await new Promise((resolve) => setImmediate(resolve));
      child.stdout.write(filler);
      child.stdout.write(answer('after'));
      setImmediate(() => {
        child.exitCode = 0;
        child.stderr.end();
        child.stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      const result = await done;
      assert.match(result.error, /worker stdout exceeded 20000000 bytes/);
      assert.equal(result.transient, false);
      assert.equal(result.text, 'before', 'partial text is diagnostic only, never a successful answer');
    });
  }

  it('keeps a terminal model error and its retry classification when stdout also overflows', async (t) => {
    const { config, task } = setup(t);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => true;
    const executor = new WorkerExecutor({ config, spawn: () => child });
    const done = executor.start({ task: task(), prompt: 'p', authority: 'x' }).done;
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stdout.write(JSON.stringify({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 429',
    } }) + '\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write('x'.repeat(20_000_001));
    setImmediate(() => {
      child.exitCode = 0;
      child.stderr.end();
      child.stdout.end();
      child.emit('close', 0, null);
    });
    const result = await done;
    assert.match(result.error, /HTTP 429; worker stdout exceeded 20000000 bytes/);
    assert.equal(result.transient, true);
  });

  it('reports a failed turn, and whether it is worth another try', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [], 1);
    const result = await new WorkerExecutor({ config }).start({ task: task(), prompt: 'p', authority: 'x' }).done;
    assert.match(result.error, /^exit 1: upstream said HTTP 429/);
    assert.equal(result.transient, true);
  });

  it('does not fail a Pi turn on a model error Pi retried past, only on one it ended with', async (t) => {
    const { dir, config, task } = setup(t);
    const limited = { role: 'assistant', content: [], stopReason: 'error', errorMessage: '429: {"code":"ModelAccountTpmRateLimitExceeded"}' };
    const reported = { role: 'assistant', content: [{ type: 'text', text: '已提交报告' }], stopReason: 'stop', usage: { input: 10, output: 2 } };
    // As Pi's json mode prints an automatic retry (agent-session _prepareRetry).
    config.piBin = fakeCli(dir, 'pi', [
      { type: 'message_end', message: limited },
      { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: limited.errorMessage },
      { type: 'message_end', message: reported },
      { type: 'auto_retry_end', success: true, attempt: 1 },
      { type: 'agent_settled' },
    ]);
    const executor = new WorkerExecutor({ config });
    const recovered = await executor.start({ task: task(), prompt: 'p', authority: 'x' }).done;
    assert.equal(recovered.error, null);
    assert.equal(recovered.transient, false);
    assert.equal(recovered.text, '已提交报告');

    config.piBin = fakeCli(dir, 'pi-exhausted', [
      { type: 'message_end', message: reported },
      { type: 'message_end', message: limited },
      { type: 'auto_retry_end', success: false, attempt: 3, finalError: limited.errorMessage },
    ]);
    const exhausted = await executor.start({ task: task(), prompt: 'p', authority: 'x' }).done;
    assert.match(exhausted.error, /^429: /);
    assert.equal(exhausted.transient, true);
  });

  for (const stopReason of ['aborted', 'length']) {
    it(`does not treat a Pi retry ending with ${stopReason} as recovered`, async (t) => {
      const { dir, config, task } = setup(t);
      // Pi's JSON print mode exits zero even for these incomplete responses.
      config.piBin = fakeCli(dir, 'pi', [
        { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 429' } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'unfinished' }], stopReason } },
      ]);
      const result = await new WorkerExecutor({ config }).start({ task: task(), prompt: 'p', authority: 'x' }).done;
      assert.match(result.error, new RegExp(stopReason));
      assert.equal(result.transient, false, 'the terminal failure replaces the earlier rate limit');
    });
  }

  it('runs Codex with exec --json, resuming the thread it named on the first turn', async (t) => {
    const { dir, config, task } = setup(t);
    config.codexBin = fakeCli(dir, 'codex', [
      { type: 'thread.started', thread_id: 'th_123' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done it' } },
      { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'codex', model: 'gpt-6-astra', effort: 'high' }) });
    const first = await executor.start({ task: task({ runtime: 'codex' }), prompt: 'first', authority: 'tok' }).done;
    assert.equal(first.nativeSession, 'th_123');
    assert.equal(first.text, 'done it');
    await executor.start({ task: task({ runtime: 'codex', native_session: 'th_123', turns: 2 }), prompt: 'second', authority: 'tok' }).done;
    const [one, two] = calls(dir, 'codex');
    assert.deepEqual(one.argv.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
    assert.ok(!one.argv.includes('resume'));
    assert.match(one.argv.join(' '), /developer_instructions="## Worker/);
    assert.match(one.argv.join(' '), /## Shell\\n\\n- Search file contents with /);
    assert.doesNotMatch(one.argv.join(' '), /stopped after 5 minutes/, 'Pi\'s timeout rule is Pi\'s');
    assert.equal(one.shellDefault, null);
    assert.match(one.argv.join(' '), /mcp_servers\.personal_agent\.args=\[.*"--authority","tok"\]/);
    assert.deepEqual(two.argv.slice(-3), ['resume', 'th_123', 'second']);
    assert.ok(!one.argv.includes('--shell-tool-timeout'), 'Codex returns a long command\'s output and lets it run');
    assert.ok(two.argv.includes('gpt-6-astra'));
    // New task inputs reach the running worker through this run's own hooks.
    assert.ok(one.argv.includes('--dangerously-bypass-hook-trust'));
    for (const event of ['PostToolUse', 'Stop']) {
      assert.ok(one.argv.some((value) => value.startsWith(`hooks.${event}=[{hooks=[{type="command",command=`) && value.includes('task-input-hook.mjs')), event);
    }
  });

  it('runs TraeX as it runs Codex, with its own binary, config and home: exec --json, resume, and a fork for a task that follows', async (t) => {
    const { dir, config, task } = setup(t);
    const saved = process.env.TRAE_HOME;
    process.env.TRAE_HOME = path.join(dir, 'trae-home');
    t.after(() => { if (saved === undefined) delete process.env.TRAE_HOME; else process.env.TRAE_HOME = saved; });
    const parent = '01a1f268-2f50-78b0-b6a2-41ac7404f260';
    const rollout = path.join(process.env.TRAE_HOME, 'cli', 'sessions', '2026', '11', '19', `rollout-2026-11-19T06-04-36-${parent}.jsonl`);
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(rollout, '{}\n');
    config.traexBin = fakeCli(dir, 'traex', [
      { type: 'thread.started', thread_id: 'th_traex' },
      { type: 'item.completed', item: { type: 'agent_message', text: '做完了' } },
      { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 } },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'traex', model: 'DeepSeek-V4.1-Flash', effort: 'low' }) });
    assert.ok(executor.supports('traex'));
    const first = await executor.start({ task: task({ runtime: 'traex', turns: 0 }), prompt: 'first', authority: 'tok' }).done;
    assert.deepEqual([first.nativeSession, first.text, first.usage], ['th_traex', '做完了', { inputTokens: 10, cachedInputTokens: 8, outputTokens: 2 }]);
    await executor.start({ task: task({ runtime: 'traex', native_session: 'th_traex', turns: 1 }), prompt: 'second', authority: 'tok' }).done;
    const fork = { taskId: 't3', runtime: 'traex', sessionId: parent };
    await executor.start({ task: task({ runtime: 'traex', turns: 0 }), prompt: 'third', authority: 'tok', fork }).done;
    await executor.start({ task: task({ runtime: 'traex', turns: 0 }), prompt: 'fourth', authority: 'tok', fork: { ...fork, sessionId: 'gone' } }).done;
    const [one, two, three, four] = calls(dir, 'traex');
    assert.deepEqual(one.argv.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox']);
    assert.equal(one.argv[one.argv.indexOf('-C') + 1], task().workdir);
    assert.match(one.argv.join(' '), /developer_instructions="## Worker/);
    assert.match(one.argv.join(' '), /mcp_servers\.personal_agent\.args=\[.*"--authority","tok"\]/);
    assert.ok(one.argv.includes('--dangerously-bypass-hook-trust') && one.argv.some((arg) => /^hooks\.Stop=/.test(arg)), 'new task inputs reach it through hooks');
    assert.equal(one.argv[one.argv.indexOf('--shell-tool-timeout') + 1], '3600s', 'a command that never ends cannot hold the task');
    assert.deepEqual([one.argv[one.argv.indexOf('-m') + 1], one.argv.find((arg) => arg.startsWith('model_reasoning_effort='))], ['DeepSeek-V4.1-Flash', 'model_reasoning_effort="low"']);
    assert.deepEqual(two.argv.slice(-3), ['resume', 'th_traex', 'second']);
    assert.deepEqual(three.argv.slice(-3), ['fork', parent, 'third']);
    assert.ok(!four.argv.includes('fork'), 'no fork of a thread that is gone');
  });

  it('runs Claude Code with --print, resuming its session after the first turn', async (t) => {
    const { dir, config, task } = setup(t);
    config.claudeBin = fakeCli(dir, 'claude', [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking aloud' }] } },
      { type: 'result', result: '结果在这里', is_error: false, usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 1 } },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'claude', model: 'sonnet', effort: 'medium' }) });
    const first = await executor.start({ task: task({ runtime: 'claude' }), prompt: 'one', authority: 'tok' }).done;
    assert.equal(first.text, '结果在这里');
    await executor.start({ task: task({ runtime: 'claude', native_session: task().session_id, turns: 2 }), prompt: 'two', authority: 'tok' }).done;
    const [one, two] = calls(dir, 'claude');
    const arg = (call, flag) => call.argv[call.argv.indexOf(flag) + 1];
    assert.equal(arg(one, '--session-id'), task().session_id);
    assert.equal(arg(two, '--resume'), task().session_id);
    const mcp = JSON.parse(fs.readFileSync(arg(one, '--mcp-config'), 'utf8'));
    assert.deepEqual(mcp.mcpServers.personal_agent.args.slice(-2), ['--authority', 'tok']);
    // New task inputs reach the running worker through hooks in its settings.
    const { hooks } = JSON.parse(arg(one, '--settings'));
    assert.deepEqual(Object.keys(hooks), ['PostToolUse', 'Stop']);
    assert.match(hooks.Stop[0].hooks[0].command, /task-input-hook\.mjs"$/);
    assert.equal(hooks.Stop[0].hooks[0].type, 'command');
  });

  it('starts a fresh Claude session after an attempt without a successful session checkpoint', async (t) => {
    const { dir, config, task } = setup(t);
    config.claudeBin = fakeCli(dir, 'claude', [{ type: 'result', result: 'ok', is_error: false }]);
    await new WorkerExecutor({ config }).start({ task: task({ runtime: 'claude', turns: 2 }), prompt: 'replayed original', authority: 'tok' }).done;
    const [call] = calls(dir, 'claude');
    assert.ok(!call.argv.includes('--resume'));
    assert.equal(call.argv[call.argv.indexOf('--session-id') + 1], task().session_id);
    assert.equal(call.argv.at(-1), 'replayed original');
  });

  it('runs agy in print mode from a config home of its own, resuming the conversation it named on the first turn', async (t) => {
    const { dir, config, task } = setup(t);
    const gemini = agyHome(t, dir);
    // The owner's agy: a server of theirs, OpenViking's, and a rule by the name the worker's policy takes.
    fs.mkdirSync(path.join(gemini, 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(gemini, 'config', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(gemini, 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { sitedrop: { command: 'sitedrop' }, openviking: { command: 'ov', args: ['mcp'] } } }));
    const ownerRule = path.join(gemini, 'config', 'rules', 'superagent-worker-1.md');
    fs.writeFileSync(ownerRule, 'the owner\'s own rule');
    config.agyBin = fakeCli(dir, 'agy', AGY_TURN);
    let model = 'gemini-4-hydrogen-low';
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'agy', model, effort: 'high' }) });
    assert.ok(executor.supports('agy'));
    const first = await executor.start({ task: task({ runtime: 'agy', turns: 0 }), prompt: '[task t1] 查一下', authority: 'tok' }).done;
    assert.deepEqual(first, {
      text: 'The codeword is **MANGO**.\n\nThe command printed:\n```\nhello-probe\n```',
      usage: { inputTokens: 13354, cachedInputTokens: 9026, outputTokens: 186 }, error: null, nativeSession: CONVERSATION, transient: false,
    });
    const home = path.join(config.dataDir, 'workers', 't1', 'gemini');
    const [one] = calls(dir, 'agy');
    assert.deepEqual(one.argv, [`--gemini_dir=${home}`, '--output-format', 'stream-json', '--dangerously-skip-permissions',
      '--model', 'gemini-4-hydrogen-low', '-p', '[task t1] 查一下'], 'no effort apart from the model id');
    assert.equal(one.authority, 'tok');
    const mcpConfig = path.join(home, 'config', 'mcp_config.json');
    const { mcpServers } = JSON.parse(fs.readFileSync(mcpConfig, 'utf8'));
    assert.deepEqual(Object.keys(mcpServers), ['sitedrop', 'superagent_worker'], 'the owner\'s servers but OpenViking\'s, and this turn\'s tools, not by the router\'s name');
    assert.deepEqual(mcpServers.superagent_worker.args.slice(-2), ['--authority', 'tok']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(mcpConfig).mode & 0o777, 0o600, 'it carries the turn\'s authority');
    const rule = path.join(home, 'config', 'rules', 'superagent-worker-1.md');
    assert.equal(fs.lstatSync(rule).isSymbolicLink(), false);
    assert.match(fs.readFileSync(rule, 'utf8'), /^---\ntrigger: always_on\n---\n\n## Worker\n\nYou are a worker for Vika\./);
    assert.equal(fs.readFileSync(ownerRule, 'utf8'), 'the owner\'s own rule', 'the policy replaced the link to it, not the owner\'s file');

    model = null;
    await executor.start({ task: task({ runtime: 'agy', native_session: CONVERSATION, turns: 1 }), prompt: 'second', authority: 'tok2' }).done;
    const [, two] = calls(dir, 'agy');
    assert.deepEqual(two.argv, [`--gemini_dir=${home}`, '--output-format', 'stream-json', '--dangerously-skip-permissions',
      '--conversation', CONVERSATION, '-p', 'second'], 'no --model when none is set');
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpConfig, 'utf8')).mcpServers.superagent_worker.args.slice(-2), ['--authority', 'tok2'], 'built again for each turn');
  });

  it('gives agy the worker policy in rules below its 24 KB limit, in order and whole', async (t) => {
    const { dir, config, task } = setup(t);
    agyHome(t, dir);
    config.agyBin = fakeCli(dir, 'agy', AGY_TURN);
    // The most of the owner's and the requester's preferences a turn reads, in Chinese.
    const zh = (chars) => '回复用中文，先给结论再给细节。'.repeat(chars / 15);
    const executor = new WorkerExecutor({ config, preferences: async () => ({ owner: `## 回复\n${zh(3000)}`, requester: `## 语气\n${zh(1500)}` }) });
    await executor.start({ task: task({ runtime: 'agy', turns: 0 }), prompt: 'p', authority: 'x' }).done;
    const scratch = path.join(config.dataDir, 'workers', 't1');
    const rules = path.join(scratch, 'gemini', 'config', 'rules');
    const names = fs.readdirSync(rules).sort();
    assert.deepEqual(names, ['superagent-worker-1.md', 'superagent-worker-2.md']);
    const front = '---\ntrigger: always_on\n---\n\n';
    const parts = names.map((name) => fs.readFileSync(path.join(rules, name), 'utf8'));
    for (const part of parts) {
      assert.ok(Buffer.byteLength(part) < 24_000, `${Buffer.byteLength(part)} bytes`);
      assert.ok(part.startsWith(`${front}## `));
    }
    const policy = fs.readFileSync(path.join(scratch, 'worker-policy.md'), 'utf8');
    assert.ok(Buffer.byteLength(policy) > 24_000);
    assert.equal(parts.map((part) => part.slice(front.length, -1)).join('\n'), policy);
  });

  it('says when the conversation an agy turn resumed is gone, and fails a turn its agent loop ended in error', async (t) => {
    const { dir, config, task } = setup(t);
    agyHome(t, dir);
    const gone = '00000000-1111-2222-3333-444444444441';
    // What agy printed for --conversation with an id it does not have.
    const result = { event: 'result', result: { conversation_id: gone, status: 'ERROR', response: '', error: `conversation "${gone}" not found`,
      duration_seconds: 0.000064959, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      finished_reason: 'error' } };
    config.agyBin = installNodeCommand(dir, 'agy', {
      commonjs: true,
      body: `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${JSON.stringify(result)}\n`)});\nprocess.stderr.write(${JSON.stringify(`error: conversation "${gone}" not found\n`)});\nprocess.exit(1);\n`,
    });
    const executor = new WorkerExecutor({ config });
    const lost = await executor.start({ task: task({ runtime: 'agy', native_session: gone, turns: 2 }), prompt: 'p', authority: 'x' }).done;
    assert.deepEqual([lost.error, lost.sessionLost, lost.nativeSession], [`conversation "${gone}" not found`, true, null]);

    config.agyBin = fakeCli(dir, 'agy-terminated', [AGY_TURN[0],
      { event: 'result', result: { conversation_id: CONVERSATION, status: 'SUCCESS', response: '我先看看。\n⚠ Agent execution terminated due to error.' } }]);
    const terminated = await executor.start({ task: task({ runtime: 'agy', native_session: CONVERSATION, turns: 2 }), prompt: 'p', authority: 'x' }).done;
    assert.deepEqual([terminated.error, terminated.sessionLost], ['agy agent execution terminated due to error', undefined]);
  });

  it('runs only on the runtimes it knows, and a stopped turn ends as stopped', async (t) => {
    const { dir, config, task } = setup(t);
    const executor = new WorkerExecutor({ config });
    assert.deepEqual(['pi', 'omp', 'codex', 'claude', 'agy', 'durable', 'opencode', 'volc'].map((id) => executor.supports(id)),
      [true, true, true, true, true, false, false, false]);
    assert.throws(() => executor.start({ task: task({ runtime: 'durable' }), prompt: 'p', authority: 'x' }), /workers do not run on durable/);
    const slow = installNodeCommand(dir, 'slow-pi', { commonjs: true, body: '#!/usr/bin/env node\nsetTimeout(() => {}, 60_000);\n' });
    config.piBin = slow;
    const handle = executor.start({ task: task(), prompt: 'p', authority: 'x' });
    setTimeout(() => handle.stop(), 300);
    assert.equal((await handle.done).error, 'stopped');
  });
});
