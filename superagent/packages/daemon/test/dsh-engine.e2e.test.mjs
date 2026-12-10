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
