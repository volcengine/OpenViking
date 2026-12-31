// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { removeTempDir } from './safe-rm.mjs';
import { WorkerSettings, WORKER_RUNTIME_COOLDOWN_MS, classifyWorkerFailure, refusedSetting } from '../src/worker-settings.mjs';
import { applyWorkerSetting } from '../src/worker-settings-actions.mjs';
import { applySettings, currentSettings } from '../src/settings-card.mjs';
import { consoleWorkers } from '../src/console-workers.mjs';

function memoryStore() {
  const map = new Map();
  return { map, getSetting: (key) => map.get(`setting:${key}`) ?? null, setSetting: (key, value) => map.set(`setting:${key}`, String(value)) };
}

function settingsWith({ router = { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium' }, config = {}, clock = { now: 1_000_000 } } = {}) {
  const store = memoryStore();
  const state = { router };
  const settings = new WorkerSettings({ store, config, router: () => state.router, now: () => clock.now });
  return { settings, store, state, clock };
}

describe('console Worker defaults', () => {
  const request = async (modelsFor, router) => {
    const { settings } = settingsWith({ router, config: { scheduler: 'workers' } });
    const call = (body) => consoleWorkers({ config: settings.config, settings, tasks: { pump() {} }, generation: 'test', modelsFor, body });
    const read = async () => (await call()).body;
    const state = await read();
    const save = (changes) => call({ action: 'defaults', expected: state.revision, runtime: '', model: '',
      effort: '', fallback: '', taskChoice: '', slots: null, reservedSlots: null, ...changes });
    return { read, save, state, settings };
  };

  it('commits slot pairs atomically and preserves command edits across restarts', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-limits-'));
    const config = { scheduler: 'workers', workerSlots: 4, workerReservedSlots: 1 };
    const file = path.join(dir, 'state.sqlite3');
    let store = new Store(file);
    t.after(() => { store.close(); removeTempDir(dir); });
    let settings = new WorkerSettings({ config, store });
    const pumped = [];
    const tasks = { pump: () => pumped.push(settings.slotOverrides()) };
    const call = body => consoleWorkers({ config, settings, tasks, generation: 'test', body, modelsFor: assert.fail });
    const read = async () => (await call()).body;
    const save = (expected, slots, reservedSlots) => call({ action: 'defaults', expected, slots, reservedSlots });
    const initial = await read();
    for (const pair of [[0, 0], [65, 0], [1, -1], [1, 65], [1.5, 0], [1, '0'], [1, undefined]]) {
      assert.equal((await save(initial.revision, ...pair)).status, 400);
    }
    assert.deepEqual(await read(), initial);
    assert.equal((await save(initial.revision, 1, 0)).status, 200);
    const current = await read();
    assert.equal((await applyWorkerSetting('limits', { slots: '16', reservedSlots: '5' }, { settings, tasks })).ok, true);
    assert.equal((await save(current.revision, 2, 0)).status, 409);
    store.close();
    store = new Store(file);
    settings = new WorkerSettings({ config, store });
    const restarted = await read();
    assert.deepEqual(settings.slotOverrides(), { slots: 16, reservedSlots: 5 });
    store.db.exec(`CREATE TEMP TRIGGER reject_reserved BEFORE INSERT ON meta
      WHEN NEW.key = 'setting:worker_reserved_slots' BEGIN SELECT RAISE(ABORT, 'reserved write failed'); END`);
    await assert.rejects(save(restarted.revision, 64, 64), /reserved write failed/);
    assert.deepEqual(await read(), restarted);
    assert.deepEqual(pumped, [{ slots: 1, reservedSlots: 0 }, { slots: 16, reservedSlots: 5 }]);
    store.db.exec('DROP TRIGGER reject_reserved');
    const high = await save(restarted.revision, 64, 64);
    assert.equal(high.status, 200);
    assert.deepEqual(pumped.at(-1), { slots: 64, reservedSlots: 64 });
    const partial = await save(high.body.revision, null, 0);
    assert.deepEqual(settings.limits(partial.body.base), { slots: 4, reservedSlots: 0 });
    const cleared = await save(partial.body.revision, null, null);
    assert.deepEqual(settings.limits(cleared.body.base), { slots: 4, reservedSlots: 1 });

    // Unlike environment defaults, stored counts must be plain decimal strings.
    store.setSetting('worker_slots', ' 16 ');
    store.setSetting('worker_reserved_slots', ' 0 ');
    assert.deepEqual(settings.slotOverrides(), { slots: null, reservedSlots: null });
    assert.deepEqual(settings.limits(cleared.body.base), { slots: 4, reservedSlots: 1 });
  });

  it('rejects incompatible explicit and inherited efforts before writing any defaults', async () => {
    const { read, save, state } = await request(async (runtime) => {
      assert.equal(runtime, 'codex');
      return [{ id: 'limited', efforts: ['low'] }, { id: 'gpt-5.6-sol', efforts: ['medium'] }];
    });
    for (const changes of [{ model: 'limited', effort: 'high' }, { model: 'limited' }, { effort: 'high' }]) {
      const result = await save({ ...changes, fallback: 'off' });
      assert.equal(result.status, 400);
      assert.equal(result.body.error, 'invalid_worker_settings');
      assert.deepEqual(await read(), state);
    }
    assert.equal((await save({ model: 'limited', effort: 'low' })).status, 200);
  });

  it('uses the selected runtime catalog and preserves concurrent edits during discovery', async () => {
    const { save, settings } = await request(async (runtime) => {
      assert.equal(runtime, 'pi');
      settings.setModel('pi', 'vendor/newer');
      return [{ id: 'vendor/model', efforts: ['low'] }];
    });
    const result = await save({ runtime: 'pi', model: 'vendor/model', effort: 'low' });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'router_settings_changed');
    assert.equal(settings.own('pi').model, 'vendor/newer');
  });

  it('rejects a stale form if another writer commits just before the transaction starts', async () => {
    const { save, settings } = await request(async () => [{ id: 'listed', efforts: ['low'] }]);
    settings.store.transaction = (fn) => {
      // Another connection held the write lock until BEGIN IMMEDIATE acquired it.
      settings.setModel('codex', 'newer');
      settings.write('slots', 7);
      return fn();
    };
    const result = await save({ model: 'listed', effort: 'low', slots: 4 });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'router_settings_changed');
    assert.deepEqual(settings.own('codex'), { model: 'newer', effort: '' });
    assert.equal(settings.slotOverrides().slots, 7);
  });

  it('checks the full catalog even without effort, but keeps unique provider aliases', async () => {
    const { read, save, state } = await request(async () => [{ id: 'vendor/model', efforts: [] }]);
    assert.equal((await save({ runtime: null })).status, 400);
    for (const effort of ['', 'low']) {
      assert.equal((await save({ runtime: 'pi', model: 'missing', effort })).status, 400);
      assert.deepEqual(await read(), state);
    }
    assert.equal((await save({ runtime: 'pi', model: 'model' })).status, 200);
  });

  it('allows global changes and reset while following a non-worker Router', async () => {
    for (const runtime of ['opencode', 'copilot', 'droid', 'deerflow']) {
      const { read, save, settings } = await request(assert.fail, { runtime });
      assert.equal((await save({ model: 'custom' })).status, 400);
      assert.equal((await save({ effort: 'high' })).status, 400);
      assert.equal((await save({ runtime })).status, 400);
      const result = await save({ slots: 5, reservedSlots: 1, fallback: 'codex', taskChoice: 'on' });
      assert.equal(result.status, 200);
      assert.equal(result.body.slots, 5);
      assert.equal(result.body.fallback, 'codex');
      settings.setRuntime('codex');
      settings.setModel('codex', 'custom');
      const { revision: expected } = await read();
      const restored = await save({ expected, reset: true });
      assert.equal(restored.status, 200);
      assert.equal(restored.body.runtime, '');
      assert.equal(restored.body.overrides.codex.model, '');
    }
  });

  it('checks inherited effort against the effective Router default without pinning it', async () => {
    const catalog = [
      { id: 'other', efforts: ['high'] },
      { id: 'limited', efforts: ['low'], isDefault: true },
    ];
    for (const router of [
      { runtime: 'pi', model: 'pi', resolvedModel: 'limited' },
      { runtime: 'codex', model: '', resolvedModel: 'limited' },
      { runtime: 'codex', model: '' },
    ]) {
      const { save, read, state, settings } = await request(async () => catalog, router);
      assert.equal((await save({ effort: 'high' })).status, 400);
      assert.deepEqual(await read(), state);
      assert.equal((await save({ effort: 'low' })).status, 200);
      assert.deepEqual(settings.own(router.runtime), { model: '', effort: 'low' });
    }
    const { save } = await request(async () => catalog, { runtime: 'codex', model: '', resolvedModel: 'other' });
    assert.equal((await save({ effort: 'high' })).status, 200);
  });

  it('accepts an off-catalog Router model only while inherited, including after a runtime switch', async () => {
    const router = { runtime: 'codex', model: 'private-router', effort: 'high' };
    const { save, read, settings } = await request(async () => [{ id: 'listed', efforts: ['low'] }], router);
    const change = async (patch) => save({ ...patch, expected: (await read()).revision });
    assert.equal((await change({ effort: 'medium' })).status, 200);
    assert.equal(settings.modelFor('codex').model, router.model);
    assert.equal((await change({ model: router.model, effort: 'medium' })).status, 400);
    assert.equal((await change({ model: 'listed', effort: 'low' })).status, 200);
    assert.equal((await change({ model: '', effort: 'low' })).status, 200);
    assert.equal((await change({ runtime: 'pi' })).status, 200);
    assert.equal((await change({ runtime: '', effort: 'low' })).status, 200);
    assert.deepEqual(settings.own('codex'), { model: '', effort: 'low' });
    assert.equal((await change({ effort: 'bogus' })).status, 400);
  });

  it('allows unrelated slot changes after the inherited Router effort changes', async () => {
    const router = { runtime: 'codex', model: 'base', effort: 'low' };
    const { read, save } = await request(async () => [{ id: 'limited', efforts: ['low'] }], router);
    assert.equal((await save({ model: 'limited' })).status, 200);
    router.effort = 'high';
    const state = await read();
    const result = await save({ expected: state.revision, model: 'limited', slots: 4 });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.overrides, state.overrides);
    assert.equal(result.body.slots, 4);
  });

  it('keeps the runtime effort list when the catalog gives no model-specific restrictions', async () => {
    for (const catalog of [null, [{ id: 'custom', efforts: [] }]]) {
      const { save } = await request(async () => catalog);
      assert.equal((await save({ model: 'custom', effort: 'high' })).status, 200);
    }
  });
});

describe('classifyWorkerFailure', () => {
  it('tells a used-up quota from a passing failure and from one another runtime would share', () => {
    for (const message of [
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 3:05 PM.",
      'Claude AI usage limit reached|1763600400',
      "5-hour limit reached ∙ resets 3pm",
      "You've hit your weekly limit · resets Nov 21",
      'Error: 429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)',
      'Your credit balance is too low to access the Anthropic API.',
      'AccountOverdueError: The request failed because your account has an overdue balance.',
      'exit 1: 402 Insufficient Balance',
      '模型调用失败：账户余额不足',
      '本月额度已用尽',
    ]) {
      assert.deepEqual(classifyWorkerFailure(message), { exhausted: true, recoverable: true }, message);
    }
    for (const message of [
      '429 Too Many Requests',
      'upstream overloaded, retry later',
      'exit 1: ECONNRESET',
      '503 Service Unavailable',
      'Trae API error (code 3003): llm response empty stream',
      'Model Request failed. Please try again later. (3003)',
    ]) {
      assert.deepEqual(classifyWorkerFailure(message), { exhausted: false, recoverable: true }, message);
    }
    for (const message of ['stopped', '', 'pi turn aborted', '401 Unauthorized: invalid api key', 'exit 1: SyntaxError: unexpected token']) {
      assert.deepEqual(classifyWorkerFailure(message), { exhausted: false, recoverable: false }, message);
    }
  });
});

describe('refusedSetting', () => {
  it('tells a CLI refusing the model or effort it was given from every other failure', () => {
    const asked = { model: 'claude-opus-9', effort: 'minimal' };
    for (const [message, given, expected] of [
      // Claude Code and Codex on a model they do not run, naming it.
      ['There\'s an issue with the selected model (claude-opus-9). It may not exist or you may not have access to it. Run --model to pick a different model.', asked, 'model'],
      ['The \'gpt-9-ultra-pro\' model is not supported when using Codex with a ChatGPT account.', { model: 'gpt-9-ultra-pro' }, 'model'],
      // Codex relays the API refusing the effort for the model.
      ['{"type":"error","error":{"message":"Unsupported value: \'minimal\' is not supported with the \'gpt-6-astra\' model. Supported values are: \'low\', \'medium\', \'high\', \'xhigh\', and \'max\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}', { model: 'gpt-6-astra', effort: 'minimal' }, 'effort'],
      ['Model deepseek-flash does not support reasoning effort', { effort: 'max' }, 'effort'],
      // An alias the CLI names by its full id is the model it was given;
      // another model, or nothing given, is not.
      ['There\'s an issue with the selected model (claude-opus-9). It may not exist.', { model: 'opus' }, 'model'],
      ['There\'s an issue with the selected model (claude-opus-9). It may not exist.', { model: 'sonnet' }, null],
      ['There\'s an issue with the selected model (claude-opus-9). It may not exist.', {}, null],
      // Outages, quotas, rejected keys and the rest are never a refusal.
      ['503 Service Unavailable: model claude-opus-9 is unavailable', asked, null],
      ['401 Unauthorized: invalid api key for model claude-opus-9', asked, null],
      ['Claude AI usage limit reached|1763600400', asked, null],
      ['stopped', asked, null],
      ['', asked, null],
    ]) {
      assert.equal(refusedSetting(message, given), expected, message);
    }
  });
});

describe('WorkerSettings', () => {
  it('follows the router until set, and takes the router\'s model only on the router\'s runtime', () => {
    const { settings, state } = settingsWith();
    assert.equal(settings.configuredRuntime(), null);
    assert.equal(settings.preferred(), 'codex');
    assert.deepEqual(settings.modelFor('codex'), { model: 'gpt-5.6-sol', effort: 'medium', modelSource: 'router', effortSource: 'router' });
    assert.deepEqual(settings.modelFor('pi'), { model: null, effort: null, modelSource: 'default', effortSource: 'default' });
    settings.setRuntime('pi');
    settings.setModel('pi', 'volcengine-ark/ep-1');
    settings.setEffort('pi', 'high');
    assert.equal(settings.preferred(), 'pi');
    assert.deepEqual(settings.modelFor('pi'), { model: 'volcengine-ark/ep-1', effort: 'high', modelSource: 'set', effortSource: 'set' });
    // The router moving elsewhere leaves workers where they were set.
    state.router = { runtime: 'dsh', model: 'deepseek/x', effort: 'high' };
    assert.equal(settings.preferred(), 'pi');
    settings.setRuntime(null);
    assert.equal(settings.preferred(), 'dsh');
    // A runtimes' bare alias as model is no model (the router's "codex").
    state.router = { runtime: 'codex', model: 'codex', effort: '' };
    assert.equal(settings.modelFor('codex').model, null);
    assert.throws(() => settings.setRuntime('opencode'), /workers do not run on opencode/);
  });

  it('runs workers on agy, whose model id names its effort', () => {
    const { settings } = settingsWith({ router: { runtime: 'agy', model: 'gemini-4-hydrogen-low', effort: '' } });
    settings.setRuntime('agy');
    assert.equal(settings.preferred(), 'agy');
    assert.equal(settings.modelFor('agy').model, 'gemini-4-hydrogen-low');
    assert.deepEqual(settings.efforts('agy'), [], 'no effort apart from the model');
  });

  it('follows a Qoder router and permits Qoder as a worker runtime and fallback', () => {
    const { settings } = settingsWith({ router: { runtime: 'qoder', model: 'auto', effort: '' }, config: { fallbackRuntime: 'pi' } });
    assert.equal(settings.forNewWork(), 'qoder');
    assert.equal(settings.modelFor('qoder').model, 'auto');
    assert.deepEqual(settings.efforts('qoder'), []);
    settings.setRuntime('pi');
    settings.setFallback('qoder');
    assert.equal(settings.fallback(), 'qoder');
    assert.equal(settings.switchTarget('pi'), 'qoder');
  });

  it('sends new work and moving tasks past a runtime whose quota ran out, and back once the pause is over', () => {
    const { settings, clock } = settingsWith({ config: { fallbackRuntime: 'pi' } });
    assert.equal(settings.fallback(), 'pi');
    assert.equal(settings.fallbackSource(), 'config');
    assert.equal(settings.forNewWork(), 'codex');
    assert.equal(settings.switchTarget('codex'), 'pi');
    settings.markUnavailable('codex', 'usage limit');
    assert.deepEqual(settings.unavailable('codex'), { until: clock.now + WORKER_RUNTIME_COOLDOWN_MS, reason: 'usage limit' });
    assert.equal(settings.forNewWork(), 'pi');
    // A task on pi that must move has nowhere to go: codex is out.
    assert.equal(settings.switchTarget('pi'), null);
    clock.now += WORKER_RUNTIME_COOLDOWN_MS + 1;
    assert.equal(settings.unavailable('codex'), null);
    assert.equal(settings.forNewWork(), 'codex');
    // The preferred runtime comes first: workers moved to claude by hand.
    settings.setRuntime('claude');
    assert.equal(settings.switchTarget('codex'), 'claude');
    assert.equal(settings.switchTarget('claude'), 'pi');
    // Choosing a runtime by hand clears its pause.
    settings.markUnavailable('claude', 'quota');
    settings.setRuntime('claude');
    assert.equal(settings.unavailable('claude'), null);
    // The fallback: the router's backup where workers run, set, or off.
    assert.equal(settingsWith({ config: { fallbackRuntime: 'dsh' } }).settings.fallback(), 'dsh');
    settings.setFallback('traex');
    assert.deepEqual([settings.fallback(), settings.fallbackSource(), settings.switchTarget('claude')], ['traex', 'set', 'traex']);
    settings.setFallback('off');
    assert.deepEqual([settings.fallback(), settings.fallbackSource(), settings.switchTarget('claude')], [null, 'off', null]);
  });

  it('lands a task asked onto a runtime that is out where a task leaving it would go', () => {
    const { settings } = settingsWith({ config: { fallbackRuntime: 'pi' } });
    for (const [out, expected] of [
      [[], 'claude'],
      // The workers' own first, though the fallback serves.
      [['claude'], 'codex'],
      [['claude', 'codex'], 'pi'],
      // Nowhere to go: it stays, and fails there as any task would.
      [['claude', 'codex', 'pi'], 'claude'],
    ]) {
      for (const runtime of ['claude', 'codex', 'pi']) settings.clearUnavailable(runtime);
      for (const runtime of out) settings.markUnavailable(runtime, 'quota');
      assert.equal(settings.forNewWork('claude'), expected, `out: ${out.join(', ')}`);
    }
    // Not a worker runtime: the workers' own rule.
    settings.clearUnavailable('claude');
    settings.clearUnavailable('codex');
    assert.equal(settings.forNewWork('opencode'), 'codex');
    // agents[].taskWorkerChoice as the config has it: the daemon's config
    // carries it on unless the manifest turns it off (config.mjs), and a
    // persisted /worker override wins across restarts until reset.
    assert.equal(settings.defaultTaskChoice(), false);
    assert.equal(settings.taskChoiceValue(), '');
    assert.equal(settings.taskChoiceSource(), 'config');
    assert.equal(settings.taskChoice(), false);
    assert.equal(settingsWith({ config: { taskWorkerChoice: true } }).settings.taskChoice(), true);

    const persisted = settingsWith({ config: { taskWorkerChoice: false } });
    persisted.settings.setTaskChoice(true);
    assert.deepEqual([persisted.settings.taskChoice(), persisted.settings.taskChoiceValue(), persisted.settings.taskChoiceSource()], [true, 'on', 'on']);
    const restarted = new WorkerSettings({ store: persisted.store, config: { taskWorkerChoice: false }, router: () => persisted.state.router });
    assert.deepEqual([restarted.taskChoice(), restarted.taskChoiceValue(), restarted.taskChoiceSource()], [true, 'on', 'on']);
    restarted.setTaskChoice('off');
    assert.deepEqual([restarted.taskChoice(), restarted.taskChoiceValue(), restarted.taskChoiceSource()], [false, 'off', 'off']);
    restarted.setTaskChoice(null);
    assert.deepEqual([restarted.taskChoice(), restarted.taskChoiceValue(), restarted.taskChoiceSource()], [false, '', 'config']);
    assert.throws(() => restarted.setTaskChoice('maybe'), /invalid task choice/);
  });
});

describe('worker settings actions', () => {
  it('persists slot overrides, clears them back to instance defaults and pumps queued work', async () => {
    const { settings } = settingsWith({ config: { workerSlots: 3, workerReservedSlots: 1 } });
    let pumped = 0;
    const tasks = {
      slots: 3, reservedSlots: 1, pump: () => { pumped += 1; },
      overview: () => ({ live: [], slots: { used: 0, of: 3, reserved: 0, reservedOf: 1 } }),
    };
    assert.deepEqual(settings.slotOverrides(), { slots: null, reservedSlots: null });
    assert.deepEqual(settings.limits({ slots: 3, reservedSlots: 1 }), { slots: 3, reservedSlots: 1 });

    const set = await applyWorkerSetting('limits', { slots: '5', reservedSlots: '2' }, { settings, tasks });
    assert.equal(set.ok, true);
    assert.match(set.text, /常规 5、跟进预留 2/);
    assert.deepEqual(settings.slotOverrides(), { slots: 5, reservedSlots: 2 });
    assert.deepEqual(settings.limits({ slots: 3, reservedSlots: 1 }), { slots: 5, reservedSlots: 2 });
    assert.equal(pumped, 1, 'a raised limit starts queued tasks at once');

    const cleared = await applyWorkerSetting('limits', { slots: 'default', reservedSlots: '0' }, { settings, tasks });
    assert.equal(cleared.ok, true);
    assert.deepEqual(settings.slotOverrides(), { slots: null, reservedSlots: 0 });
    assert.deepEqual(settings.limits({ slots: 3, reservedSlots: 1 }), { slots: 3, reservedSlots: 0 });
    assert.equal(pumped, 2);

    for (const [value, pattern] of [
      [{ slots: '0' }, /槽位数要是 1 到 64 的整数/],
      [{ slots: '65' }, /槽位数要是 1 到 64 的整数/],
      [{ slots: 'many' }, /槽位数要是 1 到 64 的整数/],
      [{ reservedSlots: '-1' }, /跟进预留要是 0 到 64 的整数/],
      [{ reservedSlots: '65' }, /跟进预留要是 0 到 64 的整数/],
      [{ slots: '4', reservedSlots: 'x' }, /跟进预留要是 0 到 64 的整数/],
    ]) {
      const bad = await applyWorkerSetting('limits', value, { settings, tasks });
      assert.equal(bad.ok, false, JSON.stringify(value));
      assert.match(bad.text, pattern);
    }
    // A rejected pair changes neither count.
    assert.deepEqual(settings.slotOverrides(), { slots: null, reservedSlots: 0 });
    assert.equal(pumped, 2);
  });

  it('sets the worker fallback runtime, turns it off, and restores the config default', async () => {
    const { settings } = settingsWith({ config: { fallbackRuntime: 'pi' } });
    assert.match((await applyWorkerSetting('fallback', 'off', { settings })).text, /关闭/);
    assert.deepEqual([settings.fallback(), settings.fallbackSource(), settings.fallbackValue()], [null, 'off', 'off']);

    settings.markUnavailable('traex', 'quota');
    assert.equal((await applyWorkerSetting('fallback', 'tra', { settings })).ok, true);
    assert.deepEqual([settings.fallback(), settings.fallbackSource(), settings.fallbackValue()], ['traex', 'set', 'traex']);
    assert.equal(settings.unavailable('traex'), null, 'choosing a fallback by hand clears its pause');

    assert.match((await applyWorkerSetting('fallback', 'router', { settings })).text, /恢复默认：pi/);
    assert.deepEqual([settings.fallback(), settings.fallbackSource(), settings.fallbackValue()], ['pi', 'config', '']);

    const bad = await applyWorkerSetting('fallback', 'opencode', { settings });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /worker 不能运行在 opencode 上/);
    assert.equal(settings.fallback(), 'pi');
  });

  it('toggles taskChoice and restores the config default', async () => {
    const { settings, store, state } = settingsWith({ config: { taskWorkerChoice: false } });
    const on = await applyWorkerSetting('taskChoice', 'on', { settings });
    assert.equal(on.ok, true);
    assert.match(on.text, /已开启并持久化/);
    assert.deepEqual([settings.taskChoice(), settings.taskChoiceValue(), settings.taskChoiceSource()], [true, 'on', 'on']);

    // Survives a new WorkerSettings reading the same store.
    const reloaded = new WorkerSettings({ store, config: { taskWorkerChoice: false }, router: () => state.router });
    assert.equal(reloaded.taskChoice(), true);

    const off = await applyWorkerSetting('taskChoice', 'off', { settings: reloaded });
    assert.equal(off.ok, true);
    assert.match(off.text, /已关闭并持久化/);
    assert.deepEqual([reloaded.taskChoice(), reloaded.taskChoiceValue(), reloaded.taskChoiceSource()], [false, 'off', 'off']);

    const reset = await applyWorkerSetting('taskChoice', 'default', { settings: reloaded });
    assert.equal(reset.ok, true);
    assert.match(reset.text, /已恢复默认（关，来自 config\.json）/);
    assert.deepEqual([reloaded.taskChoice(), reloaded.taskChoiceValue(), reloaded.taskChoiceSource()], [false, '', 'config']);

    const bad = await applyWorkerSetting('taskChoice', 'maybe', { settings: reloaded });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /不支持的按任务指定模型选项/);
  });

  it('says worker settings are owner-only and points at the /worker card', async () => {
    const ownerOnly = await applyWorkerSetting('runtime', 'pi', { settings: null });
    assert.equal(ownerOnly.ok, false);
    assert.match(ownerOnly.text, /\/worker/);
    const { settings } = settingsWith();
    const bad = await applyWorkerSetting('runtime', 'opencode', { settings });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /worker 不能运行在 opencode 上/);
    assert.match((await applyWorkerSetting('runtime', 'pi', { settings })).text, /后台 worker 的 Runtime 已设为 pi/);
  });
});
