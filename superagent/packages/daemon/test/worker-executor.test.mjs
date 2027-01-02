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
import { artifactHint } from '../src/file-kit/artifact-command.mjs';
import { PI_MCP_EXTENSION } from '../src/pi-runtime.mjs';
import { rolePresetText, assembleWorkerPolicy, workerPreferencesContext } from '../src/conversation-policy.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { installNodeCommand } from './fake-executable.mjs';
import { fakeTraex } from './helpers/fake-traex.mjs';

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

const turnInput = (prompt, preferences = null) => `${prompt}\n\n${workerPreferencesContext(preferences)}`;

const calls = (dir, name) => fs.readFileSync(path.join(dir, `${name}.calls`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

function cachePolicy(config, id, runtime) {
  const file = path.join(config.dataDir, 'workers', id, 'worker-policy.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, assembleWorkerPolicy(config, { runtime }));
}

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-exec-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(dir, 'pi-agent');
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const config = {
    dataDir: path.join(dir, 'data'), workspace: path.join(dir, 'workspace'), sendTimeoutMs: 30_000,
    actionSocketPath: localSocketPath(path.join(dir, 'data')), actionMcpPath: '/core/actions/mcp.mjs',
    agentName: 'Vika', profile: 'test-profile',
  };
  const task = (fields = {}) => {
    const current = { id: 't1', runtime: 'pi', session_id: '6d0f2a51-0000-4000-8000-000000000001', native_session: null,
      workdir: path.join(dir, 'workspace', 'tasks', 't1'), turns: 1, ...fields };
    // A resumed fixture uses the current policy unless a test removes or
    // overwrites its cache to model a legacy or changed native session.
    if (current.native_session && !fs.existsSync(path.join(config.dataDir, 'workers', current.id, 'worker-policy.md'))) {
      cachePolicy(config, current.id, current.runtime);
    }
    return current;
  };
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
  it('passes discovered Skills in the worker user input, not the system policy', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      { type: 'agent_settled' },
    ]);
    const asked = [];
    const executor = new WorkerExecutor({
      config,
      skills: async (_task, query) => {
        asked.push(query);
        return '<openviking_skills>\n- test-skill: test viking://~/skills/test-skill/SKILL.md\n</openviking_skills>';
      },
    });
    // Pushed with the brief that starts the work, searched by what it asks.
    await executor.start({ task: task(), prompt: 'Use the report workflow', skillQuery: 'Quarterly report\nwrite it', authority: 'x' }).done;
    const argv = calls(dir, 'pi')[0].argv;
    assert.match(argv.at(-1), /Use the report workflow[\s\S]*<openviking_skills>\n- test-skill: test viking:\/\/~\/skills\/test-skill\/SKILL\.md\n<\/openviking_skills>$/);
    assert.deepEqual(asked, ['Quarterly report\nwrite it']);
    const policy = fs.readFileSync(path.join(config.dataDir, 'workers', 't1', 'worker-policy.md'), 'utf8');
    assert.doesNotMatch(policy, /test-skill: test/);
    assert.match(policy, /openviking_download/);
    // A turn without a query (one that goes on with a round) pushes nothing.
    await executor.start({ task: task(), prompt: 'Continue your task.', authority: 'x' }).done;
    assert.doesNotMatch(calls(dir, 'pi')[1].argv.at(-1), /openviking_skills/);
    assert.equal(asked.length, 1);
  });

  it('drops only the optional File hint when Windows rejects a full resume command', { skip: process.platform !== 'win32' }, async (t) => {
    const { config, task } = setup(t);
    config.codexBin = 'fake-codex';
    const resumed = task({ runtime: 'codex', native_session: 'th_file', turns: 2, model: 'model', effort: 'high' });
    const prompt = 'Update "记录.xlsx" ' + 'a'.repeat(8400);
    const base = turnInput(prompt) + '\n\nchosen skills';
    const attempts = [];
    const spawn = (command, args, options) => {
      attempts.push({ command, args, options });
      if (attempts.length === 1) throw Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG', syscall: 'spawn' });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.stdout.end(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n');
        child.emit('close', 0, null);
      });
      return child;
    };
    const executor = new WorkerExecutor({ config, spawn, skills: async () => 'chosen skills' });
    const result = await executor.start({ task: resumed, prompt, skillQuery: 'query', authority: 'mock' }).done;
    assert.equal(result.text, 'ok');
    assert.equal(attempts.length, 2);
    const [first, second] = attempts;
    assert.deepEqual(first.args.slice(-3), ['resume', 'th_file', base + '\n\n' + artifactHint(prompt)]);
    assert.deepEqual(second, { ...first, args: [...first.args.slice(0, -1), base] });
    assert.equal(second.options.env.PERSONAL_AGENT_AUTHORITY, 'mock');
  });

  it('does not retry unrelated failures or truncate an oversized unhinted turn', async (t) => {
    const { config, task } = setup(t);
    config.codexBin = 'fake-codex';
    for (const [prompt, code] of [['Report.xlsx', 'EACCES'], ['Continue', 'ENAMETOOLONG'], ['Report.xlsx', 'ENAMETOOLONG']]) {
      const attempts = [];
      const spawn = (_, args) => {
        attempts.push(args.at(-1));
        throw Object.assign(new Error(code), { code, syscall: 'spawn' });
      };
      const executor = new WorkerExecutor({ config, spawn });
      await assert.rejects(executor.start({ task: task({ runtime: 'codex' }), prompt, authority: 'mock' }).done, { code });
      const base = turnInput(prompt);
      const expected = [[base, artifactHint(prompt)].filter(Boolean).join('\n\n')];
      if (process.platform === 'win32' && code === 'ENAMETOOLONG' && artifactHint(prompt)) expected.push(base);
      assert.deepEqual(attempts, expected);
    }
  });

  it('never relaunches a returned child on an asynchronous command length error', async (t) => {
    const { config, task } = setup(t);
    config.codexBin = 'fake-codex';
    let launches = 0;
    const spawn = (_, args) => {
      launches++;
      assert.match(args.at(-1), /artifacts\.mjs/);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => child.emit('error', Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG', syscall: 'spawn' })));
      return child;
    };
    const executor = new WorkerExecutor({ config, spawn });
    const result = await executor.start({ task: task({ runtime: 'codex' }), prompt: 'Report.xlsx', authority: 'mock' }).done;
    assert.match(result.error, /ENAMETOOLONG/);
    assert.equal(launches, 1);
  });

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
    config.soulText = rolePresetText('colleague');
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
    assert.equal(call.argv.at(-1), turnInput('[task t1] 查一下'));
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
    assert.match(policy, /\n## Shell execution[\s\S]*- Search file contents with .*rg.* rather than `grep -r`/);
    assert.match(policy, /A shell command without a `timeout` of its own is stopped after 5 minutes, and none runs longer than 60/);
  });

  it('applies only the selected role and skills, invalidating incompatible resumes and forks', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [{ type: 'agent_settled' }]);
    config.workerProfiles = [
      { id: 'dev', description: 'Implementation', instructions: 'Private developer role' },
      { id: 'data', description: 'Analyze data', instructions: 'Check denominators.', skills: ['/local/data/SKILL.md'] },
    ];
    const executor = new WorkerExecutor({ config });
    const run = (fields, fork) => executor.start({ task: task(fields), prompt: 'Do work', authority: 'token', fork }).done;
    const sessionId = 'aaaaaaaa-0000-4000-8000-000000000003';
    cachePolicy(config, 't3', 'pi');
    fs.writeFileSync(path.join(config.dataDir, 'workers', 't3', `2026-11-16T09-00-00-000Z_${sessionId}.jsonl`), '{}\n');
    await run({ worker_profile: 'data' }, { taskId: 't3', runtime: 'pi', sessionId });
    assert.ok(!calls(dir, 'pi')[0].argv.includes('--fork'));
    const policy = fs.readFileSync(path.join(config.dataDir, 'workers/t1/worker-policy.md'), 'utf8');
    assert.match(policy, /Worker profile: data/);
    assert.ok(policy.includes('Check denominators.') && policy.includes('/local/data/SKILL.md'));
    assert.doesNotMatch(policy, /Private developer role/);
    assert.ok(policy.includes('task_report'));
    config.workerProfiles[1].instructions = 'New instructions';
    const changed = await run({ worker_profile: 'data', native_session: 'existing' });
    assert.equal(changed.policyChanged, true);
    assert.match((await run({ worker_profile: 'removed' })).error, /no longer configured/);
    // Still configured, but left out at startup for a file it cannot read.
    config.unavailableWorkerProfiles = [{ id: 'sql', reason: 'missing skill sql-review' }];
    assert.equal((await run({ worker_profile: 'sql' })).error,
      'Worker profile sql cannot be used here: missing skill sql-review. Restore the file and restart, or start a new task.');
    assert.equal(calls(dir, 'pi').length, 1);
  });

  it('keeps Soul out of Worker and rebuilds a native session when the fixed local policy changes', async (t) => {
    const { dir, config, task } = setup(t);
    config.promptDir = path.join(dir, 'agent');
    fs.cpSync(path.resolve(import.meta.dirname, '../agent'), config.promptDir, { recursive: true });
    config.piBin = fakeCli(dir, 'pi', [{ type: 'agent_settled' }]);
    config.soulText = 'SOUL_SENTINEL_FIRST';
    config.soulUri = '/unreadable/SOUL.md';
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'pi', model: null, effort: null }) });
    const firstTask = task();
    await executor.start({ task: firstTask, prompt: 'Work', authority: 'worker-token' }).done;
    const file = path.join(config.dataDir, 'workers', 't1', 'worker-policy.md');
    const fixed = fs.readFileSync(file, 'utf8');
    config.soulText = 'SOUL_SENTINEL_SECOND';
    await executor.start({ task: task({ native_session: firstTask.session_id, turns: 2 }), prompt: 'Continue', authority: 'worker-token' }).done;
    assert.equal(fs.readFileSync(file, 'utf8'), fixed);
    fs.appendFileSync(path.join(config.promptDir, 'worker.md'), '\nLOCAL_POLICY_REVISION\n');
    const changed = await executor.start({ task: task({ native_session: firstTask.session_id, turns: 3 }), prompt: 'Continue', authority: 'worker-token' }).done;
    assert.equal(changed.sessionLost, true);
    assert.equal(changed.policyChanged, true);
    assert.equal(calls(dir, 'pi').length, 2, 'never resumes the stale policy');
    await executor.start({ task: task({ turns: 4 }), prompt: 'Rebuilt task context', authority: 'worker-token' }).done;
    assert.match(fs.readFileSync(file, 'utf8'), /LOCAL_POLICY_REVISION/);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /SOUL_SENTINEL|## Role/);
  });

  it('does not resume a legacy session with no cached fixed policy', async (t) => {
    const { config, task } = setup(t);
    const current = task({ native_session: 'legacy-session' });
    fs.rmSync(path.join(config.dataDir, 'workers', 't1', 'worker-policy.md'));
    const executor = new WorkerExecutor({ config, spawn: () => { throw new Error('must not launch a stale session'); } });
    const result = await executor.start({ task: current, prompt: 'Continue', authority: 'token' }).done;
    assert.equal(result.sessionLost, true);
    assert.equal(result.policyChanged, true);
  });

  it('refreshes preferences in each turn input while reusing the unchanged fixed policy and native session', async (t) => {
    const { dir, config, task } = setup(t);
    config.piBin = fakeCli(dir, 'pi', [{ type: 'agent_settled' }]);
    const asked = [];
    let preferences = { owner: '## 例子\n- 举例', requester: '## 称呼\n- 叫我老刘' };
    const executor = new WorkerExecutor({ config, preferences: async (current) => {
      asked.push(current.id); if (preferences instanceof Error) throw preferences; return preferences;
    } });
    const firstTask = task();
    await executor.start({ task: firstTask, prompt: 'Explain BM25', authority: 'worker-token' }).done;
    const file = path.join(config.dataDir, 'workers', 't1', 'worker-policy.md');
    const fixed = fs.readFileSync(file, 'utf8');
    assert.match(calls(dir, 'pi')[0].argv.at(-1), /Explain BM25[\s\S]*## Standing preferences[\s\S]*叫我老刘/);
    preferences = { owner: '## 例子\n- 例子要能跑', requester: null };
    await executor.start({ task: task({ native_session: firstTask.session_id, turns: 2 }), prompt: 'Continue', authority: 'worker-token' }).done;
    const second = calls(dir, 'pi')[1].argv.at(-1);
    assert.match(second, /例子要能跑/); assert.doesNotMatch(second, /叫我老刘|who="requester"/);
    preferences = new Error('OpenViking down');
    await executor.start({ task: task({ native_session: firstTask.session_id, turns: 3 }), prompt: 'Continue', authority: 'worker-token' }).done;
    assert.match(calls(dir, 'pi')[2].argv.at(-1), /No owner preferences were supplied for this turn/);
    assert.equal(fs.readFileSync(file, 'utf8'), fixed);
    assert.doesNotMatch(fixed, /## Standing preferences/);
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
    cachePolicy(config, 't3', 'pi');
    const fork = { taskId: 't3', runtime: 'pi', sessionId: 'aaaaaaaa-0000-4000-8000-000000000003' };
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork }).done;
    await executor.start({ task: task({ native_session: '6d0f2a51-0000-4000-8000-000000000001', turns: 2 }), prompt: 'p', authority: 'x', fork }).done;
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork: { ...fork, sessionId: 'missing' } }).done;
    fs.writeFileSync(parentFile, Buffer.alloc(FORK_MAX_BYTES + 1));
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork }).done;
    fs.writeFileSync(parentFile, '{}\n');
    fs.rmSync(path.join(parentDir, 'worker-policy.md'));
    await executor.start({ task: task(), prompt: 'p', authority: 'x', fork }).done;
    const forks = calls(dir, 'pi').map((call) => (call.argv.includes('--fork') ? call.argv[call.argv.indexOf('--fork') + 1] : null));
    assert.deepEqual(forks, [parentFile, null, null, null, null], 'first turn only, and only a session that is there and not too large');
    const [first] = calls(dir, 'pi');
    assert.equal(first.argv[first.argv.indexOf('--session-id') + 1], '6d0f2a51-0000-4000-8000-000000000001', 'under the new task\'s own id');
  });

  it('says whether a task\'s last session can go on into a new round, on every runtime: kept, deleted or too large', (t) => {
    const { dir, config, task } = setup(t);
    const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, TRAE_HOME: process.env.TRAE_HOME, HOME: process.env.HOME };
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude-home');
    process.env.CODEX_HOME = path.join(dir, 'codex-home');
    process.env.TRAE_HOME = path.join(dir, 'trae-home');
    process.env.HOME = path.join(dir, 'home');
    t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    const executor = new WorkerExecutor({ config });
    const id = 'bbbbbbbb-0000-4000-8000-000000000001';
    const files = {
      pi: path.join(config.dataDir, 'workers', 't1', `2026-11-18T10-00-00-000Z_${id}.jsonl`),
      claude: path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-srv-workspace-tasks-t1', `${id}.jsonl`),
      codex: path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '18', `rollout-2026-11-18T10-00-00-${id}.jsonl`),
      traex: path.join(process.env.TRAE_HOME, 'cli', 'sessions', '2026', '11', '18', `rollout-2026-11-18T10-00-00-${id}.jsonl`),
      agy: path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'),
    };
    for (const [runtime, file] of Object.entries(files)) {
      const current = task({ runtime, native_session: id, turns: 1 });
      assert.equal(executor.sessionState(current), 'deleted', `${runtime}: no file`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"session"}\n');
      assert.equal(executor.sessionState(current), 'kept', runtime);
      assert.equal(executor.sessionState(current, { maxBytes: 4 }), 'large', runtime);
    }
    assert.equal(executor.transcriptFile('agy', 't1', id), fs.realpathSync(files.agy), 'what a handover from agy names');
    assert.equal(executor.sessionState(task({ runtime: 'claude', native_session: null })), 'kept', 'no checkpoint: nothing to judge');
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
      cachePolicy(config, 't3', runtime);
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

  it('keeps the owner\'s own plugins in a Codex or TraeX worker, and leaves only OpenViking\'s out', async (t) => {
    const { dir, config, task } = setup(t);
    for (const [runtime, variable, file] of [['codex', 'CODEX_HOME', 'config.toml'], ['traex', 'TRAE_HOME', 'traecli.toml']]) {
      const saved = process.env[variable];
      t.after(() => { if (saved === undefined) delete process.env[variable]; else process.env[variable] = saved; });
      process.env[variable] = path.join(dir, `${runtime}-home`);
      fs.mkdirSync(process.env[variable], { recursive: true });
      fs.writeFileSync(path.join(process.env[variable], file), [
        '[plugins."computer-use@openai-bundled"]', 'enabled = true',
        '[plugins."openviking-memory@openviking-plugins-local"]', 'enabled = true',
        '[mcp_servers.docs]', 'command = "docs-mcp"', '',
      ].join('\n'));
      config[`${runtime}Bin`] = fakeCli(dir, runtime, [
        { type: 'thread.started', thread_id: 'th_plugins' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      ]);
      const executor = new WorkerExecutor({ config, settings: () => ({ runtime, model: 'gpt-6-astra', effort: 'low' }) });
      await executor.start({ task: task({ runtime, turns: 0 }), prompt: 'open the calculator', authority: 'tok' }).done;
      const { argv } = calls(dir, runtime).find((call) => call.argv[0] === 'exec');
      const overrides = argv.filter((_, index) => argv[index - 1] === '-c');
      // Every switch that can take a plugin, connector or MCP server away.
      assert.deepEqual(overrides.filter((value) => /^(features|plugins|mcp_servers)\./.test(value) && !value.startsWith('mcp_servers.personal_agent.')), [
        'features.tool_suggest=false',
        'plugins.openviking-memory@openviking.enabled=false',
        'plugins.openviking-memory@openviking-plugins-local.enabled=false',
        'features.memories=false',
      ], runtime);
    }
  });

  it('runs Codex with exec --json, resuming the thread it named on the first turn', async (t) => {
    const { dir, config, task } = setup(t);
    config.soulText = rolePresetText('colleague');
    config.codexBin = fakeCli(dir, 'codex', [
      { type: 'thread.started', thread_id: 'th_123' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done it' } },
      { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
    ]);
    const sessions = [];
    const liveSessions = [];
    const onSession = (id) => liveSessions.push(id);
    const executor = new WorkerExecutor({
      config, settings: () => ({ runtime: 'codex', model: 'gpt-6-astra', effort: 'high' }),
      onAgentSession: (runtime, sessionId) => sessions.push([runtime, sessionId]),
    });
    const first = await executor.start({ task: task({ runtime: 'codex' }), prompt: 'first', authority: 'tok', onSession }).done;
    assert.equal(first.nativeSession, 'th_123');
    assert.equal(first.text, 'done it');
    await executor.start({ task: task({ runtime: 'codex', native_session: 'th_123', turns: 2 }), prompt: 'second', authority: 'tok', onSession }).done;
    assert.deepEqual(sessions, [['codex', 'th_123'], ['codex', 'th_123']]);
    assert.deepEqual(liveSessions, ['th_123']);
    const [one, two] = calls(dir, 'codex');
    assert.deepEqual(one.argv.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
    assert.ok(!one.argv.includes('resume'));
    assert.match(one.argv.join(' '), /developer_instructions="## Worker/);
    assert.match(one.argv.join(' '), /## Shell execution[\s\S]*- Search file contents with /);
    assert.doesNotMatch(one.argv.join(' '), /stopped after 5 minutes/, 'Pi\'s timeout rule is Pi\'s');
    assert.equal(one.shellDefault, null);
    assert.match(one.argv.join(' '), /mcp_servers\.personal_agent\.args=\[.*"--authority","tok"\]/);
    assert.deepEqual(two.argv.slice(-3), ['resume', 'th_123', turnInput('second')]);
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
    cachePolicy(config, 't3', 'traex');
    const fork = { taskId: 't3', runtime: 'traex', sessionId: parent };
    await executor.start({ task: task({ runtime: 'traex', turns: 0 }), prompt: 'third', authority: 'tok', fork }).done;
    await executor.start({ task: task({ runtime: 'traex', turns: 0 }), prompt: 'fourth', authority: 'tok', fork: { ...fork, sessionId: 'gone' } }).done;
    // This CLI answers no model/list, so its config names the provider.
    const [one, two, three, four] = calls(dir, 'traex').filter((call) => call.argv[0] === 'exec');
    assert.ok(!one.argv.some((arg) => arg.startsWith('model_provider=')));
    assert.deepEqual(one.argv.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox']);
    assert.equal(one.argv[one.argv.indexOf('-C') + 1], task().workdir);
    assert.match(one.argv.join(' '), /developer_instructions="## Worker/);
    assert.match(one.argv.join(' '), /mcp_servers\.personal_agent\.args=\[.*"--authority","tok"\]/);
    assert.ok(one.argv.includes('--dangerously-bypass-hook-trust') && one.argv.some((arg) => /^hooks\.Stop=/.test(arg)), 'new task inputs reach it through hooks');
    assert.equal(one.argv[one.argv.indexOf('--shell-tool-timeout') + 1], '3600s', 'a command that never ends cannot hold the task');
    assert.deepEqual([one.argv[one.argv.indexOf('-m') + 1], one.argv.find((arg) => arg.startsWith('model_reasoning_effort='))], ['DeepSeek-V4.1-Flash', 'model_reasoning_effort="low"']);
    assert.deepEqual(two.argv.slice(-3), ['resume', 'th_traex', turnInput('second')]);
    assert.deepEqual(three.argv.slice(-3), ['fork', parent, turnInput('third')]);
    assert.ok(!four.argv.includes('fork'), 'no fork of a thread that is gone');
  });

  it('runs a TraeX model on the provider model/list names for it', async (t) => {
    const { dir, config, task } = setup(t);
    config.traexBin = fakeTraex(dir, [
      { id: 'my-model', model: 'vendor/my-model-2026', modelProviderId: 'custom.my-model' },
      { id: 'Doubao-Seed-2.1-Turbo', model: 'Seed-2.1-Turbo', modelProviderId: 'trae' },
    ]);
    const executor = new WorkerExecutor({ config });
    const providerFor = async (fields) => {
      await executor.start({ task: task({ runtime: 'traex', turns: 0, effort: 'low', ...fields }), prompt: 'p', authority: 'tok' }).done;
      return calls(dir, 'traex').at(-1).argv.find((arg) => arg.startsWith('model_provider=')) ?? null;
    };
    assert.equal(await providerFor({ model: 'my-model' }), 'model_provider="custom.my-model"');
    assert.equal(await providerFor({ model: 'Seed-2.1-Turbo' }), 'model_provider="trae"');
    assert.equal(await providerFor({ model: '' }), null, 'TraeX\'s own default keeps its own provider');
    assert.equal(await providerFor({ model: 'unknown' }), null);
  });

  it('runs Claude Code with --print, resuming its session after the first turn', async (t) => {
    const { dir, config, task } = setup(t);
    config.claudeBin = fakeCli(dir, 'claude', [
      { type: 'assistant', message: { id: 'msg_test', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'thinking aloud' }] } },
      { type: 'result', result: '结果在这里', is_error: false,
        usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 } },
    ]);
    const usage = [];
    const sessions = [];
    const executor = new WorkerExecutor({
      config, settings: () => ({ runtime: 'claude', model: 'sonnet', effort: 'medium' }),
      onAgentSession: (runtime, id) => sessions.push([runtime, id]),
      onAgentUsage: (runtime, sample) => usage.push([runtime, sample]),
    });
    const first = await executor.start({ task: task({ runtime: 'claude' }), prompt: 'one', authority: 'tok' }).done;
    assert.equal(first.text, '结果在这里');
    assert.deepEqual(first.usage, { inputTokens: 12, cachedInputTokens: 3, outputTokens: 1 });
    await executor.start({ task: task({ runtime: 'claude', native_session: task().session_id, turns: 2 }), prompt: 'two', authority: 'tok' }).done;
    const sample = { requests: 1, input: 12, cachedInput: 3, output: 1, model: 'claude-sonnet-5-5', partial: false };
    assert.deepEqual(usage, [['claude', sample], ['claude', sample]]);
    assert.deepEqual(sessions, [['claude', task().session_id], ['claude', task().session_id]]);
    // Usage is only observed: a failing collector cannot change or hold the turn.
    const failing = new WorkerExecutor({
      config, settings: () => ({ runtime: 'claude', model: 'sonnet', effort: 'medium' }),
      onAgentUsage: () => { throw new Error('collector failed'); },
    });
    const observed = await failing.start({ task: task({ runtime: 'claude' }), prompt: 'three', authority: 'tok' }).done;
    assert.equal(observed.text, '结果在这里');
    assert.equal(observed.error, null);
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
    assert.equal(call.argv.at(-1), turnInput('replayed original'));
  });

  it('runs Qoder with --print, resuming its own session after the first turn, isolated to this turn\'s tools', async (t) => {
    const { dir, config, task } = setup(t);
    config.qoderMcpConfig = path.join(dir, 'router-only-do-not-read.json');
    config.qoderBin = fakeCli(dir, 'qoderclicn', [
      { type: 'system', subtype: 'init', session_id: task().session_id, mcp_servers: [{ name: 'personal_agent', status: 'connected' }], plugins: [] },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking aloud' }] } },
      { type: 'result', subtype: 'success', result: '结果是 A', is_error: false,
        usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 1 } },
    ]);
    const executor = new WorkerExecutor({ config, settings: () => ({ runtime: 'qoder', model: 'auto', effort: null }) });
    assert.ok(executor.supports('qoder'));
    const first = await executor.start({ task: task({ runtime: 'qoder', turns: 0 }), prompt: 'one', authority: 'tok' }).done;
    assert.deepEqual(first, {
      text: '结果是 A', usage: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 1 },
      error: null, nativeSession: task().session_id, transient: false,
    });
    // A fork never applies: the CLI resumes only a session of the current
    // working directory, and another task's session is not there.
    await executor.start({ task: task({ runtime: 'qoder', turns: 0 }), prompt: 'fresh', authority: 'tok',
      fork: { taskId: 't3', runtime: 'qoder', sessionId: 'parent' } }).done;
    await executor.start({ task: task({ runtime: 'qoder', native_session: task().session_id, turns: 1 }), prompt: 'two', authority: 'tok' }).done;
    const [one, fresh, two] = calls(dir, 'qoderclicn');
    const arg = (call, flag) => call.argv[call.argv.indexOf(flag) + 1];
    assert.deepEqual(one.argv.slice(0, 3), ['--print', '--output-format', 'stream-json']);
    assert.ok(one.argv.includes('--dangerously-skip-permissions'));
    assert.equal(arg(one, '--disallowed-tools'), 'AskUserQuestion');
    assert.equal(arg(one, '--setting-sources'), '', 'no owner plugin, skill or MCP server');
    assert.ok(one.argv.includes('--strict-mcp-config'), 'only the server this turn configures');
    assert.ok(one.argv.includes('--disable-builtin-skills'));
    assert.equal(arg(one, '--session-id'), task().session_id);
    assert.equal(arg(one, '--model'), 'auto');
    const mcp = JSON.parse(fs.readFileSync(arg(one, '--mcp-config'), 'utf8'));
    assert.deepEqual(Object.keys(mcp.mcpServers), ['personal_agent']);
    assert.deepEqual(mcp.mcpServers.personal_agent.args.slice(-2), ['--authority', 'tok']);
    assert.match(fs.readFileSync(arg(one, '--append-system-prompt-file'), 'utf8'), /^## Worker\n\nYou are a worker for Vika\./);
    assert.equal(one.cwd, task().workdir);
    assert.equal(one.authority, 'tok');
    assert.equal(arg(fresh, '--session-id'), task().session_id);
    assert.ok(!fresh.argv.includes('--resume'), 'no fork of a session another task\'s directory keeps');
    assert.equal(arg(two, '--resume'), task().session_id);
    assert.ok(!two.argv.includes('--session-id'), 'the session keeps the id its first turn was given');
  });

  it('keeps a Global Qoder worker on the Global CLI and config home', async (t) => {
    const { dir, config, task } = setup(t);
    config.qoderSite = 'global';
    config.qoderConfigDir = path.join(dir, 'global-config');
    const saved = Object.fromEntries(['PATH', 'QODERCLI_PATH', 'NODE_OPTIONS', 'QODER_PERSONAL_ACCESS_TOKEN',
      'QODERCN_PERSONAL_ACCESS_TOKEN'].map(key => [key, process.env[key]]));
    process.env.PATH = dir; // No CLI installed: exercise the launch fallback.
    delete process.env.QODERCLI_PATH;
    delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
    process.env.QODERCN_PERSONAL_ACCESS_TOKEN = 'test-fallback-token';
    process.env.NODE_OPTIONS = '--require /host-only-module.cjs';
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    let launched;
    const spawn = (command, args, options) => {
      launched = { command, args, env: options.env };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.stdout.end(JSON.stringify({ type: 'result', result: 'ok', is_error: false }) + '\n');
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    };
    const result = await new WorkerExecutor({ config, spawn }).start({
      task: task({ runtime: 'qoder' }), prompt: 'p', authority: 'tok',
    }).done;
    assert.equal(result.error, null);
    assert.equal(launched.command, 'qodercli');
    assert.equal(launched.env.QODER_CONFIG_DIR, config.qoderConfigDir);
    assert.equal(launched.env.QODER_PERSONAL_ACCESS_TOKEN, 'test-fallback-token');
    assert.equal(launched.env.NODE_OPTIONS, undefined);
  });

  it('finds Qoder task transcripts in the selected home for resume and handover', (t) => {
    const { dir, config, task } = setup(t);
    config.qoderSite = 'global';
    config.qoderConfigDir = path.join(dir, 'global-config');
    const file = path.join(config.qoderConfigDir, 'projects', 'encoded-task-dir', `${task().session_id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const executor = new WorkerExecutor({ config });
    const mine = task({ runtime: 'qoder', native_session: task().session_id });
    assert.equal(executor.transcriptFile('qoder', mine.id, mine.native_session), fs.realpathSync(file));
    assert.equal(executor.sessionState(mine), 'kept');
    assert.equal(executor.sessionState(mine, { maxBytes: 1 }), 'large');
    fs.unlinkSync(file);
    assert.equal(executor.sessionState(mine), 'deleted');
    assert.equal(executor.transcriptFile('qoder', mine.id, mine.native_session), null);
  });

  it('reports Qoder missing sessions, structured outages and incomplete or failed results', async (t) => {
    const { dir, config, task } = setup(t);
    const executor = new WorkerExecutor({ config });
    config.qoderBin = fakeCli(dir, 'qoder-lost', [
      { type: 'result', subtype: 'error_during_execution', result: 'No conversation found with session ID abc' },
    ]);
    const lost = await executor.start({ task: task({ runtime: 'qoder', native_session: 'abc' }), prompt: 'p', authority: 'tok' }).done;
    assert.equal(lost.sessionLost, true);
    assert.equal(lost.transient, false);
    for (const [name, events, expected, transient] of [
      ['status', [{ type: 'result', is_error: true, result: 'upstream rejected the request', status_code: 429 }], 'upstream rejected the request', true],
      ['notice', [{ type: 'error_notification', error_details: { status_code: 503 } }, { type: 'result', is_error: true, result: 'request failed' }], 'request failed', true],
      ['notice-kept', [{ type: 'error_notification', status_code: 429 }, { type: 'error_notification' },
        { type: 'result', is_error: true, result: 'request failed' }], 'request failed', true],
      ['recovered', [{ type: 'error_notification', status_code: 429 }, { type: 'result', subtype: 'success', result: 'ok' }], null, false],
      ['subtype', [{ type: 'result', subtype: 'error_max_turns', is_error: false }], 'qoder turn ended: error_max_turns', false],
      ['incomplete', [{ type: 'system', subtype: 'init', session_id: 'abc' }], 'qoder exited without a result', false],
    ]) {
      config.qoderBin = fakeCli(dir, `qoder-${name}`, events);
      const result = await executor.start({ task: task({ runtime: 'qoder' }), prompt: 'p', authority: 'tok' }).done;
      assert.equal(result.error, expected, name);
      assert.equal(result.transient, transient, name);
    }
  });

  it('stops a running Qoder process and does not launch one stopped while reading preferences', async (t) => {
    const { dir, config, task } = setup(t);
    config.qoderBin = installNodeCommand(dir, 'slow-qoder', { commonjs: true,
      body: '#!/usr/bin/env node\nsetTimeout(() => {}, 60_000);\n' });
    let launched;
    const spawned = new Promise(resolve => { launched = resolve; });
    const { spawn: nodeSpawn } = await import('../src/platform/index.mjs');
    const executor = new WorkerExecutor({ config, spawn: (...args) => { const child = nodeSpawn(...args); launched(); return child; } });
    const handle = executor.start({ task: task({ runtime: 'qoder' }), prompt: 'p', authority: 'tok' });
    await spawned;
    handle.stop();
    assert.equal((await handle.done).error, 'stopped');
    let finishPreferences;
    const waiting = new WorkerExecutor({ config, preferences: () => new Promise(resolve => { finishPreferences = resolve; }),
      spawn: () => { assert.fail('stopped turn must not spawn'); } });
    const stopped = waiting.start({ task: task({ runtime: 'qoder' }), prompt: 'p', authority: 'tok' });
    stopped.stop();
    finishPreferences(null);
    assert.equal((await stopped.done).error, 'stopped');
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
      '--model', 'gemini-4-hydrogen-low', '-p', turnInput('[task t1] 查一下')], 'no effort apart from the model id');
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
      '--conversation', CONVERSATION, '-p', turnInput('second')], 'no --model when none is set');
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpConfig, 'utf8')).mcpServers.superagent_worker.args.slice(-2), ['--authority', 'tok2'], 'built again for each turn');
  });

  it('gives agy the worker policy in rules below its 24 KB limit, in order and whole', async (t) => {
    const { dir, config, task } = setup(t);
    agyHome(t, dir);
    config.agyBin = fakeCli(dir, 'agy', AGY_TURN);
    config.promptDir = path.join(dir, 'large-policy');
    fs.cpSync(path.resolve(import.meta.dirname, '../agent'), config.promptDir, { recursive: true });
    // The most of the owner's and the requester's preferences a turn reads, in Chinese.
    const zh = (chars) => '回复用中文，先给结论再给细节。'.repeat(chars / 15);
    fs.appendFileSync(path.join(config.promptDir, 'worker.md'), `\n## Extended policy\n\n${zh(6000)}\n`);
    const executor = new WorkerExecutor({ config, preferences: async () => ({ owner: `## 回复\n${zh(3000)}`, requester: `## 语气\n${zh(1500)}` }) });
    await executor.start({ task: task({ runtime: 'agy', turns: 0 }), prompt: 'p', authority: 'x' }).done;
    const scratch = path.join(config.dataDir, 'workers', 't1');
    const rules = path.join(scratch, 'gemini', 'config', 'rules');
    const names = fs.readdirSync(rules).sort();
    assert.ok(names.length >= 2, 'a policy over the byte limit must span multiple files');
    assert.deepEqual(names, names.map((_, index) => `superagent-worker-${index + 1}.md`));
    const front = '---\ntrigger: always_on\n---\n\n';
    const parts = names.map((name) => fs.readFileSync(path.join(rules, name), 'utf8'));
    for (const part of parts) {
      assert.ok(Buffer.byteLength(part) < 24_000, `${Buffer.byteLength(part)} bytes`);
      assert.ok(part.startsWith(`${front}## `));
    }
    const policy = fs.readFileSync(path.join(scratch, 'worker-policy.md'), 'utf8');
    assert.doesNotMatch(policy, /## Standing preferences/);
    assert.match(calls(dir, 'agy')[0].argv.at(-1), /## Standing preferences/);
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
    assert.deepEqual(['pi', 'codex', 'claude', 'agy', 'dsh', 'opencode'].map((id) => executor.supports(id)),
      [true, true, true, true, true, false]);
    assert.throws(() => executor.start({ task: task({ runtime: 'opencode' }), prompt: 'p', authority: 'x' }), /workers do not run on opencode/);
    const slow = installNodeCommand(dir, 'slow-pi', { commonjs: true, body: '#!/usr/bin/env node\nsetTimeout(() => {}, 60_000);\n' });
    config.piBin = slow;
    const handle = executor.start({ task: task(), prompt: 'p', authority: 'x' });
    setTimeout(() => handle.stop(), 300);
    assert.equal((await handle.done).error, 'stopped');
  });
});
