// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// DSH 0.3 native session client: one process, many bound sessions, sealing and
// recycling. Every case runs against the fake `dsh` executable, which mirrors
// the native SDK server's session methods (see fake-dsh.mjs).

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import test from 'node:test';
import { DshConnectionLostError, DshSessionClient } from '../src/dsh-client.mjs';
import { DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';
import { dshCommand } from '../src/dsh-runtime.mjs';
import { JsonRpcPeer } from '../src/runtime/jsonrpc-peer.mjs';
import { spawn, spawnDetached, terminateProcessTree } from '../src/platform/index.mjs';
import {
  cleanupLiveDshRoot, dshHomePath, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability,
} from './real-dsh.mjs';
import { createDshClientFixture as fixture } from './dsh-client-fixture.mjs';

const realDsh = await realDshAvailability();

// A process that speaks no protocol: only its stderr says anything.
function silentChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.kill = () => {};
  return child;
}

function waitFor(predicate, { timeoutMs = 5_000, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(check, 20).unref?.();
    };
    check();
  });
}

const delay = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

test('a bridge row that did not load fails the start on the loader line, not a timeout', async () => {
  const child = silentChild();
  const client = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: process.cwd(), env: {} },
    timeouts: { startTimeoutMs: 20_000, controlTimeoutMs: 2_000 },
    spawnChild: () => child,
  });
  const starting = client.start();
  child.stderr.write('superagent-dsh-bridge (/ovsa/dsh-bridge.mjs): failed to import: Cannot find module\n');
  await assert.rejects(starting, (error) => {
    assert.match(error.message, /did not load the OVSA bridge or sessions plugin: superagent-dsh-bridge/);
    assert.match(error.message, /tested DSH releases: 0\.3\.0-rc\.1, 0\.3\.0-rc\.3/);
    return true;
  });
  assert.equal(client.stateName, 'stopped');
});

test('a client starts one process with the profile and overlay, then stops it', async t => {
  const { client, requests } = fixture(t);
  assert.equal(client.stateName, 'stopped');
  await client.start();
  assert.equal(client.stateName, 'running');
  assert.ok(client.pid > 0);
  assert.equal(client.sealedCount, 0);
  assert.equal(client.sessionCount, 0);

  const spawn = requests().find(entry => entry.event === 'spawn');
  assert.deepEqual(spawn.argv.slice(0, 4), ['--profile', 'sdk-preset', '--patch', spawn.argv[3]]);
  assert.equal(spawn.profile, 'sdk-preset');
  const methods = requests().filter(entry => entry.event === 'request').map(entry => entry.method);
  assert.deepEqual(methods.slice(0, 2), ['superagent/hello', 'initialize']);
  // S1: the daemon client subscribes to the OVSA event stream in its hello and
  // keeps the bridge's advertised capability list for tests/diagnostics.
  const hello = requests().find(entry => entry.event === 'request' && entry.method === 'superagent/hello');
  assert.deepEqual(hello.params, { capabilities: { events: true } });
  assert.deepEqual(client.eventCapabilities, [
    'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
  ]);

  await client.stop();
  assert.equal(client.stateName, 'stopped');
  assert.ok(requests().some(entry => entry.event === 'request' && entry.method === 'shutdown'));
});

test('a lease binds before creating, and the bind carries the role and cwd', async t => {
  const { client, spec, workspace, requests } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  assert.equal(lease.state, 'new');
  const opened = await lease.open();
  assert.equal(opened.sessionId, lease.sessionId);
  assert.equal(opened.cwd, workspace);
  assert.equal(lease.state, 'open');
  assert.equal(client.sessionCount, 1);

  const calls = requests().filter(entry => entry.event === 'request').map(entry => entry.method);
  const bindAt = calls.indexOf('ovsa/session/bind');
  const createAt = calls.indexOf('session/working-directory/get');
  assert.ok(bindAt > 0, 'a bind is sent');
  assert.ok(createAt > bindAt, 'the bind precedes the session creation');
  const bind = requests().find(entry => entry.method === 'ovsa/session/bind');
  assert.equal(bind.params.sessionId, lease.sessionId);
  assert.equal(bind.params.spec.role, 'router');
  assert.equal(bind.params.spec.cwd, workspace);
  await client.stop();
});

test('a reused lease moves to the current turn’s authority without reopening', async t => {
  const { client, spec, requests } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  assert.equal(lease.authority, 'token-1');

  assert.deepEqual(await lease.setAuthority('token-2'), { authority: 'token-2' });
  assert.equal(lease.authority, 'token-2');
  const update = requests().filter(entry => entry.event === 'request')
    .filter(entry => entry.method === 'ovsa/session/authority');
  assert.equal(update.length, 1);
  assert.equal(update[0].params.sessionId, lease.sessionId);
  assert.equal(update[0].params.authority, 'token-2');

  // The same token is not sent again, and the session is not re-created or
  // resumed to change it.
  await lease.setAuthority('token-2');
  assert.equal(requests().filter(entry => entry.event === 'request'
    && entry.method === 'ovsa/session/authority').length, 1);
  await assert.rejects(lease.setAuthority(''), /non-empty string/);
  await assert.rejects(lease.setAuthority('   '), /non-empty string/);
  await lease.release();
  await assert.rejects(lease.setAuthority('token-3'), error => error.code === 'DSH_SESSION_NOT_OPEN');
});

test('a prompt returns a messageId and its turn notifications reach the lease', async t => {
  const { client, spec } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  const seen = [];
  lease.onNotification(frame => seen.push(frame));
  const receipt = await lease.request('session/prompt', { contentBlocks: [{ type: 'text', text: 'hi' }] });
  assert.match(receipt.messageId, /^msg-/);
  await waitFor(() => seen.some(frame => frame.method === 'ovsa/session/event' && frame.params?.type === 'turn/end'), { label: 'turn/end' });
  const events = seen.filter(frame => frame.method === 'ovsa/session/event');
  const types = events.map(frame => frame.params.type);
  assert.deepEqual(types, ['user/message', 'assistant/message', 'turn/end']);
  assert.deepEqual(events.map(frame => frame.params.seq), [1, 2, 3], 'OVSA seq is dense per bound session');
  assert.deepEqual(events.map(frame => frame.params.sourceSeq), [1, 2, 3]);
  const answer = events.find(frame => frame.params.type === 'assistant/message');
  assert.equal(answer.params.payload.text, 'echo: hi');
  // The payload is OVSA-normalized: no DSH `data` envelope leaks into it.
  assert.equal(Object.hasOwn(answer.params.payload, 'message'), false);
  assert.deepEqual(seen.filter(frame => frame.method === 'ovsa/session/status').map(frame => frame.params.status), ['running', 'idle']);
  // Every frame is the leased session's, never another session's.
  assert.ok(seen.every(frame => frame.params.sessionId === lease.sessionId));
  // The native stream the wire layer filters never reaches a lease listener.
  assert.equal(seen.some(frame => frame.method === 'session.event' || frame.method === 'session.status'), false);
  await client.stop();
});

test('a resume binds the persisted id before asking DSH to restore it', async t => {
  const { client, spec, requests } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  const resumed = await lease.resume('session-persisted-1');
  assert.equal(resumed.sessionId, 'session-persisted-1');
  assert.equal(lease.sessionId, 'session-persisted-1');
  assert.equal(lease.state, 'open');
  const calls = requests().filter(entry => entry.event === 'request').map(entry => entry.method);
  const bindAt = calls.indexOf('ovsa/session/bind');
  const resumeAt = calls.indexOf('session/resume');
  assert.ok(bindAt > 0 && resumeAt > bindAt, 'the bind precedes the resume');
  const bind = requests().find(entry => entry.method === 'ovsa/session/bind');
  assert.equal(bind.params.sessionId, 'session-persisted-1');
  const prompt = await lease.request('session/prompt', { contentBlocks: [{ type: 'text', text: 'again' }] });
  assert.match(prompt.messageId, /^msg-/);
  await client.stop();
});

test('release seals the session: idempotent, and its turn requests are refused', async t => {
  const { client, spec } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  await lease.release();
  assert.equal(lease.state, 'sealed');
  assert.equal(client.sealedCount, 1);
  assert.equal(client.sessionCount, 0);
  await lease.release();
  assert.equal(client.sealedCount, 1);
  await assert.rejects(
    lease.request('session/prompt', { contentBlocks: [{ type: 'text', text: 'late' }] }),
    error => error.code === 'DSH_SESSION_NOT_OPEN',
  );
  await client.stop();
});

test('an unexpected exit reports one loss, fails live leases, and refuses new ones', async t => {
  const { client, spec } = fixture(t);
  const losses = [];
  client.onConnectionLost(error => losses.push(error));
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  client.child.kill('SIGKILL');
  await waitFor(() => losses.length === 1, { label: 'the loss notification' });
  assert.equal(client.stateName, 'stopped');
  assert.equal(lease.state, 'lost');
  assert.equal(client.sessionCount, 0);
  assert.ok(losses[0] instanceof DshConnectionLostError);
  await delay(100);
  assert.equal(losses.length, 1, 'a second exit event must not report a second loss');
  assert.throws(() => client.lease(spec), error => error.code === 'DSH_CLIENT_NOT_RUNNING');
  await client.stop();
});

test('the process is replaced at an idle boundary once enough sessions are sealed', async t => {
  const { client, spec } = fixture(t, { recycleSealedSessions: 2 });
  await client.start();
  const firstPid = client.pid;
  for (let index = 0; index < 2; index += 1) {
    const lease = client.lease(spec);
    await lease.open();
    await lease.release();
  }
  assert.equal(client.sealedCount, 2);
  await waitFor(() => client.pid !== firstPid && client.stateName === 'running', { label: 'the recycled process' });
  assert.equal(client.sealedCount, 0);
  assert.notEqual(client.pid, firstPid);
  // The new process accepts sessions again.
  const lease = client.lease(spec);
  await lease.open();
  assert.equal(lease.state, 'open');
  await client.stop();
});

test('a failed lease released after its id moved on keeps the newer lease routed', async t => {
  // A's bind lands but its resume fails; B then restores the same session id.
  // Releasing the failed A must not unregister B: done by id alone, the entry
  // would vanish, B would stay `open` while receiving nothing, and its live
  // session would be counted as a sealed remnant.
  const { client, spec } = fixture(t, { env: { FAKE_DSH_FAIL_RESUME_ONCE: '1' } });
  await client.start();
  const failed = client.lease(spec);
  await assert.rejects(failed.resume('session-reused-1'), error => {
    assert.match(String(error?.message), /could not be resumed/);
    return true;
  });
  assert.equal(failed.state, 'failed');
  assert.equal(client.sessionCount, 0);

  const live = client.lease(spec);
  await live.resume('session-reused-1');
  assert.equal(live.state, 'open');
  assert.equal(client.sessionCount, 1);

  await failed.release();
  assert.equal(client.sessionCount, 1, 'the newer lease keeps its registry entry');
  assert.equal(client.sealedCount, 0, 'a live session is not a sealed remnant');

  const seen = [];
  live.onNotification(frame => seen.push(frame));
  await live.request('session/prompt', { contentBlocks: [{ type: 'text', text: 'still routed' }] });
  await waitFor(() => seen.some(frame => frame.method === 'ovsa/session/event'
    && frame.params?.type === 'turn/end'), { label: 'the newer lease turn' });
  await client.stop();
});

test('a NOT_READY retry never crosses to the process that replaced the connection', async () => {
  // The first answer is NOT_READY; while the client backs off, the process is
  // replaced and a new peer is up. A retry that reads `this.peer` again would
  // send the old release to the new process, where a restored session with the
  // same id would be closed. The request is pinned to the peer it started on.
  const client = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: process.cwd(), env: {} },
    timeouts: { startTimeoutMs: 5_000, controlTimeoutMs: 2_000 },
    spawnChild: silentChild,
  });
  const notReady = Object.assign(new Error('credentials is not ready'), { code: -32002 });
  let firstCalls = 0;
  const first = { closed: false, request: async () => { firstCalls += 1; throw notReady; } };
  const second = { closed: false, requests: [], request: async (method) => { second.requests.push(method); return {}; } };
  client.peer = first;
  const pending = client._call('ovsa/session/release', { sessionId: 'session-reused-1' }, 2_000);
  await delay(30); // inside the first NOT_READY backoff (100 ms)
  client.peer = second;
  await assert.rejects(pending, error => error instanceof DshConnectionLostError && /replaced/.test(error.message));
  assert.equal(firstCalls, 1, 'the request is not retried on the old peer either');
  assert.deepEqual(second.requests, [], 'the new process never sees the old request');
});

test('the lease transport routes frames and notifications through one session', async t => {
  const { client, spec } = fixture(t);
  await client.start();
  const transport = new DshLeaseTransport(client);
  const frames = [];
  transport.onStdout = text => frames.push(JSON.parse(text));
  const exited = [];
  transport.onExit = error => exited.push(error);
  await transport.start(
    () => ({ lease: { spec, resumeSessionId: null } }),
    async () => {},
  );
  assert.ok(transport.sessionId);
  assert.equal(transport.running, true);

  transport.write(JSON.stringify({
    jsonrpc: '2.0', id: 'r1', method: 'session/prompt',
    params: { contentBlocks: [{ type: 'text', text: 'transport' }] },
  }));
  await waitFor(() => frames.some(frame => frame.id === 'r1' && frame.result?.messageId), { label: 'the routed reply' });
  await waitFor(() => frames.some(frame => frame.method === 'ovsa/session/event'), { label: 'a routed notification' });

  await transport.stop();
  assert.equal(transport.running, false);
  assert.equal(client.sessionCount, 0);
  assert.equal(client.sealedCount, 1);
  await client.stop();
});

// The launch contract against the real 0.3.0 line: `--profile sdk-preset` boots
// the native SDK server, which accepts `initialize` and creates a session under
// a caller-supplied id. The daemon's `ovsa/session/bind` sits in front of it
// (R2's bridge); this case pins the arguments and the native session call, so a
// profile rename or a launch regression fails here.
test('a process replaced at an idle boundary ends the router transport and its session is resumed by id', async t => {
  const { client, spec } = fixture(t, { recycleSealedSessions: 1 });
  await client.start();
  const transport = new DshLeaseTransport(client);
  const exited = [];
  transport.onExit = error => exited.push(error);
  await transport.start(() => ({ lease: { spec, resumeSessionId: null } }), async () => {});
  const sessionId = transport.sessionId;

  // A session released while this lease is idle (no turn in flight) crosses the
  // threshold, so the client replaces the process under the transport.
  const spare = client.lease(spec);
  await spare.open();
  await spare.release();
  await waitFor(() => exited.length === 1, { label: 'the transport exit' });
  assert.equal(transport.running, false, 'the transport does not go on using a replaced process');
  assert.equal(transport.sessionId, sessionId);

  // The next turn opens a transport on the new process and resumes that id.
  const next = new DshLeaseTransport(client);
  await next.start(() => ({ lease: { spec, resumeSessionId: sessionId } }), async () => {});
  assert.equal(next.sessionId, sessionId);
  assert.equal(next.running, true);
  await next.stop();
  await client.stop();
});

test('real 0.3.0 accepts the profile, the overlay, and a caller-chosen session id', {
  skip: realDsh.ok ? false : realDsh.reason, timeout: 120_000,
}, async (t) => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-client-live-' });
  t.after(() => cleanupLiveDshRoot(root.root));
  const overlay = path.join(root.root, 'run', 'ovsa-overlay.json');
  fs.mkdirSync(path.dirname(overlay), { recursive: true, mode: 0o700 });
  fs.writeFileSync(overlay, '[]\n', { mode: 0o600 });
  const env = hermeticDshEnv({ root });
  Object.assign(env, { DSH_HOME: dshHomePath(root.root), DSH_AGENTS_HOME: path.join(root.root, 'agents') });
  const invocation = dshCommand({ bin: realDsh.bin, patchPath: overlay });
  const child = spawn(invocation.command, invocation.args, {
    cwd: root.workspace, env, shell: false, detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => terminateProcessTree(child, 'SIGKILL'));
  const peer = new JsonRpcPeer({ write: text => child.stdin.write(text), label: 'dsh-live', idPrefix: 'live' });
  child.stdout.on('data', chunk => peer.read(chunk));
  child.stderr.on('data', () => {});
  child.once('exit', (code, signal) => peer.close(new Error(`live dsh exited ${code}/${signal}`)));
  await peer.request('initialize', {
    cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash',
  }, 60_000);
  const sessionId = 'ovsa-live-session-1';
  const created = await peer.request('session/working-directory/get', { sessionId }, 60_000);
  assert.equal(created.cwd, root.workspace);
  const again = await peer.request('session/working-directory/get', { sessionId }, 60_000);
  assert.equal(again.cwd, root.workspace, 'the same id addresses the live session, not a new one');
  await peer.request('shutdown', {}, 10_000).catch(() => {});
  peer.close(new Error('done'));
});
