// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WORKER_CARD, applyWorkerCard, nextWorkerDraft, settledWorkerCard, workerCard, workerCurrent, workerOverview } from '../src/worker-card.mjs';
import { applyWorkerSetting } from '../src/worker-settings-actions.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';

const CATALOGS = {
  codex: [{ id: 'gpt-5.6-sol', efforts: ['low', 'medium'] }, { id: 'gpt-6-astra', efforts: ['low', 'medium', 'high'] }],
  claude: [{ id: 'sonnet', efforts: ['low', 'medium'] }, { id: 'opus', efforts: ['low', 'medium', 'high'] }],
  pi: [{ id: 'volcengine-ark/ep-1', efforts: ['off', 'high'] }],
  traex: [{ id: 'Seed-Evolving', efforts: ['medium'] }],
};

function snapshotFor(overrides = {}) {
  return { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium', catalogs: CATALOGS, ...overrides };
}

function settingsOn({ router = { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium' }, config = {}, stored = {} } = {}) {
  const values = new Map(Object.entries(stored));
  const store = {
    getSetting: (key) => values.get(`worker_${key}`) ?? '',
    setSetting: (key, value) => values.set(`worker_${key}`, value),
  };
  return new WorkerSettings({ store, config, router: () => router });
}

function tasksMock({ slots = { used: 2, of: 3, reserved: 1, reservedOf: 1 }, live = [{ status: 'queued' }], pump = () => {} } = {}) {
  return { slots: slots.of, reservedSlots: slots.reservedOf, pump, overview: () => ({ live, slots }) };
}

function selects(card) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.tag === 'select_static') {
      found.push({
        name: node.name ?? null, initial: node.initial_option, disabled: Boolean(node.disabled),
        options: node.options.map((option) => ({ value: option.value, label: option.text.content })),
      });
    }
    Object.values(node).forEach(walk);
  };
  walk(card);
  return found;
}

const selectNamed = (card, name) => selects(card).find((entry) => entry.name === name);

function findControl(node, test) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findControl(item, test);
      if (found) return found;
    }
    return null;
  }
  if (test(node)) return node;
  for (const value of Object.values(node)) {
    const found = findControl(value, test);
    if (found) return found;
  }
  return null;
}

const applyButton = (card) => findControl(card, (node) => node.tag === 'button' && node.name === 'apply');
const runtimeSelect = (card) => selectNamed(card, 'worker_runtime');
const runtimeChoice = (card) => findControl(card, (node) => node.tag === 'select_static' && node.name === 'worker_runtime').behaviors[0].value;

function markdownText(card) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.content === 'string') found.push(node.content);
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'content') walk(value);
    }
  };
  walk(card);
  return found.join('\n');
}

describe('worker card', () => {
  it('draws the overview, the settings controls and no /runtime redirect', () => {
    const settings = settingsOn();
    const card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.deepEqual(card.config, { update_multi: true });
    assert.equal(card.header.title.content, 'Worker 设置');
    assert.equal(card.header.template, 'indigo');
    assert.deepEqual(selects(card).map(({ name }) => name),
      ['worker_runtime', 'worker_model', 'worker_effort', 'worker_fallback', 'worker_slots', 'worker_reserved', 'worker_task_choice']);
    assert.doesNotMatch(JSON.stringify(card), /\/runtime/);

    const runtime = runtimeSelect(card);
    assert.equal(runtime.initial, 'router');
    assert.deepEqual(runtime.options[0], { value: 'router', label: '跟随 Router（codex）' });
    assert.deepEqual(runtime.options.slice(1).map(({ value }) => value),
      ['codex', 'traex', 'claude', 'pi', 'dsh', 'qoder', 'agy']);

    assert.equal(selectNamed(card, 'worker_model').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_model').options.map(({ label }) => label),
      ['gpt-5.6-sol', 'gpt-5.6-sol', 'gpt-6-astra']);
    assert.equal(selectNamed(card, 'worker_effort').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_effort').options[0], { value: 'default', label: 'medium' });
    assert.equal(selectNamed(card, 'worker_fallback').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_fallback').options[0], { value: 'default', label: '默认（未设置）' });
    assert.equal(selectNamed(card, 'worker_slots').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_slots').options[0], { value: 'default', label: '默认（3）' });
    assert.deepEqual(selectNamed(card, 'worker_slots').options.slice(1).map(({ value }) => value),
      ['1', '2', '3', '4', '5', '6', '7', '8']);
    assert.equal(selectNamed(card, 'worker_reserved').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_reserved').options[0], { value: 'default', label: '默认（1）' });
    assert.deepEqual(selectNamed(card, 'worker_reserved').options.slice(1).map(({ value }) => value),
      ['0', '1', '2', '3', '4']);
    assert.equal(selectNamed(card, 'worker_task_choice').initial, 'default');
    assert.deepEqual(selectNamed(card, 'worker_task_choice').options, [
      { value: 'default', label: '默认（关）' },
      { value: 'on', label: '开' },
      { value: 'off', label: '关' },
    ]);

    const text = markdownText(card);
    assert.match(text, /<font color='grey'>常规槽位<\/font>\n\*\*2 \/ 3\*\*/);
    assert.match(text, /<font color='grey'>跟进预留<\/font>\n\*\*1 \/ 1\*\*/);
    assert.match(text, /<font color='grey'>新任务 Runtime<\/font>　跟随 Router（codex）/);
    assert.match(text, /<font color='grey'>模型<\/font>　gpt-5.6-sol/);
    assert.match(text, /<font color='grey'>推理档位<\/font>　medium/);
    assert.match(text, /<font color='grey'>按任务指定模型<\/font>　关/);
    assert.match(text, /\/tasks 查看任务 · \/worker 修改设置/);
    assert.match(text, /槽位下拉只列常用值；要设更大范围，用文本 \/worker slots <1–64> \[reserved <0–64>\]/);
    assert.equal(applyButton(card).behaviors[0].value[WORKER_CARD], 'apply');
  });

  it('shows the worker\'s own runtime, model and effort, and follows the router only on its runtime', () => {
    const router = { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium' };
    const settings = settingsOn({ router });
    settings.setRuntime('claude');
    settings.setModel('claude', 'opus');
    settings.setEffort('claude', 'high');
    const card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock(), defaults: { slots: 3, reservedSlots: 1 } });
    assert.equal(runtimeSelect(card).initial, 'claude');
    assert.equal(selectNamed(card, 'worker_model').initial, 'opus');
    assert.deepEqual(selectNamed(card, 'worker_model').options.map(({ value }) => value), ['default', 'sonnet', 'opus']);
    assert.equal(selectNamed(card, 'worker_model').options[0].label, 'CLI 默认');
    assert.equal(selectNamed(card, 'worker_effort').initial, 'high');
    assert.deepEqual(selectNamed(card, 'worker_effort').options[0], { value: 'default', label: 'CLI 默认' });
    assert.deepEqual(selectNamed(card, 'worker_effort').options.slice(1).map(({ value }) => value),
      ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(selectNamed(card, 'worker_model').disabled, false);
    assert.equal(selectNamed(card, 'worker_effort').disabled, false);

    // Pi's runtime selector ("pi") is not offered as a model; the router's
    // effort is still inherited when the worker follows the same runtime.
    const pi = settingsOn({ router: { runtime: 'pi', model: 'pi', effort: 'high' } });
    const piCard = workerCard({
      snapshot: snapshotFor({ runtime: 'pi', model: 'pi', resolvedModel: 'volcengine-ark/ep-1', effort: 'high',
        catalogs: { pi: CATALOGS.pi } }),
      settings: pi, tasks: tasksMock(),
    });
    assert.equal(selectNamed(piCard, 'worker_model').options[0].label, 'CLI 默认');
    assert.deepEqual(selectNamed(piCard, 'worker_model').options.map(({ value }) => value), ['default', 'volcengine-ark/ep-1']);
    assert.equal(selectNamed(piCard, 'worker_effort').options[0].label, 'high');
  });

  it('disables effort on agy, whose model id names its effort', () => {
    const settings = settingsOn({ router: { runtime: 'agy', model: 'gemini-4-hydrogen-low', effort: '' } });
    settings.setRuntime('agy');
    settings.setModel('agy', 'gemini-4-hydrogen-low');
    const card = workerCard({
      snapshot: snapshotFor({ runtime: 'agy', model: 'gemini-4-hydrogen-low', effort: '', catalogs: { agy: [{ id: 'gemini-4-hydrogen-low', efforts: [] }] } }),
      settings, tasks: tasksMock(),
    });
    assert.equal(selectNamed(card, 'worker_model').initial, 'gemini-4-hydrogen-low');
    assert.equal(selectNamed(card, 'worker_effort').disabled, true);
    assert.deepEqual(selectNamed(card, 'worker_effort').options, [{ value: 'default', label: 'CLI 默认' }]);
  });

  it('shows the saved fallback and slot overrides, keeping their defaults named', () => {
    const settings = settingsOn({ config: { workerSlots: 6, workerReservedSlots: 2, fallbackRuntime: 'pi' } });
    let card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock({ slots: { used: 0, of: 6, reserved: 0, reservedOf: 2 } }) });
    assert.equal(selectNamed(card, 'worker_fallback').initial, 'default');
    assert.equal(selectNamed(card, 'worker_fallback').options[0].label, '默认（pi）');
    assert.equal(selectNamed(card, 'worker_slots').options[0].label, '默认（6）');
    assert.equal(selectNamed(card, 'worker_reserved').options[0].label, '默认（2）');

    settings.setFallback('off');
    card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_fallback').initial, 'off');
    settings.setFallback('traex');
    card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_fallback').initial, 'traex');

    settings.setSlots(5, 0);
    card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_slots').initial, '5');
    assert.equal(selectNamed(card, 'worker_reserved').initial, '0');

    // A stored override outside the offered range is still shown and can be kept.
    settings.setSlots(20, 9);
    card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_slots').initial, '20');
    assert.ok(selectNamed(card, 'worker_slots').options.some(({ value }) => value === '20'));
    assert.equal(selectNamed(card, 'worker_reserved').initial, '9');
    assert.ok(selectNamed(card, 'worker_reserved').options.some(({ value }) => value === '9'));

    const withTaskChoiceDefault = settingsOn({ config: { taskWorkerChoice: true } });
    card = workerCard({ snapshot: snapshotFor(), settings: withTaskChoiceDefault, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_task_choice').initial, 'default');
    assert.equal(selectNamed(card, 'worker_task_choice').options[0].label, '默认（开）');
    assert.match(markdownText(card), /<font color='grey'>按任务指定模型<\/font>　开：router 可为单个任务指定 Runtime、模型和档位/);

    withTaskChoiceDefault.setTaskChoice(false);
    card = workerCard({ snapshot: snapshotFor(), settings: withTaskChoiceDefault, tasks: tasksMock() });
    assert.equal(selectNamed(card, 'worker_task_choice').initial, 'off');
    assert.match(markdownText(card), /<font color='grey'>按任务指定模型<\/font>　关（已在 \/worker 设置中关闭）/);
  });

  it('warns when the worker cannot run on the selected runtime or the preferred runtime is paused', () => {
    const unsupported = settingsOn({ router: { runtime: 'opencode', model: '', effort: '' } });
    const bad = workerCard({ snapshot: snapshotFor({ runtime: 'opencode', model: '', effort: '' }), settings: unsupported, tasks: tasksMock() });
    assert.equal(bad.header.template, 'orange');
    assert.match(markdownText(bad), /请为 Worker 选择可用的 Runtime/);
    assert.equal(selectNamed(bad, 'worker_model').disabled, true);
    assert.equal(selectNamed(bad, 'worker_effort').disabled, true);
    assert.match(markdownText(bad), /Worker 不能运行在 opencode 上/);

    const paused = settingsOn({ config: { fallbackRuntime: 'claude' } });
    paused.setRuntime('codex');
    paused.markUnavailable('codex', 'quota');
    const card = workerCard({ snapshot: snapshotFor(), settings: paused, tasks: tasksMock() });
    assert.equal(card.header.template, 'orange');
    const text = markdownText(card);
    assert.match(text, /首选 Runtime 暂停接单，新任务优先使用备选/);
    assert.match(text, /<font color='grey'>新任务 Runtime<\/font>　claude/);
    assert.match(text, /<font color='grey'>首选 Runtime<\/font>　codex/);
    assert.match(text, /<font color='grey'>备选 Runtime<\/font>　claude/);
    const overview = workerOverview({ snapshot: snapshotFor(), settings: paused, tasks: tasksMock() });
    assert.deepEqual(overview.routing.find(([label]) => label === '新任务 Runtime'), ['新任务 Runtime', 'claude']);
  });

  it('lists the configured worker profiles, marking ones that could not load', () => {
    const none = workerOverview({ snapshot: snapshotFor(), settings: settingsOn(), tasks: tasksMock() });
    assert.deepEqual(none.routing.find(([label]) => label === 'Worker Profiles'),
      ['Worker Profiles', '未配置（控制台 Instance settings → Worker Profiles 添加）']);

    // A profile whose file could not load sits only in unavailableWorkerProfiles:
    // the two lists are mutually exclusive (config.mjs).
    const settings = settingsOn({ config: {
      workerProfiles: [
        { id: 'backend', description: 'Server changes.', runtime: 'claude' },
      ],
      unavailableWorkerProfiles: [{ id: 'data', reason: 'instructions file not found' }],
    } });
    const overview = workerOverview({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.deepEqual(overview.routing.find(([label]) => label === 'Worker Profiles'),
      ['Worker Profiles', 'backend、data（暂不可用）']);
    const card = workerCard({ snapshot: snapshotFor(), settings, tasks: tasksMock() });
    assert.match(markdownText(card), /<font color='grey'>Worker Profiles<\/font>　backend、data（暂不可用）/);

    // Every profile failing to load still names them all, not 未配置.
    const allFailed = settingsOn({ config: {
      workerProfiles: [],
      unavailableWorkerProfiles: [
        { id: 'data', reason: 'instructions file not found' },
        { id: 'ml', reason: 'instructions file not found' },
      ],
    } });
    const failedOverview = workerOverview({ snapshot: snapshotFor(), settings: allFailed, tasks: tasksMock() });
    assert.deepEqual(failedOverview.routing.find(([label]) => label === 'Worker Profiles'),
      ['Worker Profiles', 'data（暂不可用）、ml（暂不可用）']);
  });

  it('pages a long model catalog, pinning the default and the saved model', () => {
    const models = Array.from({ length: 310 }, (_, i) => ({ id: `model-${String(i).padStart(3, '0')}`, efforts: ['high'] }));
    const settings = settingsOn({ router: { runtime: 'claude', model: 'sonnet', effort: '' } });
    settings.setModel('claude', 'model-250');
    const snapshot = snapshotFor({ runtime: 'claude', model: 'sonnet', effort: '', catalogs: { claude: models } });
    const card = workerCard({ snapshot, settings, tasks: tasksMock() });
    const first = selectNamed(card, 'worker_model');
    assert.ok(first.options.length <= 32, `first page has ${first.options.length} options`);
    assert.deepEqual(first.options.slice(0, 2).map(({ value }) => value), ['default', 'model-250']);
    assert.equal(first.initial, 'model-250');
    assert.match(markdownText(card), /Worker 模型 1\/11/);
    assert.match(markdownText(card), /翻页会重置未提交的表单选项，请先翻页再选择。/);

    const next = findControl(card, (node) => node.tag === 'button' && node.text?.content === '下一页');
    assert.ok(next, 'a next page button');
    const callback = next.behaviors[0].value;
    assert.equal(callback[WORKER_CARD], 'runtime');
    assert.equal(callback.side, 'worker');
    assert.equal(callback.page, 1);
    const draft = nextWorkerDraft({ value: callback }, null);
    assert.deepEqual(draft, { runtime: 'router', workerPage: 1 });
    const second = workerCard({ snapshot, settings, tasks: tasksMock(), draft, seen: callback.seen });
    const secondModel = selectNamed(second, 'worker_model');
    assert.ok(secondModel.options.length <= 32);
    assert.deepEqual(secondModel.options.slice(0, 2).map(({ value }) => value), ['default', 'model-250']);
    assert.notDeepEqual(secondModel.options.map(({ value }) => value), first.options.map(({ value }) => value));
    assert.match(markdownText(second), /Worker 模型 2\/11/);
    // Previous from the first page wraps to the last; a page value out of range clamps.
    const prev = findControl(card, (node) => node.tag === 'button' && node.text?.content === '上一页');
    assert.equal(prev.behaviors[0].value.page, 10);
    const last = workerCard({ snapshot, settings, tasks: tasksMock(), draft: { runtime: 'router', workerPage: 99 }, seen: callback.seen });
    assert.match(markdownText(last), /Worker 模型 11\/11/);
  });

  it('keeps the runtime selection and page transitions in the draft', () => {
    assert.deepEqual(nextWorkerDraft({ value: { draft: { runtime: 'router' }, page: 2 } }), { runtime: 'router', workerPage: 2 });
    assert.deepEqual(nextWorkerDraft({ value: { draft: { runtime: 'router' } }, option: 'router' }), { runtime: 'router' });
    assert.equal(nextWorkerDraft({ value: { draft: { runtime: 'router' } }, option: 'opencode' }), null);
    assert.equal(nextWorkerDraft({ value: { draft: { runtime: 'router' }, page: -1 } }), null);
    assert.deepEqual(nextWorkerDraft({ value: { draft: { runtime: 'router' } }, option: 'pi' }, { runtime: 'codex', workerPage: 3 }), { runtime: 'pi' });
  });
});

describe('applying the worker card', () => {
  function routerObject() {
    return {
      runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium',
      snapshot: async () => ({ runtime: 'codex', models: CATALOGS.codex }),
    };
  }

  it('applies runtime, model, effort, fallback and both slot counts independently of the router', async () => {
    const router = routerObject();
    const settings = settingsOn({ router, config: { workerSlots: 3, workerReservedSlots: 1, fallbackRuntime: 'pi' } });
    let pumped = 0;
    const tasks = tasksMock({ pump: () => { pumped += 1; } });
    const snapshot = snapshotFor();
    const seen = JSON.stringify(workerCurrent(snapshot, settings));
    const result = await applyWorkerCard({
      snapshot, settings, tasks,
      interaction: {
        value: { [WORKER_CARD]: 'apply', draft: { runtime: 'claude' }, seen },
        form: { worker_model: 'opus', worker_effort: 'high', worker_fallback: 'off', worker_slots: '5', worker_reserved: '2', worker_task_choice: 'on' },
      },
      runWorkers: (name, value) => applyWorkerSetting(name, value, { settings, tasks, router }),
    });
    assert.equal(result.stale, false);
    assert.deepEqual(result.steps.map(({ label, ok }) => [label, ok]),
      [['worker Runtime', true], ['worker 模型', true], ['worker 推理档位', true], ['worker 备选 Runtime', true], ['worker 槽位', true], ['按任务指定模型', true]]);
    assert.deepEqual(result.skipped, []);
    assert.equal(settings.preferred(), 'claude');
    assert.deepEqual(settings.own('claude'), { model: 'opus', effort: 'high' });
    assert.equal(settings.modelFor('codex').model, 'gpt-5.6-sol', 'the router runtime keeps following the router');
    assert.deepEqual([settings.fallback(), settings.fallbackSource()], [null, 'off']);
    assert.deepEqual(settings.slotOverrides(), { slots: 5, reservedSlots: 2 });
    assert.deepEqual([settings.taskChoice(), settings.taskChoiceSource()], [true, 'on']);
    assert.equal(pumped, 1);

    const settled = settledWorkerCard({ ...result, snapshot, settings, tasks });
    assert.equal(settled.header.title.content, '设置已应用');
    assert.match(markdownText(settled), /✅ \*\*worker Runtime\*\*/);
    assert.match(markdownText(settled), /✅ \*\*按任务指定模型\*\*/);
    assert.match(markdownText(settled), /<font color='grey'>新任务 Runtime<\/font>　claude/);
    assert.match(markdownText(settled), /<font color='grey'>按任务指定模型<\/font>　开：router 可为单个任务指定 Runtime、模型和档位/);
  });

  it('clears model, effort, fallback and slot overrides back to their defaults', async () => {
    const router = routerObject();
    const settings = settingsOn({ router, config: { workerSlots: 3, workerReservedSlots: 1, fallbackRuntime: 'pi' } });
    settings.setRuntime('claude');
    settings.setModel('claude', 'opus');
    settings.setEffort('claude', 'high');
    settings.setFallback('traex');
    settings.setSlots(5, 2);
    settings.setTaskChoice(true);
    let pumped = 0;
    const tasks = tasksMock({ pump: () => { pumped += 1; } });
    const snapshot = snapshotFor();
    const seen = JSON.stringify(workerCurrent(snapshot, settings));
    const result = await applyWorkerCard({
      snapshot, settings, tasks,
      interaction: {
        value: { [WORKER_CARD]: 'apply', draft: { runtime: 'claude' }, seen },
        form: { worker_model: 'default', worker_effort: 'default', worker_fallback: 'default', worker_slots: 'default', worker_reserved: 'default', worker_task_choice: 'default' },
      },
      runWorkers: (name, value) => applyWorkerSetting(name, value, { settings, tasks, router }),
    });
    assert.deepEqual(result.steps.map(({ label, ok }) => [label, ok]),
      [['worker 模型', true], ['worker 推理档位', true], ['worker 备选 Runtime', true], ['worker 槽位', true], ['按任务指定模型', true]]);
    assert.deepEqual(settings.own('claude'), { model: '', effort: '' });
    assert.deepEqual([settings.fallback(), settings.fallbackSource()], ['pi', 'config']);
    assert.deepEqual(settings.slotOverrides(), { slots: null, reservedSlots: null });
    assert.deepEqual([settings.taskChoice(), settings.taskChoiceSource()], [false, 'config']);
    assert.equal(pumped, 1);
  });

  it('does nothing for an unchanged card and refuses a stale one', async () => {
    const settings = settingsOn({ router: routerObject() });
    const snapshot = snapshotFor();
    const seen = JSON.stringify(workerCurrent(snapshot, settings));
    const unchanged = await applyWorkerCard({
      snapshot, settings, tasks: tasksMock(),
      interaction: { value: { [WORKER_CARD]: 'apply', draft: { runtime: 'router' }, seen },
        form: { worker_model: 'default', worker_effort: 'default', worker_fallback: 'default', worker_slots: 'default', worker_reserved: 'default', worker_task_choice: 'default' } },
      runWorkers: () => assert.fail('nothing changed'),
    });
    assert.deepEqual(unchanged, { stale: false, steps: [], skipped: [] });

    // Another command changed a worker setting after the card was drawn.
    settings.setModel('codex', 'gpt-6-astra');
    const stale = await applyWorkerCard({
      snapshot, settings, tasks: tasksMock(),
      interaction: { value: { [WORKER_CARD]: 'apply', draft: { runtime: 'claude' }, seen }, form: { worker_effort: 'high' } },
      runWorkers: () => assert.fail('a stale card must not change anything'),
    });
    assert.deepEqual(stale, { stale: true, steps: [] });

    // taskChoice changed after the card was drawn.
    const tcSettings = settingsOn({ router: routerObject() });
    const tcSeen = JSON.stringify(workerCurrent(snapshot, tcSettings));
    tcSettings.setTaskChoice(true);
    const tcStale = await applyWorkerCard({
      snapshot, settings: tcSettings, tasks: tasksMock(),
      interaction: { value: { [WORKER_CARD]: 'apply', draft: { runtime: 'router' }, seen: tcSeen }, form: { worker_task_choice: 'off' } },
      runWorkers: () => assert.fail('a stale taskChoice card must not apply'),
    });
    assert.deepEqual(tcStale, { stale: true, steps: [] });

    // The router moved since the card was drawn.
    const other = settingsOn({ router: routerObject() });
    const oldSeen = JSON.stringify(workerCurrent(snapshot, other));
    const routerMoved = await applyWorkerCard({
      snapshot: snapshotFor({ runtime: 'claude', model: 'sonnet', effort: '' }), settings: other, tasks: tasksMock(),
      interaction: { value: { [WORKER_CARD]: 'apply', draft: { runtime: 'router' }, seen: oldSeen }, form: {} },
      runWorkers: () => assert.fail('a stale router view must not apply'),
    });
    assert.deepEqual(routerMoved, { stale: true, steps: [] });
  });

  it('skips model and effort when its runtime change fails', async () => {
    const settings = settingsOn({ router: routerObject() });
    const snapshot = snapshotFor();
    const calls = [];
    const result = await applyWorkerCard({
      snapshot, settings, tasks: tasksMock(),
      interaction: {
        value: { [WORKER_CARD]: 'apply', draft: { runtime: 'claude' }, seen: JSON.stringify(workerCurrent(snapshot, settings)) },
        form: { worker_model: 'opus', worker_effort: 'high' },
      },
      runWorkers: (name, value) => {
        calls.push([name, value]);
        return { ok: false, text: 'runtime is unavailable' };
      },
    });
    assert.deepEqual(calls, [['runtime', 'claude']]);
    assert.deepEqual(result.steps, [{ label: 'worker Runtime', ok: false, text: 'runtime is unavailable' }]);
    assert.deepEqual(result.skipped, []);
    assert.equal(settings.preferred(), 'codex');
    const settled = settledWorkerCard({ ...result, snapshot, settings, tasks: tasksMock() });
    assert.match(markdownText(settled), /❌ \*\*worker Runtime\*\*　runtime is unavailable/);
  });

  it('applies the runtime chosen last from a stale form without its old model and effort values', async () => {
    const settings = settingsOn({ router: routerObject() });
    const snapshot = snapshotFor();
    const seen = JSON.stringify(workerCurrent(snapshot, settings));
    const calls = [];
    const result = await applyWorkerCard({
      snapshot, settings, tasks: tasksMock(), latest: { runtime: 'claude' },
      interaction: {
        value: { [WORKER_CARD]: 'apply', draft: { runtime: 'router' }, seen },
        form: { worker_model: 'gpt-6-astra', worker_effort: 'high' },
      },
      runWorkers: (name, value) => { calls.push([name, value]); return { ok: true, text: `ok ${name}` }; },
    });
    assert.deepEqual(calls, [['runtime', 'claude']]);
    assert.deepEqual(result.steps.map(({ label, ok }) => [label, ok]), [['worker Runtime', true]]);
    assert.deepEqual(result.skipped, ['worker']);
    const settled = settledWorkerCard({ ...result, snapshot, settings, tasks: tasksMock() });
    assert.match(JSON.stringify(settled), /worker 的模型和推理档位没有改/);
  });

  it('reports cancelled, partial, failed and stale settlements', () => {
    const settings = settingsOn();
    const snapshot = snapshotFor();
    const tasks = tasksMock();
    assert.equal(settledWorkerCard({ cancelled: true, snapshot, settings, tasks }).header.title.content, '已取消，设置没有修改');
    assert.equal(settledWorkerCard({ stale: true, snapshot, settings, tasks }).header.title.content, '设置已在别处修改，没有应用');
    assert.match(JSON.stringify(settledWorkerCard({ stale: true, snapshot, settings, tasks })), /重新发送 \/worker/);
    assert.equal(settledWorkerCard({ snapshot, settings, tasks }).header.title.content, '设置没有改动');
    assert.equal(settledWorkerCard({ snapshot, settings, tasks, steps: [{ label: 'a', ok: false, text: 'x' }] }).header.title.content, '设置未应用');
    assert.equal(settledWorkerCard({ snapshot, settings, tasks,
      steps: [{ label: 'a', ok: true, text: 'x' }, { label: 'b', ok: false, text: 'y' }] }).header.title.content, '设置部分未应用（1 项）');
  });
});

describe('worker card in the daemon', () => {
  const SNAP = snapshotFor();
  function harness({ owner = true, chatType = 'p2p', senderType = 'user' } = {}) {
    const edits = [];
    const activities = [];
    let failEdit = false;
    let pumped = 0;
    const router = {
      runtime: 'codex', model: 'gpt-5.6-sol', effort: 'medium',
      snapshot: async () => ({ runtime: 'codex', models: CATALOGS.codex }),
    };
    const settings = settingsOn({ router, config: { workerSlots: 3, workerReservedSlots: 1, fallbackRuntime: 'pi' } });
    const tasks = tasksMock({ pump: () => { pumped += 1; } });
    const daemon = {
      agentRuntime: { snapshot: async () => SNAP },
      workerSettings: settings, config: { workerSlots: 3, workerReservedSlots: 1 }, tasks, cardEditWaitMs: 0,
      connectors: { isOwner: () => owner, updateCard: async (id, card) => {
        if (failEdit) { failEdit = false; throw new Error('edit failed'); }
        edits.push(card);
      } },
      runtimesAvailableHere: () => null, workerDefaults: () => ({ slots: 3, reservedSlots: 1 }),
      recordSystemActivity(kind, fields) { activities.push({ kind, ...fields }); },
    };
    const handle = (interaction) => PersonalAgentDaemon.prototype.handleWorkerCard.call(daemon, {
      chatType, senderType, parentId: 'om_workercard', conversationKey: 'k', data: { interaction },
    });
    return { handle, edits, activities, settings, tasks, SNAP, failEdit: () => { failEdit = true; }, pumped: () => pumped };
  }

  it('redraws the card for a newly chosen runtime', async () => {
    const h = harness();
    const card = workerCard({ snapshot: SNAP, settings: h.settings, tasks: h.tasks });
    const choice = runtimeChoice(card);
    await h.handle({ value: choice, option: 'claude' });
    assert.equal(h.edits.length, 1);
    const drawn = h.edits[0];
    assert.equal(selectNamed(drawn, 'worker_runtime').initial, 'claude');
    assert.equal(selectNamed(drawn, 'worker_model').initial, 'default');
    assert.deepEqual(selectNamed(drawn, 'worker_model').options.map(({ value }) => value), ['default', 'sonnet', 'opus', 'haiku', 'fable']);
    assert.equal(drawn.config.update_multi, true);
  });

  it('applies the submitted form, records the outcome, and ignores later redraws', async () => {
    const h = harness();
    const card = workerCard({ snapshot: SNAP, settings: h.settings, tasks: h.tasks });
    const applyValue = applyButton(card).behaviors[0].value;
    await h.handle({
      value: { ...applyValue, [WORKER_CARD]: 'apply' },
      form: { worker_model: 'gpt-6-astra', worker_effort: 'high', worker_fallback: 'claude', worker_slots: '5', worker_reserved: '2', worker_task_choice: 'on' },
    });
    assert.equal(h.edits.length, 1);
    assert.equal(h.edits[0].header.title.content, '设置已应用');
    assert.deepEqual(h.settings.own('codex'), { model: 'gpt-6-astra', effort: 'high' });
    assert.equal(h.settings.fallback(), 'claude');
    assert.deepEqual(h.settings.slotOverrides(), { slots: 5, reservedSlots: 2 });
    assert.deepEqual([h.settings.taskChoice(), h.settings.taskChoiceSource()], [true, 'on']);
    assert.equal(h.pumped(), 1);
    assert.equal(h.activities.at(-1).summary.startsWith('/worker card →'), true);
    assert.equal(h.activities.at(-1).status, 'OK');

    // A settled card takes no further callbacks.
    await h.handle({ value: runtimeChoice(card), option: 'pi' });
    assert.equal(h.edits.length, 1);
  });

  it('keeps the card working when it could not be settled', async () => {
    const h = harness();
    const card = workerCard({ snapshot: SNAP, settings: h.settings, tasks: h.tasks });
    const cancel = findControl(card, (node) => node.tag === 'button' && node.name === 'cancel').behaviors[0].value;
    h.failEdit();
    await assert.rejects(h.handle({ value: cancel }), /edit failed/);
    await h.handle({ value: cancel });
    assert.equal(h.edits.length, 1);
    assert.equal(h.edits[0].header.title.content, '已取消，设置没有修改');
  });

  it('ignores the card from a group, a non-owner or a non-user sender', async () => {
    for (const options of [{ owner: false }, { chatType: 'group' }, { senderType: 'app' }]) {
      const h = harness(options);
      const card = workerCard({ snapshot: SNAP, settings: h.settings, tasks: h.tasks });
      await h.handle({ value: runtimeChoice(card), option: 'claude' });
      await h.handle({ value: { ...applyButton(card).behaviors[0].value, [WORKER_CARD]: 'apply' },
        form: { worker_slots: '5' } });
      assert.equal(h.edits.length, 0, JSON.stringify(options));
      assert.equal(h.settings.slotOverrides().slots, null);
    }
  });
});
