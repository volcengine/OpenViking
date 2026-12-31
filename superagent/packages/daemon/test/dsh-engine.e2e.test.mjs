// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dshHost, closeDshHost } from '../src/dsh-host/manager.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';
import { createRuntimeFactories } from '../src/runtime-factory.mjs';
import { Store } from '../src/store.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath, spawn } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';

const available = await realDshAvailability();
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

test('DSH factory uses Engine: real router prompt, clear effort, reload, and persisted resume', {
  skip: available.ok ? false : available.reason, timeout: 120_000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-engine-' });
  const provider = await startFakeProvider({ reply: 'router answer' });
  const store = new Store(path.join(root.dataDir, 'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh', 'router-token');
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: available.bin,
    dshSkillRoots: [], dshEffort: 'high',
    actionSocketPath: localSocketPath(root.dataDir),
    actionMcpPath: fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url)),
  };
  const server = await startActionApi({ socketPath: config.actionSocketPath, logger,
    service: { tools: () => [{ name: 'task_create', description: 'Delegate work', inputSchema: { type: 'object', properties: {} } }] } });
  let runtime;
  let settled;
  let launches = 0;
  const options = {
    cognitionEpoch: cognition.epoch, authorityToken: cognition.authorityToken,
    model: 'deepseek-official/deepseek-flash', effort: 'high',
    onTurnSucceeded: () => settled?.(), onTurnFailed: value => settled?.(new Error(value.error)),
    onTurnAbandoned() {}, onAvailable() {},
  };
  dshHost(config, {
    spawnHost(bin, args, options) {
      const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
      for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
      if (args.includes('--patch')) launches++;
      return spawn(bin, args, { ...options, env });
    },
  });
  t.after(async () => { await runtime?.stop(); await closeDshHost(config); await stopActionApi(server); await provider.close(); store.close(); cleanupLiveDshRoot(root.root); });
  const factory = createRuntimeFactories(config, store, logger).dsh;
  runtime = factory(options);
  assert.ok(runtime instanceof SessionRuntime);
  await runtime.start();
  const id = runtime.threadId;
  async function turn(text) {
    const completed = new Promise((resolve, reject) => { settled = error => error ? reject(error) : resolve(); });
    runtime.submit([{ text, receiptId: text }]);
    await completed;
  }
  await turn('first router prompt');
  assert.equal(launches, 1, 'fresh SDK profile creation must not cause a redundant restart');
  const request = provider.requests.find(item => item.method === 'POST');
  const names = request.body.tools.map(tool => tool.name);
  assert.ok(names.includes('read'));
  // The Router keeps read-only file tools; native write/edit belong to the
  // Worker preset (dsh-host/presets.mjs), so the Router prompt must not offer them.
  assert.ok(!names.includes('write'));
  assert.ok(!names.includes('edit'));
  assert.ok(names.some(name => name.includes('task_create')));
  runtime.applySettings({ effort: '' });
  await turn('clear explicit effort');
  assert.equal(runtime.sessionEffort, '');
  assert.equal(launches, 1, 'model/effort selection is in-place');
  const patch = path.join(root.dataDir, 'dsh', 'home', 'profiles', 'sdk', 'cordis.patch.yml');
  fs.appendFileSync(patch, '\n');
  await turn('profile changed');
  assert.equal(launches, 2);
  assert.equal(runtime.threadId, id);
  await runtime.stop();
  runtime = factory({ ...options, effort: '' });
  await runtime.start();
  assert.equal(runtime.threadId, id);
  await turn('resumed router');
  const requests = provider.requests.filter(item => item.method === 'POST');
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests.at(-1).body), /first router prompt/);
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
  let runtime, child, settled;
  const children = [];
  dshHost(config, {
    spawnHost(bin, args, options) {
      const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
      for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
      return spawn(bin, args, { ...options, env });
    },
  });
  t.after(async () => { await runtime?.stop(); await closeDshHost(config); await stopActionApi(server); await provider.close(); store.close(); cleanupLiveDshRoot(root.root); });
  const factory = createRuntimeFactories(config, store, logger).dsh;
  const options = {
    cognitionEpoch: cognition.epoch, authorityToken: cognition.authorityToken,
    model: 'deepseek-official/deepseek-flash', effort: '',
    onTurnSucceeded: () => settled?.(null), onTurnFailed: value => settled?.(new Error(value.error)),
    onTurnAbandoned() {}, onAvailable() {},
    // The CLI channel process of this runtime, so a test can kill it mid-turn.
    spawn(command, args, spawnOptions) {
      const spawned = spawn(command, args, spawnOptions);
      children.push(spawned); child = spawned;
      return spawned;
    },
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
  assert.match((await lost).message, /connection lost/);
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
  runtime = factory(options);
  await runtime.start();
  if (kept) assert.equal(runtime.threadId, id, 'a turn the transcript holds in full keeps its session');
  else assert.notEqual(runtime.threadId, id, 'a stop never reuses a session it could not finish recording');
  await turn('after the stop');
  assert.match(JSON.stringify(provider.requests.filter(request => request.method === 'POST').at(-1).body.messages),
    /after the stop/);
});
