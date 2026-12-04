// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const shim = fileURLToPath(new URL('../scripts/omp-pi-shim', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const temporary = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const posix = { skip: process.platform === 'win32' && 'OMP launcher requires POSIX shell and Python fcntl' };
const sessionName = '2026-11-30T00-00-00-000Z_01a22d25-193e-77c9-8a33-68db106558d1.jsonl';
const maxResumeBytes = 4 * 1024 * 1024;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-omp-shim-'));
  temporary.push(root);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const registry = path.join(root, 'registry');
  const workers = path.join(root, 'workers');
  const sessions = path.join(root, 'sessions');
  for (const directory of [home, bin, registry, workers, sessions]) fs.mkdirSync(directory);
  const omp = path.join(bin, 'omp');
  const planFile = path.join(root, 'plan.json');
  const argsLog = path.join(root, 'args.jsonl');
  const log = path.join(root, 'private', 'logs', 'shim.log');
  fs.writeFileSync(omp, `#!${process.execPath}
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.env.FAKE_OMP_PLAN, 'utf8'));
fs.appendFileSync(process.env.FAKE_OMP_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (plan.sessionName) {
  const target = plan.sessionDir + '/' + plan.sessionName;
  fs.mkdirSync(plan.sessionDir, { recursive: true });
  fs.writeFileSync(target, plan.sessionContent || '{"type":"session","id":"native-worker"}\\n');
}
if (plan.output) process.stdout.write(plan.output);
if (plan.echoPrompts) {
  const readline = require('node:readline');
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.type !== 'prompt') return;
    process.stdout.write(JSON.stringify({ type: 'response', id: request.id, success: true,
      data: { agentInvoked: request.message !== '/local' } }) + '\\n');
  });
}
if (plan.delayedOutput) {
  for (const item of plan.delayedOutput) {
    setTimeout(() => process.stdout.write(item.line), item.afterMs);
  }
  setTimeout(() => process.exit(plan.exitCode || 0), plan.exitAfterMs || 250);
} else {
  process.exitCode = plan.exitCode || 0;
}
`, { mode: 0o755 });
  return {
    root, home, bin, registry, workers, sessions, omp, planFile, argsLog, log,
    env: {
      ...process.env,
      HOME: home,
      OMP_BINARY: omp,
      OMP_SESSION_REGISTRY_DIR: registry,
      OMP_SHIM_LOG: log,
      FAKE_OMP_PLAN: planFile,
      FAKE_OMP_ARGS: argsLog,
    },
  };
}

function plan(f, value) {
  fs.writeFileSync(f.planFile, JSON.stringify(value));
}

function sessionFile(directory, name = sessionName, size = 128) {
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, name);
  const content = '{"type":"session","id":"native-worker"}\n';
  fs.writeFileSync(target, size <= content.length ? content : content + ' '.repeat(size - content.length));
  return target;
}

function registryFile(f, sessionId, target) {
  fs.writeFileSync(path.join(f.registry, sessionId), JSON.stringify({
    daemon: sessionId, omp: 'native-worker', path: target,
  }));
}

function invocations(f) {
  if (!fs.existsSync(f.argsLog)) return [];
  return fs.readFileSync(f.argsLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

function runShim(f, args, expectedStatus = 0, input = null) {
  const result = spawnSync(python, [shim, ...args], {
    env: f.env, encoding: 'utf8', timeout: 10_000, input,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stderr);
  return result;
}

function chunk(payload, overrides = {}) {
  return {
    type: 'rpc_chunk', chunkId: 'chunk-fixture', index: 0, count: 1,
    data: Buffer.from(JSON.stringify(payload)).toString('base64'),
    ...overrides,
  };
}

function chunkFrame(payload, { count = 2 } = {}) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const size = Math.floor(bytes.length / count);
  const ends = Array.from({ length: count + 1 }, (_, index) => index === count ? bytes.length : index * size);
  return Array.from({ length: count }, (_, index) => ({
    type: 'rpc_chunk', chunkId: `frame-${payload.type}-${payload.id || 'none'}`, index, count,
    byteLength: bytes.length,
    data: bytes.subarray(ends[index], ends[index + 1]).toString('base64'),
  }));
}

function runChunks(f, frames, args = []) {
  plan(f, {
    delayedOutput: [{ afterMs: 25, line: frames.map((frame) => JSON.stringify(frame) + '\n').join('') }],
    exitAfterMs: 400,
  });
  const result = runShim(f, ['--mode', 'rpc', ...args], 0,
    '{"type":"prompt","id":"local-failed","message":"/local"}\n');
  return result.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
}

function resolveViaPython(f, sessionId, sessionDir) {
  const source = [
    'import importlib.machinery, json, os, sys',
    `m = importlib.machinery.SourceFileLoader("omp_shim_session_test", ${JSON.stringify(shim)}).load_module()`,
    'print(json.dumps(m.resolve_resume(sys.argv[1], sys.argv[2])))',
  ].join(';');
  const result = spawnSync(python, ['-c', source, sessionId, sessionDir], {
    env: f.env, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

describe('OMP shim session eligibility and privacy', posix, () => {
  it('drops malformed chunk metadata without delivering it or losing the next valid frame', () => {
    const invalid = [
      chunk({ type: 'BAD_INDEX' }, { index: 1, count: 1 }),
      chunk({ type: 'BAD_STRING_COUNT' }, { count: '1' }),
      chunk({ type: 'BAD_ZERO_COUNT' }, { count: 0 }),
      chunk({ type: 'BAD_NEGATIVE_COUNT' }, { count: -1 }),
      chunk({ type: 'BAD_FRACTIONAL_COUNT' }, { count: 1.5 }),
      chunk({ type: 'BAD_BOOLEAN_INDEX' }, { index: true }),
      chunk({ type: 'BAD_MISSING_DATA' }, { data: undefined }),
      chunk({ type: 'BAD_OBJECT_ID' }, { chunkId: {} }),
      chunk({ type: 'BAD_EMPTY_ID' }, { chunkId: '' }),
      chunk({ type: 'BAD_LONG_ID' }, { chunkId: 'x'.repeat(129) }),
      chunk({ type: 'BAD_DECLARED_LENGTH' }, { byteLength: '1' }),
      chunk({ type: 'BAD_NEGATIVE_LENGTH' }, { byteLength: -1 }),
      { ...chunk({ type: 'BAD_LENGTH_MISMATCH' }), byteLength: 999 },
      { ...chunk({ type: 'BAD_BASE64' }), data: 'Zh==' },
      chunk([]),
    ];
    const frames = runChunks(fixture(), [
      { type: 'ready', maxFrameBytes: 1048576 },
      { type: 'response', id: 'other', success: true },
      { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
      ...invalid,
      chunk({ type: 'agent_start' }),
    ]);
    assert.deepEqual(frames.slice(-1), [{ type: 'agent_start' }]);
  });

  it('reassembles out-of-order chunks and drops inconsistent or duplicate parts safely', () => {
    const marker = { type: 'message_update', text: '深度边界' };
    const raw = Buffer.from(JSON.stringify(marker));
    const declared = raw.length;
    const parts = [raw.subarray(0, 5), raw.subarray(5, 13), raw.subarray(13)];
    const frames = runChunks(fixture(), [
      { type: 'ready', maxFrameBytes: 1048576 },
      { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
      { ...chunk(marker, { index: 2, count: 3, byteLength: declared }), data: parts[2].toString('base64') },
      { ...chunk(marker, { index: 0, count: 3, byteLength: declared }), data: parts[0].toString('base64') },
      { ...chunk(marker, { index: 1, count: 3, byteLength: declared }), data: parts[1].toString('base64') },
      { ...chunk(marker, { index: 1, count: 3, byteLength: declared }), data: parts[1].toString('base64') },
      { ...chunk(marker, { index: 0, count: 2, byteLength: declared }), data: parts[0].toString('base64') },
      chunk({ type: 'agent_start' }),
    ]);
    assert.deepEqual(frames.slice(-2), [marker, { type: 'agent_start' }]);
  });

  it('rejects empty, truncated and non-object checkpoints instead of retrying them', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const valid = '{"type":"session","id":"native"}\n{"type":"message","message":{"role":"user"}}\n';
    const corrupt = sessionFile(privateDir, sessionName, 0);
    for (const content of ['', '{"type":"session"}\n{"type":"message"', '[]\n', 'not json\n',
      '{"type":"title"}\n', '{"type":"message","message":{}}\n', '{"type":"session"}\n']) {
      fs.writeFileSync(corrupt, content);
      registryFile(f, 'corrupt-checkpoint', corrupt);
      assert.equal(resolveViaPython(f, 'corrupt-checkpoint', privateDir), null, JSON.stringify(content));
      assert.equal(resolveViaPython(f, 'legacy-corrupt', privateDir), null, JSON.stringify(content));
    }
    for (const content of [valid, `{"type":"title","v":1}\n${valid}`, valid.trimEnd(), '\n' + valid]) {
      fs.writeFileSync(corrupt, content);
      registryFile(f, 'valid-checkpoint', corrupt);
      assert.equal(resolveViaPython(f, 'valid-checkpoint', privateDir), corrupt, JSON.stringify(content));
    }
  });

  it('never directory-resumes a new daemon id from shared pi-sessions', () => {
    const f = fixture();
    const shared = path.join(f.root, 'pi-sessions');
    sessionFile(shared);

    assert.equal(resolveViaPython(f, 'new-daemon-id', shared), null);
  });

  it('does not auto-resume oversized registry or private-directory transcripts', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const oversized = sessionFile(privateDir, sessionName, maxResumeBytes + 1);
    registryFile(f, 'registered-large', oversized);

    assert.equal(resolveViaPython(f, 'registered-large', privateDir), null);
    assert.equal(resolveViaPython(f, 'unregistered-large', privateDir), null);

    const boundary = sessionFile(privateDir, '2026-11-30T00-00-01-000Z_01a22d25-193e-77c9-8a33-68db106558d2.jsonl', maxResumeBytes);
    assert.equal(resolveViaPython(f, 'unregistered-large', privateDir), boundary);
  });

  it('retains legacy fallback only for eligible files in a private worker directory', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    sessionFile(privateDir, 'not-an-omp-session.jsonl');
    sessionFile(privateDir, '2026-11-30T00-00-00-000Z_not-a-uuid.jsonl');
    const legacy = sessionFile(privateDir);
    assert.equal(resolveViaPython(f, 'legacy-worker', privateDir), legacy);

    const sharedLookalike = path.join(f.root, 'archive', 'pi-sessions');
    sessionFile(sharedLookalike);
    assert.equal(resolveViaPython(f, 'shared-lookalike', sharedLookalike), null);
    assert.equal(resolveViaPython(f, 'ordinary-directory', path.join(f.root, 'ordinary')), null);
  });

  it('clears a nonzero worker checkpoint and honors the next explicit --fresh-session', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const oldCheckpoint = sessionFile(privateDir);
    registryFile(f, 'daemon-retry', oldCheckpoint);
    plan(f, {
      exitCode: 9,
      sessionDir: privateDir,
      sessionName: '2026-11-30T00-00-01-000Z_01a22d25-193e-77c9-8a33-68db106558d3.jsonl',
    });
    const args = ['--mode', 'json', '--session-id', 'daemon-retry', '--session-dir', privateDir, 'first prompt'];

    runShim(f, args, 9);
    assert.equal(fs.existsSync(path.join(f.registry, 'daemon-retry')), false);
    assert.equal(invocations(f)[0].includes('-r'), true, 'the failed turn first resumes its registered checkpoint');

    plan(f, {
      sessionDir: privateDir,
      sessionName: '2026-11-30T00-00-02-000Z_01a22d25-193e-77c9-8a33-68db106558d4.jsonl',
    });
    runShim(f, [...args, '--fresh-session']);
    const calls = invocations(f);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes('-r'), true, 'the failed turn first resumes its registered checkpoint');
    assert.equal(calls[1].includes('-r'), false, 'a fresh retry must not resume the partial checkpoint');
    assert.equal(calls[1].includes('--resume'), false);
    assert.equal(calls[1].includes('--fresh-session'), false);
  });

  it('auto-resumes a successful normal worker from its registry on the next turn', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const first = path.join(privateDir, sessionName);
    plan(f, { sessionDir: privateDir, sessionName });
    const args = ['--mode', 'json', '--session-id', 'daemon-worker', '--session-dir', privateDir, 'first prompt'];
    runShim(f, args);
    assert.equal(fs.existsSync(path.join(f.registry, 'daemon-worker')), true);

    const second = '2026-11-30T00-00-01-000Z_01a22d25-193e-77c9-8a33-68db106558d5.jsonl';
    plan(f, { sessionDir: privateDir, sessionName: second });
    runShim(f, args);
    const calls = invocations(f);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes('-r'), false);
    assert.equal(calls[1].filter((arg) => arg === '-r').length, 1);
    assert.equal(calls[1][calls[1].indexOf('-r') + 1], first);
  });

  it('creates the shim log as 0600 without recording prompt secrets or argv content', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const secret = 'PROMPT_SECRET_do-not-persist-8678';
    plan(f, { sessionDir: privateDir, sessionName });
    runShim(f, ['--mode', 'json', '--session-id', 'daemon-private', '--session-dir', privateDir, secret]);

    const mode = fs.statSync(f.log).mode & 0o777;
    assert.equal(mode, 0o600);
    const contents = fs.readFileSync(f.log, 'utf8');
    assert.equal(contents.includes(secret), false);
    assert.equal(contents.includes(f.omp), false);
    const spawnLine = contents.split('\n').find((line) => line.includes('spawn mode='));
    assert.ok(spawnLine, 'startup is logged');
    assert.equal(spawnLine.includes(privateDir), false, 'argv is not logged');
    assert.match(spawnLine, /spawn mode=json session=daemon-private resume=- argc=\d+/);
  });

  it('keeps one-shot model catalogues out of the RPC forwarding path and disables ambient extensions', () => {
    const f = fixture();
    plan(f, { output: '{"models":[{"selector":"fixture/model","kind":"chat"}]}\n' });
    const result = runShim(f, ['models', '--json']);
    assert.deepEqual(JSON.parse(result.stdout), { models: [{ selector: 'fixture/model', kind: 'chat' }] });
    assert.deepEqual(invocations(f), [['models', '--json', '--no-extensions']]);

    plan(f, { output: '{"models":[{"selector":"fixture/model","kind":"chat"}]}\n' });
    const table = runShim(f, ['--list-models']);
    assert.match(table.stdout, /fixture\s+model/);
    assert.deepEqual(invocations(f)[1], ['models', '--json', '--no-extensions']);
  });

  it('delivers one complete local command reply before settlement without leaking the response', async () => {
    const f = fixture();
    plan(f, {
      delayedOutput: [
        { afterMs: 25, line: JSON.stringify({ type: 'ready' }) + '\n' },
        { afterMs: 100, line: [
          { type: 'command_output', text: 'Current model: ' },
          { type: 'command_output', text: 'fixture/model\nAvailable: 2' },
          { type: 'response', id: 'local-prompt', success: true, data: { agentInvoked: false } },
        ].map((frame) => JSON.stringify(frame) + '\n').join('') },
        { afterMs: 300, line: JSON.stringify({ type: 'session_settled' }) + '\n' },
      ],
      exitAfterMs: 700,
    });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(python, [shim, '--mode', 'rpc'], { env: f.env });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`shim exited ${code}`)));
      child.stdin.write(JSON.stringify({ type: 'prompt', id: 'local-prompt', message: '/model' }) + '\n');
    });
    const frames = result.trim().split('\n').filter(Boolean).map(JSON.parse);
    const output = frames.findIndex(({ type }) => type === 'command_output');
    assert.deepEqual(frames[output], {
      type: 'command_output', id: 'local-prompt', text: 'Current model: fixture/model\nAvailable: 2',
    });
    assert.equal(frames[output + 1].type, 'agent_settled');
    assert.equal(frames.filter(({ type }) => type === 'agent_settled').length, 1);
    assert.equal(frames.some((frame) => frame.type === 'response' && frame.id === 'local-prompt'), false);
  });

  it('delivers an empty local command result before settlement', async () => {
    const f = fixture();
    plan(f, {
      delayedOutput: [{ afterMs: 25, line: [
        { type: 'ready' },
        { type: 'response', id: 'empty-local', command: 'prompt', success: true, data: { agentInvoked: false } },
      ].map((frame) => JSON.stringify(frame) + '\n').join('') }],
      exitAfterMs: 400,
    });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(python, [shim, '--mode', 'rpc'], { env: f.env });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`shim exited ${code}`)));
      child.stdin.write(JSON.stringify({ type: 'prompt', id: 'empty-local', message: '/clear' }) + '\n');
    });
    const frames = result.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(frames.slice(-2), [
      { type: 'command_output', id: 'empty-local', text: '' },
      { type: 'agent_settled' },
    ]);
  });

  it('settles a yielded RPC prompt only after the session settles', () => {
    const frames = runChunks(fixture(), [
      { type: 'ready' },
      { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
      { type: 'response', id: 'shim-state', success: false, data: {} },
      { type: 'prompt_result', status: 'completed', sessionSettled: false },
      { type: 'prompt_result', status: 'completed', sessionSettled: false },
      { type: 'message_update', phase: 'subagent-still-running' },
    ]);
    assert.equal(frames.some(({ type }) => type === 'agent_settled'), false);
    assert.equal(frames.some(({ id }) => id === 'shim-state'), false, 'internal state responses never reach the daemon');
    assert.equal(frames.at(-1).phase, 'subagent-still-running');

    const settled = runChunks(fixture(), [
      { type: 'ready' },
      { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
      { type: 'response', id: 'shim-state', success: false, data: {} },
      { type: 'prompt_result', status: 'completed', sessionSettled: false },
      { type: 'prompt_result', status: 'completed', sessionSettled: false },
      { type: 'session_settled' },
    ]);
    assert.equal(settled.filter(({ type }) => type === 'agent_settled').length, 2,
      'every cached completion is delivered when the session settles');
    assert.equal(settled.some(({ type }) => type === 'session_settled'), false, 'the consumed notification is not duplicated');
  });

  it('preserves immediate and failed terminal semantics', () => {
    for (const [result, settled] of [
      [{ status: 'completed' }, true],
      [{ status: 'completed', sessionSettled: true }, true],
      [{ status: 'aborted' }, false],
      [{ status: 'error', error: 'fixture failed' }, false],
    ]) {
      const frames = runChunks(fixture(), [
        { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
        { type: 'prompt_result', ...result },
      ]);
      assert.equal(frames.filter(({ type }) => type === 'agent_settled').length, 1, JSON.stringify(result));
      const terminal = frames.at(-1);
      assert.equal(terminal.type, 'agent_settled');
      const error = frames.find(({ assistantMessageEvent }) => assistantMessageEvent?.type === 'error');
      assert.equal(Boolean(error), !settled, JSON.stringify(result));
      if (!settled) assert.ok(frames.indexOf(error) < frames.indexOf(terminal), 'the error precedes terminal settlement');
    }
    const failed = runChunks(fixture(), [
      { type: 'prompt_result', status: 'completed', sessionSettled: false },
      { type: 'prompt_result', status: 'error', error: 'failed after yield' },
      { type: 'session_settled' },
    ]);
    assert.equal(failed.filter(({ type }) => type === 'agent_settled').length, 1,
      'a failure after yield cannot be followed by a stale success');
    assert.equal(failed.at(-1).type, 'session_settled');
  });

  it('consumes chunked state responses without leaking them', () => {
    const f = fixture();
    const target = path.join(f.sessions, sessionName);
    plan(f, { sessionDir: f.sessions, sessionName });
    const frames = [
      { type: 'ready' },
      { type: 'response', id: 'shim-v2', success: true, data: { protocolVersion: 2 } },
      ...chunkFrame({ type: 'response', id: 'shim-state', success: true, data: {
        sessionId: 'native-worker', sessionFile: target,
      } }),
      { type: 'agent_start' },
    ];
    plan(f, {
      sessionDir: f.sessions, sessionName,
      delayedOutput: [{ afterMs: 25, line: frames.map((frame) => JSON.stringify(frame) + '\n').join('') }],
      exitAfterMs: 400,
    });
    const output = runShim(f, ['--mode', 'rpc', '--session-id', 'daemon-rpc', '--session-dir', f.sessions])
      .stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(output.map(({ type }) => type), ['ready', 'response', 'agent_start']);
    assert.equal(fs.existsSync(path.join(f.registry, 'daemon-rpc')), true, 'the runtime-owned session is recorded');
  });

  it('does not register a baseline checkpoint when the runtime path is delayed', () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    const baseline = sessionFile(privateDir);
    const fresh = path.join(privateDir, '2026-11-30T00-00-01-000Z_01a22d25-193e-77c9-8a33-68db106558d5.jsonl');
    const source = [
      'import importlib.machinery, json, os, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim_session_record_test", ${JSON.stringify(shim)}).load_module()`,
      'os.makedirs(os.path.dirname(sys.argv[3]), mode=0o700, exist_ok=True)',
      'os.chmod(os.path.dirname(sys.argv[3]), 0o777)',
      'print(json.dumps(m.record_session("daemon-rpc", sys.argv[1], set([sys.argv[2]]), "native-new", sys.argv[3])))',
    ].join(';');
    const invoke = () => {
      const result = spawnSync(python, ['-c', source, privateDir, baseline, fresh], {
        env: f.env, encoding: 'utf8', timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(invoke(), null, 'the known runtime path is authoritative even before it exists');
    registryFile(f, 'daemon-rpc', fresh);
    assert.equal(resolveViaPython(f, 'daemon-rpc', privateDir), null,
      'a registered but not-yet-written path never falls back to the baseline');
    fs.copyFileSync(baseline, fresh);
    assert.equal(invoke(), fresh);
    assert.equal(fs.statSync(f.registry).mode & 0o777, 0o700, 'registry directory permissions are tightened');
    assert.equal(fs.statSync(path.join(f.registry, 'daemon-rpc')).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.registry, 'daemon-rpc'), 'utf8')), {
      daemon: 'daemon-rpc', omp: 'native-new', path: fresh,
    });
  });

  it('serializes concurrent registry updates and keeps their final record intact', () => {
    const f = fixture();
    const source = [
      'import importlib.machinery, json, os, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim_registry_test", ${JSON.stringify(shim)}).load_module()`,
      'children = []\nfor index in range(12):\n    pid = os.fork()\n    if pid == 0:\n        m.write_registry("shared", "native", "session-%d.jsonl" % index)\n        os._exit(0)\n    children.append(pid)\nfor pid in children:\n    os.waitpid(pid, 0)\nprint(json.dumps(m.read_registry("shared")))',
    ].join(';');
    const result = spawnSync(python, ['-c', source], { env: f.env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(result.stdout);
    assert.equal(record.daemon, 'shared');
    assert.equal(record.omp, 'native');
    assert.match(record.path, /^session-\d+\.jsonl$/);
    assert.equal(fs.statSync(path.join(f.registry, 'shared')).mode & 0o777, 0o600);
  });

  it('settles a failed local prompt as a failure without leaking its response', () => {
    const f = fixture();
    plan(f, {
      delayedOutput: [
        { afterMs: 25, line: JSON.stringify({ type: 'ready' }) + '\n' },
        { afterMs: 100, line: JSON.stringify({ type: 'response', id: 'local-failed', command: 'prompt',
          success: false, error: 'fixture failed', data: { agentInvoked: false } }) + '\n' },
      ],
      exitAfterMs: 400,
    });
    const result = runShim(f, ['--mode', 'rpc'], 0,
      '{"type":"prompt","id":"local-failed","message":"/local"}\n');
    const frames = result.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(frames.map(({ type }) => type), ['ready', 'command_output', 'message_update', 'agent_settled']);
    assert.deepEqual(frames[1], { type: 'command_output', id: 'local-failed', text: '' });
    assert.equal(frames[2].assistantMessageEvent.type, 'error');
    assert.match(frames[2].assistantMessageEvent.reason, /fixture failed/);
  });

  it('keeps separate local commands and their replies correlated in order', async () => {
    const f = fixture();
    plan(f, {
      delayedOutput: [{ afterMs: 25, line: [
        { type: 'ready' },
        { type: 'command_output', text: 'model one' },
        { type: 'response', id: 'local-one', command: 'prompt', success: true, data: { agentInvoked: false } },
        { type: 'command_output', text: 'context ' },
        { type: 'command_output', text: 'two' },
        { type: 'response', id: 'local-two', command: 'prompt', success: true, data: { agentInvoked: false } },
      ].map((frame) => JSON.stringify(frame) + '\n').join('') }],
      exitAfterMs: 400,
    });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(python, [shim, '--mode', 'rpc'], { env: f.env });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`shim exited ${code}`)));
      child.stdin.write([
        { type: 'prompt', id: 'local-one', message: '/model' },
        { type: 'prompt', id: 'local-two', message: '/context' },
      ].map((frame) => JSON.stringify(frame) + '\n').join(''));
    });
    const frames = result.trim().split('\n').filter(Boolean).map(JSON.parse);
    const replies = frames.filter(({ type }) => type !== 'ready' && type !== 'response');
    assert.deepEqual(replies, [
      { type: 'command_output', id: 'local-one', text: 'model one' },
      { type: 'agent_settled' },
      { type: 'command_output', id: 'local-two', text: 'context two' },
      { type: 'agent_settled' },
    ]);
    assert.equal(frames.some((frame) => frame.type === 'response'), false);
  });

  it('exits cleanly when OMP finishes while the daemon keeps stdin open', async () => {
    const f = fixture();
    plan(f, {
      delayedOutput: [{ afterMs: 25, line: '{"type":"prompt_result","status":"completed"}\n' }],
      exitAfterMs: 250,
    });
    const child = spawn(python, [shim, '--mode', 'rpc'], {
      env: f.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.equal(stderr, '', 'no buffered-reader shutdown failure');
  });

  it('settles only local prompt responses that did not invoke the agent', async () => {
    const f = fixture();
    plan(f, { echoPrompts: true });
    const child = spawn(python, [shim, '--mode', 'rpc'], {
      env: f.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.write('{"type":"prompt","id":"local-1","message":"/local"}\n');
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`local prompt timed out: ${stderr}`)), 10_000);
        child.stdout.on('data', () => {
          if (!stdout.includes('"agent_settled"')) return;
          clearTimeout(timer);
          resolve();
        });
      });
      assert.equal(stdout.includes('"id":"local-1"'), false, 'the synchronous local response is consumed');
      child.stdin.write('{"type":"prompt","id":"agent-1","message":"work"}\n');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`agent response timed out: ${stderr}`)), 10_000);
        child.stdout.on('data', () => {
          if (!stdout.includes('"id":"agent-1"')) return;
          clearTimeout(timer);
          resolve();
        });
      });
      assert.equal(stdout.split('"agent_settled"').length - 1, 1, 'agent prompts wait for prompt_result');
      assert.equal(stdout.split('"command_output"').length - 1, 1, 'a normal model prompt never becomes an empty command reply');
    } finally {
      child.stdin.end();
      const [code] = await once(child, 'close');
      assert.equal(code, 0, stderr);
    }
  });

  it('keeps forwarding after ready without a negotiation response, then falls back to v1', async () => {
    const f = fixture();
    const privateDir = path.join(f.workers, 'task-1');
    plan(f, {
      delayedOutput: [
        { afterMs: 50, line: '{"type":"ready","maxFrameBytes":1048576}\n' },
        { afterMs: 100, line: '{"type":"agent_start","phase":"before-negotiation-timeout"}\n' },
        { afterMs: 200, line: '{"type":"message_update","phase":"still-flowing"}\n' },
        { afterMs: 900, line: '{"type":"message_update","phase":"after-negotiation-timeout"}\n' },
        { afterMs: 1_300, line: '{"type":"prompt_result","status":"completed"}\n' },
      ],
      exitAfterMs: 1_400,
    });
    const source = [
      'import importlib.machinery, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim_negotiation_test", ${JSON.stringify(shim)}).load_module()`,
      'm.NEGOTIATE_TIMEOUT_S = 0.5',
      'sys.exit(m.main())',
    ].join(';');
    const child = spawn(python, ['-c', source, '--mode', 'rpc', '--session-id', 'daemon-rpc', '--session-dir', privateDir], {
      env: f.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let sawFlowingFrame = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!stdout.includes('"phase":"still-flowing"') || sawFlowingFrame) return;
      sawFlowingFrame = true;
      try {
        assert.equal(fs.readFileSync(f.log, 'utf8').includes('v2 timeout'), false,
          'stdout must keep flowing while negotiation is still pending');
      } finally {
        child.stdin.end();
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [code] = await once(child, 'close');

    assert.equal(code, 0, stderr);
    assert.equal(sawFlowingFrame, true);
    assert.match(stdout, /"type":"ready"/);
    assert.match(stdout, /"phase":"still-flowing"/);
    assert.match(stdout, /"type"\s*:\s*"agent_settled"/);
    assert.match(fs.readFileSync(f.log, 'utf8'), /negotiate v2 timeout after 0\.5s, staying on v1/);
    const calls = invocations(f);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].includes('--fresh-session'), false);
  });
});
