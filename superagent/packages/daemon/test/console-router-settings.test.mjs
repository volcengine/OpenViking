// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkerSettings } from '../src/worker-settings.mjs';
import { initialWorker, consoleWorkers } from '../src/console-workers.mjs';
import { createConsoleRouter, CONSOLE_ROUTER_HEADER, CONSOLE_ROUTER_TOKEN, CONSOLE_WORKER_PATH } from '../src/console-router.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-settings-'));
  const file = path.join(dataDir, CONSOLE_ROUTER_TOKEN);
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dataDir); });
  const data = new Map();
  const config = { dataDir, scheduler: 'workers', workerSlots: 3, workerReservedSlots: 1 };
  const router = { runtime: 'claude', model: 'sonnet', resolvedModel: '', effort: 'high' };
  const settings = new WorkerSettings({ config, store: { getSetting: k => data.get(k) }, router: () => ({ ...router }) });
  const local = { claude: { available: true }, pi: { available: false } };
  const state = { ready: true, scans: 0, refreshes: 0, revision: 4 };
  const runtime = { snapshot({ catalog }) {
    const snap = { ...router, revision: state.revision, models: [{ id: 'sonnet', efforts: ['high'] }] };
    if (catalog === 'cached') return snap;
    state.refreshes++;
    return state.refresh?.(snap) ?? Promise.resolve(snap);
  } };
  const tasks = {};
  const handle = createConsoleRouter({ config, runtime, tasks, workerSettings: settings, ready: () => state.ready,
    available: async () => { state.scans++; return state.discover?.() ?? local; } });
  const request = { method: 'GET', headers: { [CONSOLE_ROUTER_HEADER]: fs.readFileSync(file, 'utf8') },
    socket: { remoteAddress: '127.0.0.1' } };
  const get = (options = {}) => handle({ ...request, headers: { ...request.headers, 'x-superagent-router-settings': '1' }, ...options });
  return { get, handle, request, config, settings, local, router, data, state, tasks,
    args: { config, settings, local, router, tasks, generation: 'fixture' } };
}

test('settings uses one discovery and a real Worker write revision, regular GET is unchanged', async t => {
  const f = fixture(t);
  f.data.set('worker_model:claude', 'opus');
  const { initialWorker: bundle, ...live } = (await f.get()).body;
  assert.equal(f.state.scans, 1);
  assert.equal(f.state.refreshes, 1);
  assert.deepEqual(bundle, { defaults: (await f.handle(f.request, { pathname: CONSOLE_WORKER_PATH })).body,
    runtime: 'claude', models: [] });
  assert.equal(bundle.defaults.runtime, '');
  assert.equal(bundle.defaults.overrides.claude.model, 'opus');
  assert.deepEqual((await f.handle(f.request)).body, live);
  assert.equal(f.state.scans, 2);
  f.data.set('worker_slots', '9');
  const stale = await consoleWorkers({ ...f.args, generation: live.generation, body: { action: 'defaults', expected: bundle.defaults.revision } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'router_settings_changed');
});

test('optional header cannot bypass authentication, readiness or scheduler requirements', async t => {
  const f = fixture(t);
  assert.equal((await f.get({ headers: { 'x-superagent-router-settings': '1' } })).status, 403);
  assert.equal((await f.get({ socket: { remoteAddress: '192.0.2.1' } })).status, 403);
  f.state.ready = false;
  assert.equal((await f.get()).status, 503);
  assert.equal(f.state.scans, 0);
  f.state.ready = true;
  f.config.scheduler = 'inbox';
  assert.equal((await f.get()).body.initialWorker, undefined);
  assert.equal(await initialWorker({ ...f.args, tasks: null }), undefined);
});

test('parallel reads agree and a failed probe does not poison a later request', async t => {
  const f = fixture(t);
  const batch = await Promise.all([f.get(), f.get(), f.get()]);
  assert.equal(f.state.scans, 1);
  assert(batch.every(r => r.body.initialWorker?.runtime === 'claude'));
  f.state.discover = () => { throw Error('discovery'); };
  await assert.rejects(f.get(), /discovery/);
  f.state.discover = null;
  f.local.claude.available = false;
  f.data.set('worker_runtime', 'pi');
  const live = (await f.get()).body;
  assert.equal(f.state.scans, 3);
  assert.equal(live.initialWorker.runtime, 'pi');
  assert.deepEqual(live.initialWorker.models, []);
});

test('snapshot refresh failure uses the cached selection and a broken Worker does not hide Router', async t => {
  const f = fixture(t);
  f.state.refresh = async () => { throw Error('optional catalog'); };
  assert.equal((await f.get()).body.initialWorker.runtime, 'claude');
  f.settings.own = () => { throw Error('optional settings'); };
  const { status, body } = await f.get();
  assert.equal(status, 200);
  assert.equal(body.runtime, 'claude');
  assert.equal(body.initialWorker, undefined);
});

test('a Router revision change cannot attach an obsolete Worker', async t => {
  const f = fixture(t);
  f.state.refresh = async snap => { f.state.revision++; return snap; };
  const result = await f.get();
  assert.equal(result.body.revision, f.state.revision);
  assert.equal(result.body.initialWorker, undefined);
});

test('models follow the effective target, read defaults once and keep new overrides with their revision', async t => {
  const f = fixture(t);
  f.data.set('worker_runtime', 'codex');
  f.local.codex = { available: true };
  let reads = 0, lookups = 0;
  const getter = f.settings.slotOverrides.bind(f.settings);
  f.settings.slotOverrides = () => { reads++; return getter(); };
  const models = [{ id: 'example', efforts: ['high'], isDefault: true }];
  const result = await initialWorker({ ...f.args, modelsFor: async (target, config) => {
    assert.equal(target, 'codex');
    assert.equal(config, f.config);
    lookups++;
    f.data.set('worker_slots', '5');
    return models;
  } });
  assert.equal(reads, 1);
  assert.equal(lookups, 1);
  assert.equal(result.defaults.slots, 5);
  assert.deepEqual(result.defaults, (await consoleWorkers(f.args)).body);
  assert.deepEqual(result.models, models);
  const standalone = await consoleWorkers({ ...f.args, body: { action: 'models', runtime: 'codex' },
    available: async () => f.local, modelsFor: async () => models });
  assert.deepEqual(standalone.body.models, result.models);
});

test('a slow, malformed or superseded Worker model list is omitted, missing runtimes are never launched', async t => {
  const f = fixture(t);
  const probe = modelsFor => initialWorker({ ...f.args, modelsFor });
  assert.equal(await probe(() => new Promise(() => {})), undefined);
  for (const value of [false, {}, [null], [{ id: 'bad name', efforts: [] }], [{ id: 'demo', efforts: [4] }]]) {
    assert.equal(await probe(async () => value), undefined);
  }
  f.local.claude.available = false;
  assert.deepEqual((await probe(() => assert.fail())).models, []);
  f.local.claude.available = true;
  assert.equal(await probe(async () => { f.data.set('worker_runtime', 'pi'); return []; }), undefined);
  f.data.clear();
  f.settings.router = () => ({ ...f.router, effort: 'low' });
  assert.equal(await probe(async () => []), undefined);
});

test('inherited default model aliases must resolve to the same selection', async t => {
  const f = fixture(t);
  f.router.model = '';
  f.router.resolvedModel = 'sonnet';
  f.settings.router = () => ({ ...f.router, model: 'claude' });
  assert.equal((await initialWorker(f.args)).runtime, 'claude');
  f.settings.router = () => ({ ...f.router, model: 'claude', resolvedModel: 'opus' });
  assert.equal(await initialWorker(f.args), undefined);
});
