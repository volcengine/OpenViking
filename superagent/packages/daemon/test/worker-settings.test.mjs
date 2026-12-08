// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WorkerSettings, WORKER_RUNTIME_COOLDOWN_MS, classifyWorkerFailure } from '../src/worker-settings.mjs';
import { applyWorkerSetting } from '../src/worker-settings-actions.mjs';
import { applySettings, currentSettings } from '../src/settings-card.mjs';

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
});

describe('worker settings from the runtime card', () => {
  const tasks = { overview: () => ({ live: [{ runtime: 'codex' }, { runtime: 'pi' }] }) };
  const router = { runtime: 'codex', snapshot: async () => ({ runtime: 'codex', models: [{ id: 'gpt-6-astra' }] }) };

  it('applies the worker runtime, model and effort independently of the router', async () => {
    const { settings, state } = settingsWith();
    const apply = (name, value) => applyWorkerSetting(name, value, { settings, tasks, router });
    const result = await applySettings({
      interaction: {
        value: { draft: { router: 'codex', worker: 'pi' }, seen: JSON.stringify(currentSettings(state.router, settings)) },
        form: { worker_model: 'volcengine-ark/ep-2', worker_effort: 'high' },
      },
      snapshot: state.router, settings, run: () => assert.fail('router settings should not change'), runWorkers: apply,
    });
    assert.equal(result.stale, false);
    assert.deepEqual(result.steps.map(({ ok }) => ok), [true, true, true]);
    assert.equal(settings.preferred(), 'pi');
    assert.deepEqual(settings.own('pi'), { model: 'volcengine-ark/ep-2', effort: 'high' });
    assert.equal((await apply('runtime', 'router')).ok, true);
    assert.equal((await apply('model', 'gpt-6-astra')).ok, true);
    assert.equal(settings.modelFor('codex').model, 'gpt-6-astra');
  });
});
