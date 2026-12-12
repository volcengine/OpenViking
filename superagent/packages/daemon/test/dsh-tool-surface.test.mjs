// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The tool-surface contract (SPEC §5.5) on the real wire.
//
// Both roles are declarative presets on DSH's `sdk-preset` profile, and the
// surface is whatever the composed process actually sends in its first model
// request — never what the overlay text claims. A DSH upgrade that adds,
// removes, or renames a tool must turn this red, and a human updates the
// snapshot deliberately instead of a runtime allowlist hiding it.
//
// This test needs a tested DSH release (DSH_TESTED, SPEC §5.8).
// Set DSH_BIN to an isolated install; `OV_SUPERAGENT_REQUIRE_DSH=1` turns a
// missing install into a failure instead of a skip.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { DshBridgeFramer } from '../src/dsh-bridge/protocol.mjs';
import { DSH_TOOL_SURFACE, writeDshOverlay } from '../src/dsh-profile.mjs';
import { DSH_TESTED, retryDshNotReady, sanitizeDshEnv } from '../src/dsh-runtime.mjs';
import { localSocketPath, spawnDetached } from '../src/platform/index.mjs';
import { terminateProcessTree } from '../src/process-utils.mjs';
import { cleanupLiveDshRoot, prepareLiveDshRoot } from './real-dsh.mjs';
import { startFakeProvider } from './fake-provider.mjs';

const BIN = process.env.DSH_BIN || 'dsh';
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const MCP_PREFIX = 'mcp__personal_agent__';

function probeVersion(bin) {
  return new Promise(resolve => {
    const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => resolve({ error }));
    child.once('exit', code => resolve({ code, stdout, stderr }));
  });
}

const probe = await probeVersion(BIN);
const reason = probe.error
  ? `dsh is unavailable (${BIN}: ${probe.error.message})`
  : probe.code !== 0
    ? `${BIN} --version exited ${probe.code}`
    : !DSH_TESTED.includes(probe.stdout.trim().split('\n')[0].trim())
      ? `${BIN} is ${probe.stdout.trim() || 'unknown'}, not a tested release (${DSH_TESTED.join(', ')})`
      : false;
if (reason && process.env.OV_SUPERAGENT_REQUIRE_DSH === '1') throw new Error(reason);

/**
 * Start the real `dsh --profile sdk-preset` with an overlay and speak
 * LF-framed JSON-RPC to it. The SDK server owns stdout, so the bridge frames
 * are the only thing on it.
 * @param options.bin - the dsh executable.
 * @param options.overlay - the launch patch.
 * @param options.workspace - working directory.
 * @param options.env - the child environment.
 */
function startDsh({ bin, overlay, workspace, env }) {
  const child = spawn(bin, ['--profile', 'sdk-preset', '--patch', overlay], {
    cwd: workspace, env, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let exited = null;
  let nextId = 0;
  const pending = new Map();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-20_000); });
  child.stdin.on('error', () => {});
  const framer = new DshBridgeFramer({
    onFrame({ text }) {
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      if (!frame || typeof frame !== 'object' || frame.method !== undefined) return;
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error) {
        const error = new Error(frame.error.message ?? 'rpc error');
        error.code = frame.error.code;
        error.data = frame.error.data;
        entry.reject(error);
      } else {
        entry.resolve(frame.result);
      }
    },
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => framer.push(chunk));
  child.stdout.once('end', () => framer.end());
  child.once('exit', (code, signal) => {
    exited = { code, signal };
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`dsh exited ${code}/${signal}\n${stderr.slice(-4000)}`));
    }
    pending.clear();
  });
  function rpc(method, params = {}, { timeoutMs = 120_000 } = {}) {
    if (exited) return Promise.reject(new Error(`dsh is not running (${JSON.stringify(exited)})`));
    const id = `surface-${++nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`dsh did not answer ${method} within ${timeoutMs}ms\n${stderr.slice(-4000)}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  let stopping = null;
  function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      if (!exited) await rpc('shutdown', {}, { timeoutMs: 10_000 }).catch(() => {});
      await new Promise(resolve => {
        const timer = setTimeout(() => { terminateProcessTree(child, 'SIGKILL'); resolve(); }, 5_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      try { child.stdin.end(); } catch {}
    })();
    return stopping;
  }
  return { rpc, stop, stderr: () => stderr, exited: () => exited };
}

function surfaceOf(requests, marker) {
  const request = requests.find(entry => String(entry.body?.system ?? '').includes(marker));
  return request?.body?.tools;
}

test('both OVSA roles compose the frozen tool surface on a tested DSH release', {
  skip: reason, timeout: 300_000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'ovsa-tool-surface-' });
  const hasResult = body => JSON.stringify(body.messages).includes('tool_result');
  const provider = await startFakeProvider({
    reply: 'ok',
    // One real native tool call, so the release guard can be observed on the
    // actual execution chain instead of in a unit fixture (SPEC §5.7.3).
    toolCall: body => (JSON.stringify(body.messages).includes('tool-me') && !hasResult(body)
      ? { name: 'bash', input: { command: 'echo hi', description: 'Probe the release guard' } }
      : null),
  });
  const api = await startActionApi({
    socketPath: localSocketPath(root.dataDir),
    logger,
    service: {
      tools: () => [{
        name: 'task_report',
        description: 'Report back to the requester',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
    },
  });
  const overlay = writeDshOverlay({ dataDir: root.dataDir });
  const dsh = startDsh({
    bin: BIN,
    overlay,
    workspace: root.workspace,
    env: {
      ...sanitizeDshEnv(process.env, { dataDir: root.dataDir }),
      HOME: root.home,
      DEEPSEEK_API_KEY: 'test-only',
      DEEPSEEK_BASE_URL: provider.baseURL,
    },
  });
  t.after(async () => {
    await dsh.stop();
    await stopActionApi(api);
    await provider.close();
    cleanupLiveDshRoot(root.root);
  });

  await dsh.rpc('initialize', {
    cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash',
    approvalRequests: false,
  });
  // The daemon validates this list; the plugin's two methods must be in it.
  const hello = await dsh.rpc('superagent/hello');
  assert.ok(hello.methods.includes('ovsa/session/bind'), JSON.stringify(hello.methods));
  assert.ok(hello.methods.includes('ovsa/session/abandon'), JSON.stringify(hello.methods));
  assert.ok(hello.methods.includes('ovsa/session/release'), JSON.stringify(hello.methods));

  const spec = role => ({
    role,
    owner: `task:${role}`,
    policy: `OVSA ${role.toUpperCase()} POLICY marker`,
    cwd: root.workspace,
    skillDirs: [],
    socketPath: localSocketPath(root.dataDir),
    authority: `${role}-authority`,
  });
  const sessions = { router: randomUUID(), worker: randomUUID() };
  // Bind precedes creation, so the serial hook can correct the role before the
  // first turn composes. The plugin row may still be activating; the daemon
  // retries NOT_READY the same way.
  for (const role of ['worker', 'router']) {
    await retryDshNotReady(
      () => dsh.rpc('ovsa/session/bind', { sessionId: sessions[role], spec: spec(role) }),
      { ceilingMs: 30_000 },
    ).catch(error => { throw new Error(`${error.message}\n${dsh.stderr().slice(-4000)}`); });
  }
  for (const role of ['worker', 'router']) {
    await dsh.rpc('session/working-directory/get', { sessionId: sessions[role] });
  }
  for (const role of ['worker', 'router']) {
    await dsh.rpc('session/prompt', {
      sessionId: sessions[role], contentBlocks: [{ type: 'text', text: `${role} turn` }],
    });
    await dsh.rpc('session/wait', { sessionId: sessions[role] });
  }

  const requests = provider.requests.filter(entry => entry.method === 'POST');
  const router = surfaceOf(requests, 'OVSA ROUTER POLICY marker');
  const worker = surfaceOf(requests, 'OVSA WORKER POLICY marker');
  assert.ok(Array.isArray(router) && router.length > 0, `router request not found\n${dsh.stderr().slice(-4000)}`);
  assert.ok(Array.isArray(worker) && worker.length > 0, 'worker request not found');

  // Both roles send the same request: same tools, same schemas, same order.
  assert.deepEqual(router, worker);

  const names = router.map(tool => tool.name);
  const native = names.filter(name => !name.startsWith(MCP_PREFIX));
  assert.deepEqual([...native].sort(), [...DSH_TOOL_SURFACE].sort());
  // D2: the two tools the old allowlist hid are explicitly part of the surface.
  assert.ok(native.includes('apply_patch'));
  assert.ok(native.includes('wait_agent'));
  // The per-session MCP closure is registered under the MCP namespace.
  assert.ok(names.includes(`${MCP_PREFIX}task_report`));

  // Release seals the session: the guard refuses the next call on the real chain.
  await dsh.rpc('ovsa/session/release', { sessionId: sessions.worker });
  assert.deepEqual(await dsh.rpc('ovsa/session/release', { sessionId: sessions.worker }), { sealed: true });
  await dsh.rpc('session/prompt', {
    sessionId: sessions.worker, contentBlocks: [{ type: 'text', text: 'tool-me' }],
  });
  await dsh.rpc('session/wait', { sessionId: sessions.worker });
  const transcript = JSON.stringify(provider.requests.at(-1)?.body?.messages ?? []);
  assert.match(transcript, /OVSA task authority ended/, 'a sealed session\'s tool call must be refused');
});
