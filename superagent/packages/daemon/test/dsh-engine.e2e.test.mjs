// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The engine over the DSH driver and its lease: a real 0.3.0 process answers a
// router turn through the native SDK server, model and effort changes apply in
// place on the one lease, and a stored session resumes in a new engine on a
// new client (a daemon restart).
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DshSessionClient } from '../src/dsh-client.mjs';
import { dshLaunchArgs, sanitizeDshEnv } from '../src/dsh-runtime.mjs';
import { writeDshOverlay } from '../src/dsh-profile.mjs';
import { DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';
import { createRuntimeFactories } from '../src/runtime-factory.mjs';
import { Store } from '../src/store.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';

const available = await realDshAvailability();
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

test('the engine runs a real DSH session as a lease: prompt, in-place route change, resume on a new client', {
  skip: available.ok ? false : available.reason, timeout: 240_000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-engine-' });
  const provider = await startFakeProvider({ reply: 'router answer' });
  const store = new Store(path.join(root.dataDir, 'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh', 'router-token');
  const overlay = writeDshOverlay({ dataDir: root.dataDir });
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: available.bin,
    dshSkillRoots: [], dshEffort: 'high',
    actionSocketPath: localSocketPath(root.dataDir),
    actionMcpPath: fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url)),
  };
  const server = await startActionApi({ socketPath: config.actionSocketPath, logger,
    service: { tools: () => [{ name: 'task_create', description: 'Delegate work', inputSchema: { type: 'object', properties: {} } }] } });
  const env = sanitizeDshEnv(hermeticDshEnv({ root, apiKey: 'test-only', baseURL: provider.baseURL }), {
    dataDir: root.dataDir, homeDir: root.home,
  });
  // The composition root's launch at the switch commit: one client per data
  // directory, and every session a lease on it.
  const launch = { bin: available.bin, args: dshLaunchArgs({ patchPath: overlay }), cwd: root.workspace, env };
  const startClient = async () => {
    const client = new DshSessionClient({
      launch,
      handshake: { cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash' },
      logger, timeouts: { startTimeoutMs: 120_000, controlTimeoutMs: 30_000, releaseTimeoutMs: 15_000 },
    });
    await client.start();
    return client;
  };
  let client = await startClient();
  const leases = [];
  let runtime;
  let settled;
  const options = {
    cognitionEpoch: cognition.epoch, authorityToken: cognition.authorityToken,
    model: 'deepseek-official/deepseek-flash', effort: 'high',
    onTurnSucceeded: () => settled?.(), onTurnFailed: value => settled?.(new Error(value.error)),
    onTurnAbandoned() {}, onAvailable() {},
    createTransport: () => {
      const transport = new DshLeaseTransport(client);
      leases.push(transport);
      return transport;
    },
  };
  t.after(async () => {
    await runtime?.stop();
    await client.stop();
    await stopActionApi(server);
    await provider.close();
    store.close();
    cleanupLiveDshRoot(root.root);
  });
  const pid = client.pid;
  const factory = createRuntimeFactories(config, store, logger).dsh;
  runtime = factory(options);
  assert.ok(runtime instanceof SessionRuntime);
  await runtime.start();

  async function turn(text) {
    const completed = new Promise((resolve, reject) => { settled = error => error ? reject(error) : resolve(); });
    runtime.submit([{ text, receiptId: text }]);
    await completed;
  }

  await turn('first router prompt');
  assert.equal(client.pid, pid, 'the session is a lease on the one started process');
  assert.equal(leases.length, 1);
  const request = provider.requests.find(item => item.method === 'POST');
  const names = request.body.tools.map(tool => tool.name);
  // SPEC §5.5: router and worker share one tool surface.
  for (const name of ['read', 'write', 'edit', 'bash']) assert.ok(names.includes(name), `router has ${name}`);
  assert.ok(names.some(name => name.includes('task_create')));

  // A route change is applied to the live session: no new lease, no new process.
  const threadId = runtime.threadId;
  runtime.applySettings({ effort: '' });
  await turn('clear explicit effort');
  assert.equal(runtime.sessionEffort, '');
  runtime.applySettings({ model: 'deepseek-official/deepseek-v4-pro', effort: 'low' });
  await turn('switched model');
  const switched = provider.requests.filter(item => item.method === 'POST').at(-1);
  assert.equal(switched.body.model, 'deepseek-v4-pro');
  assert.equal(client.pid, pid, 'model/effort selection is in place');
  assert.equal(leases.length, 1, 'the same lease served every turn');
  assert.equal(runtime.threadId, threadId);

  // A daemon restart: a new client, the stored session resumed on it.
  await runtime.stop();
  await client.stop();
  client = await startClient();
  runtime = factory({ ...options, effort: '' });
  await runtime.start();
  assert.equal(runtime.threadId, threadId);
  await turn('resumed router');
  const requests = provider.requests.filter(item => item.method === 'POST');
  assert.match(JSON.stringify(requests.at(-1).body), /first router prompt/);
  assert.ok(client.sealedCount + client.sessionCount > 0, 'the new client owns the resumed session');
});

test('a turn lost with its process keeps the session, and the conversation goes on in it', {
  skip: available.ok ? false : available.reason, timeout: 180_000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-engine-lost-' });
  let holding = true;
  const provider = await startFakeProvider({ reply: 'router answer',
    hold: body => holding && JSON.stringify(body.messages).includes('held router turn') });
  const store = new Store(path.join(root.dataDir, 'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh', 'router-token');
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: available.bin,
    dshSkillRoots: [], actionSocketPath: localSocketPath(root.dataDir),
    actionMcpPath: fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url)) };
  const server = await startActionApi({ socketPath: config.actionSocketPath, logger,
    service: { tools: () => [{ name: 'task_create', description: 'Delegate work', inputSchema: { type: 'object', properties: {} } }] } });
  const overlay = writeDshOverlay({ dataDir: root.dataDir });
  const env = sanitizeDshEnv(hermeticDshEnv({ root, apiKey: 'test-only', baseURL: provider.baseURL }), {
    dataDir: root.dataDir, homeDir: root.home,
  });
  const launch = { bin: available.bin, args: dshLaunchArgs({ patchPath: overlay }), cwd: root.workspace, env };
  let child = null;
  const client = new DshSessionClient({
    launch,
    handshake: { cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash' },
    logger,
    timeouts: { startTimeoutMs: 120_000, controlTimeoutMs: 30_000, releaseTimeoutMs: 15_000 },
    onSpawn(spawned) { child = spawned; },
  });
  await client.start();
  // A reconnect asks for a running client; a lost process is started again
  // here, as the daemon's ensureDshClient does.
  const ready = async () => {
    if (!client.running) await client.start();
    return client;
  };
  let runtime, settled;
  t.after(async () => { await runtime?.stop(); await client.stop(); await stopActionApi(server); await provider.close(); store.close(); cleanupLiveDshRoot(root.root); });
  const factory = createRuntimeFactories(config, store, logger).dsh;
  const options = {
    cognitionEpoch: cognition.epoch, authorityToken: cognition.authorityToken,
    model: 'deepseek-official/deepseek-flash', effort: '',
    onTurnSucceeded: () => settled?.(null), onTurnFailed: value => settled?.(new Error(value.error)),
    onTurnAbandoned() {}, onAvailable() {},
    createTransport: () => new DshLeaseTransport(client, ready),
    reconnectBaseMs: 20,
  };
  const waitFor = async predicate => {
    const deadline = Date.now() + 60_000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(predicate());
  };
  const turn = text => {
    const completed = new Promise((resolve, reject) => { settled = error => error ? reject(error) : resolve(); });
    runtime.submit([{ text, receiptId: text }]);
    return completed;
  };
  runtime = factory(options);
  await runtime.start();
  const id = runtime.threadId;
  await turn('first router prompt');
  assert.equal(store.getGlobalSession().sessionId, id);

  holding = true;
  settled = null;
  const lost = turn('held router turn').then(() => null, error => error);
  await waitFor(() => provider.requests.some(request => request.method === 'POST'
    && JSON.stringify(request.body?.messages).includes('held router turn')));
  child.kill('SIGKILL');
  // The client reports the process exit, and the engine passes that through.
  assert.match((await lost).message, /dsh exited/);
  // A session that can repair the turn it lost is kept, not replaced: the
  // transcript is the conversation, and a fresh session would read only the journal.
  assert.equal(runtime.threadId, id, 'the session that was lost mid-turn is kept');
  assert.equal(store.getGlobalSession().sessionId, id);
  assert.equal(store.getGlobalSession().sessionReady, true);
  await waitFor(() => runtime.state.connected);

  holding = false;
  await turn('after the lost turn');
  const resumed = provider.requests.filter(request => request.method === 'POST').at(-1);
  const text = JSON.stringify(resumed.body.messages);
  assert.match(text, /first router prompt/);
  assert.match(text, /held router turn/);
  assert.equal(runtime.threadId, id);

  // A stop inside a turn, with nothing queued behind it. A session survives a
  // stop only when its transcript holds the whole turn: a stop queues nothing
  // for the next start, and the catch-up it would owe is a field of the process
  // that ends. Whether this turn was that complete is up to how far the CLI had
  // got, so the restart is checked for both: the store never claims a resumable
  // session the daemon will then reuse, and the next start serves a turn either
  // way. Which of the two happened for a partly recorded turn is covered by the
  // scripted engine test, where the timing is the test's to choose.
  holding = true;
  settled = null;
  const stopped = turn('held router turn two').then(() => null, error => error);
  await waitFor(() => provider.requests.some(request => request.method === 'POST'
    && JSON.stringify(request.body?.messages).includes('held router turn two')));
  await runtime.stop();
  assert.match((await stopped).message, /stopped during an active turn/);
  // What the stop published is what the restart decides on.
  const kept = store.getGlobalSession().sessionReady === true;
  holding = false;
  // A daemon restart: the engine's stop releases the lease, and the next
  // daemon starts a fresh DSH process that resumes the session from disk.
  await client.stop();
  await client.start();
  runtime = factory(options);
  await runtime.start();
  if (kept) assert.equal(runtime.threadId, id, 'a turn the transcript holds in full keeps its session');
  else assert.notEqual(runtime.threadId, id, 'a stop never reuses a session it could not finish recording');
  await turn('after the stop');
  assert.match(JSON.stringify(provider.requests.filter(request => request.method === 'POST').at(-1).body.messages),
    /after the stop/);
});
