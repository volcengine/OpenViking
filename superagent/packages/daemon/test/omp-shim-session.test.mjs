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
  for (const directory of [home, bin, registry, workers]) fs.mkdirSync(directory);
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
if (plan.delayedOutput) {
  for (const item of plan.delayedOutput) {
    setTimeout(() => process.stdout.write(item.line), item.afterMs);
  }
  setTimeout(() => process.exit(plan.exitCode || 0), plan.exitAfterMs || 0);
} else {
  process.exitCode = plan.exitCode || 0;
}
`, { mode: 0o755 });
  return {
    root, home, bin, registry, workers, omp, planFile, argsLog, log,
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

function runShim(f, args, expectedStatus = 0) {
  const result = spawnSync(python, [shim, ...args], {
    env: f.env, encoding: 'utf8', timeout: 10_000,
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

function runChunks(f, frames) {
  plan(f, { output: frames.map((frame) => JSON.stringify(frame) + '\n').join('') });
  const result = runShim(f, ['--mode', 'rpc']);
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

  it('keeps one-shot model catalogues out of the RPC forwarding path', () => {
    const f = fixture();
    plan(f, { output: '{"models":[{"selector":"fixture/model","kind":"chat"}]}\n' });
    const result = runShim(f, ['models', '--json']);
    assert.deepEqual(JSON.parse(result.stdout), { models: [{ selector: 'fixture/model', kind: 'chat' }] });
    assert.deepEqual(invocations(f), [['models', '--json']]);

    plan(f, { output: '{"models":[{"selector":"fixture/model","kind":"chat"}]}\n' });
    const table = runShim(f, ['--list-models']);
    assert.match(table.stdout, /fixture\s+model/);
    assert.deepEqual(invocations(f)[1], ['models', '--json']);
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
