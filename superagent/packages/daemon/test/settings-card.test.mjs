// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applySettings, currentSettings, listenStatusText, nextDraft, redrawn, settingsCard, settledCard, statusCard } from '../src/settings-card.mjs';
import { discoverAgyModels, parseAgyModelsOutput, settingsModels, workerModels } from '../src/settings-models.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';

const CATALOG = [{ id: 'ollama/deepseek-v4.1-flash:1017', efforts: ['off', 'low', 'medium', 'high', 'max'] }];

function snapshotFor(overrides = {}) {
  return {
    runtime: 'pi', model: 'pi', resolvedModel: 'ollama/deepseek-v4.1-flash:1017', effort: 'high', models: [],
    catalogs: { pi: CATALOG },
    ...overrides,
  };
}

function settingsOn(router, stored = {}) {
  const values = new Map(Object.entries(stored));
  const store = {
    getSetting: (key) => values.get(`worker_${key}`) ?? '',
    setSetting: (key, value) => values.set(`worker_${key}`, value),
  };
  return new WorkerSettings({ store, router: () => router });
}

// Every select on the card, by name, with its options and initial value.
function selects(card) {
  const found = [];
  JSON.stringify(card, (key, value) => {
    if (value && value.tag === 'select_static') {
      found.push({ name: value.name ?? null, initial: value.initial_option,
        options: value.options.map((option) => ({ value: option.value, label: option.text.content })) });
    }
    return value;
  });
  return found;
}

// What runs now, per role: the runtime and the model (and effort). The form
// says it in one line of small print, an answered card on a grey strip.
function nowFacts(card) {
  const strip = card.body.elements.find((element) => element.tag === 'column_set' && element.background_style === 'grey');
  if (strip) {
    return Object.fromEntries(strip.columns.map((column) => {
      const [, who, runtime, detail] = /^<font color='grey'>(.*)<\/font>\n\*\*(.*)\*\*\n(.*)$/.exec(column.elements[0].content);
      return [who, { runtime, detail }];
    }));
  }
  const line = card.body.elements.find((element) => element.tag === 'div' && element.text.content.startsWith('当前　')).text.content;
  return Object.fromEntries(line.split('　').slice(1).map((part) => {
    const [, who, runtime, detail] = /^(\S+) (.*?) · (.*)$/.exec(part);
    return [who, { runtime, detail }];
  }));
}

// The label/value lines a card shows under its now strip (factLines), one
// list per block.
function factBlocks(card) {
  return card.body.elements
    .filter((element) => element.tag === 'markdown' && element.content.startsWith("<font color='grey'>"))
    .map((element) => element.content.split('\n').map((line) => {
      const [, key, value] = /^<font color='grey'>(.*?)<\/font>　(.*)$/.exec(line);
      return { key, value };
    }));
}

const routerModelOptions = (card) => selects(card).find((select) => select.name === 'router_model');
const workerModelOptions = (card) => selects(card).find((select) => select.name === 'worker_model');
const runtimeOptions = (card, name = 'router_runtime') => selects(card).find((select) => select.name === name);

// What runtime-availability.mjs reports for an install that has the bundled
// Pi plus DSH, which is what a fresh install looks like.
const ONE_MACHINE = {
  pi: { available: true },
  dsh: { available: true },
  codex: { available: false },
  traex: { available: false },
  claude: { available: false },
  opencode: { available: false },
  qoder: { available: false },
  agy: { available: false },
  copilot: { available: false },
  droid: { available: false },
  deerflow: { available: false },
};

describe('runtime settings card', () => {
  it('keeps setting scope and action labels without explaining the dropdown mechanics', () => {
    const card = settingsCard({ snapshot: snapshotFor(), settings: settingsOn({ runtime: 'pi', model: 'pi', effort: 'max' }) });
    assert.equal(card.header.subtitle, undefined);
    const json = JSON.stringify(card);
    assert.doesNotMatch(json, /改选后|刷新下面|①|②/);
    assert.match(json, /复开任务/);
    assert.match(json, /"content":"应用"/);
  });
  it('never offers the runtime default selector as a model', () => {
    // Pi with no model chosen reports "pi", its canonical default: the
    // manifest's runtime selector, not an id (agent-runtime model getter).
    const card = settingsCard({ snapshot: snapshotFor(), settings: settingsOn({ runtime: 'pi', model: 'pi', effort: 'max' }) });

    assert.deepEqual(routerModelOptions(card).options.map((option) => option.value),
      ['default', 'ollama/deepseek-v4.1-flash:1017']);
    assert.deepEqual(routerModelOptions(card).options.map((option) => option.label),
      ['Runtime 默认', 'ollama/deepseek-v4.1-flash:1017']);
    assert.equal(routerModelOptions(card).initial, 'default');

    // The table names the model the session runs on, not the selector.
    assert.deepEqual(nowFacts(card).Router, { runtime: 'pi', detail: '默认（ollama/deepseek-v4.1-flash:1017） · high' });
    // The worker follows the router, so its default says so instead of
    // repeating the selector as if it were a model someone had set.
    assert.deepEqual(workerModelOptions(card).options.map((option) => option.label),
      ['CLI 默认', 'ollama/deepseek-v4.1-flash:1017']);
    // What the card compares a submission against has no model either.
    assert.equal(currentSettings(snapshotFor(), null).router.model, '');
  });

  it("lists Claude's own default model once, as the leading option", () => {
    // Claude's catalogue has a model whose id is `default`, the value the card
    // already uses for "no model chosen".
    const catalogs = { claude: [{ id: 'default', efforts: [] }, { id: 'sonnet', efforts: [] }] };
    const card = settingsCard({ snapshot: snapshotFor({ runtime: 'claude', model: 'claude', resolvedModel: '', catalogs }),
      settings: settingsOn({ runtime: 'claude', model: 'claude', effort: '' }) });

    assert.deepEqual(routerModelOptions(card).options, [{ value: 'default', label: 'Runtime 默认' }, { value: 'sonnet', label: 'sonnet' }]);
    assert.deepEqual(workerModelOptions(card).options.map((option) => option.value), ['default', 'sonnet']);
  });

  it('offers a model the router does have, and labels the worker with it', () => {
    const card = settingsCard({ snapshot: snapshotFor({ model: 'ollama/deepseek-v4.1-flash:1017' }),
      settings: settingsOn({ runtime: 'pi', model: 'ollama/deepseek-v4.1-flash:1017', effort: 'max' }) });

    assert.deepEqual(routerModelOptions(card).options.map((option) => option.value),
      ['ollama/deepseek-v4.1-flash:1017']);
    assert.equal(routerModelOptions(card).initial, 'ollama/deepseek-v4.1-flash:1017');
    assert.deepEqual(nowFacts(card).Router, { runtime: 'pi', detail: 'ollama/deepseek-v4.1-flash:1017 · high' });
    // A worker on the router's runtime takes the router's model, so the
    // inherited option says which one.
    assert.deepEqual(workerModelOptions(card).options.map((option) => option.label),
      ['ollama/deepseek-v4.1-flash:1017', 'ollama/deepseek-v4.1-flash:1017']);
    assert.equal(workerModelOptions(card).initial, 'default');
  });

  it('leaves an unmatched saved worker model out of the frozen catalogue options', () => {
    const models = Object.freeze(Array.from({ length: 14 }, (_, i) => ({ id: `model-${i}`, efforts: [] })));
    const snapshot = snapshotFor({ runtime: 'traex', model: 'traex', resolvedModel: '', models, catalogs: { traex: models } });
    const settings = settingsOn(snapshot);
    settings.setModel('traex', 'saved-model');
    const card = settingsCard({ snapshot, settings });

    assert.equal(workerModelOptions(card).initial, undefined);
    assert.deepEqual(workerModelOptions(card).options.map(({ value }) => value),
      ['default', ...models.map(({ id }) => id)]);
    assert.deepEqual(routerModelOptions(card).options.map(({ value }) => value),
      ['default', ...models.map(({ id }) => id)]);
  });

  it('shows the saved TraeX model and its live ID as one option for each role', async () => {
    const saved = 'GPT-5.6-Sol';
    const models = Object.freeze([
      Object.freeze({ id: 'gpt-5.6-sol', resolvedModel: saved, efforts: ['medium'] }),
      Object.freeze({ id: 'gpt-5.6-terra', resolvedModel: 'GPT-5.6-Terra', efforts: ['medium'] }),
    ]);
    const snapshot = await settingsModels(snapshotFor({
      runtime: 'traex', model: saved, resolvedModel: saved, effort: 'medium', models,
    }), ['traex']);
    const settings = settingsOn(snapshot);
    settings.setModel('traex', saved);
    const card = settingsCard({ snapshot, settings });
    const router = routerModelOptions(card);
    const worker = workerModelOptions(card);

    assert.equal(router.initial, saved);
    assert.equal(worker.initial, saved);
    assert.deepEqual(router.options.map(({ value }) => value), [saved, 'gpt-5.6-terra']);
    assert.deepEqual(worker.options.map(({ value }) => value), ['default', saved, 'gpt-5.6-terra']);
    assert.equal(router.options[0].label, 'gpt-5.6-sol');
    assert.equal(worker.options[1].label, 'gpt-5.6-sol');
    assert.equal(models[0].id, 'gpt-5.6-sol');

    const failIfCalled = () => assert.fail('applying the selected values should leave settings alone');
    const result = await applySettings({
      snapshot, settings, run: failIfCalled, runWorkers: failIfCalled,
      interaction: {
        value: { draft: { router: 'traex', worker: 'router' }, seen: JSON.stringify(currentSettings(snapshot, settings)) },
        form: { router_model: router.initial, worker_model: worker.initial },
      },
    });
    assert.deepEqual(result, { stale: false, steps: [], skipped: [] });
  });

  it('keeps distinct routes when the saved name matches more than one resolved model', () => {
    const model = 'shared';
    const models = ['first/shared', 'second/shared'].map((id) => ({ id, resolvedModel: model }));
    const snapshot = snapshotFor({ runtime: 'traex', model, models, catalogs: {} });
    const card = settingsCard({ snapshot });

    assert.deepEqual(routerModelOptions(card).options.map(({ value }) => value),
      ['first/shared', 'second/shared']);
    assert.equal(routerModelOptions(card).initial, undefined);
  });

  it('uses only the target runtime catalogue when previewing a switch with an unmatched saved model', async () => {
    const model = 'gpt-5.6-sol';
    const snapshot = snapshotFor({
      runtime: 'codex', model, effort: 'low',
      catalogs: { codex: [{ id: model }], traex: [{ id: 'Seed-Evolving' }, { id: 'GPT-5.6-Sol' }] },
    });
    const settings = settingsOn(snapshot);
    settings.setModel('traex', model);
    const seen = JSON.stringify(currentSettings(snapshot, settings));
    const card = redrawn({
      snapshot, settings, saved: () => ({ model, effort: 'low' }),
      interaction: { option: 'traex', value: { side: 'router', draft: { router: 'codex', worker: 'router' }, seen } },
    });
    const router = routerModelOptions(card);
    const worker = workerModelOptions(card);
    assert.deepEqual(router.options.map(({ value }) => value), ['Seed-Evolving', 'GPT-5.6-Sol']);
    assert.deepEqual(worker.options.map(({ value }) => value), ['default', 'Seed-Evolving', 'GPT-5.6-Sol']);
    assert.equal(router.initial, undefined);
    assert.equal(worker.initial, undefined);

    const applied = await applySettings({
      snapshot, settings,
      interaction: { value: { draft: { router: 'traex', worker: 'router' }, seen }, form: {} },
      run: (name, arg) => {
        assert.deepEqual([name, arg], ['runtime', 'traex']);
        return { ok: true };
      },
      runWorkers: () => assert.fail('the form has no worker selection'),
    });
    assert.deepEqual(applied.steps.map(({ label }) => label), ['router Runtime']);
  });

  it('leaves router and following worker settings alone when the router runtime fails to start', async () => {
    const snapshot = snapshotFor({ runtime: 'traex', model: 'GPT-5.6-Sol', effort: 'medium' });
    const settings = settingsOn(snapshot);
    settings.setModel('traex', 'GPT-5.6-Sol');
    const interaction = {
      value: { draft: { router: 'codex', worker: 'router' }, seen: JSON.stringify(currentSettings(snapshot, settings)) },
      form: { router_model: 'gpt-5.6-sol', router_effort: 'low', worker_model: 'gpt-5.6-sol', worker_effort: 'default' },
    };
    const result = await applySettings({
      snapshot, settings, interaction,
      run: (name, value) => {
        assert.deepEqual([name, value], ['runtime', 'codex']);
        return { ok: false, text: 'spawn codex ENOENT' };
      },
      runWorkers: () => assert.fail('the following worker has not reached the requested runtime'),
    });

    assert.deepEqual(result, { stale: false, steps: [{ label: 'router Runtime', ok: false, text: 'spawn codex ENOENT' }], skipped: [] });
    const settled = settledCard({ ...result, snapshot, settings });
    assert.deepEqual(settled.header, { template: 'orange', title: { tag: 'plain_text', content: '设置未应用' } });
    assert.deepEqual(settled.body.elements[0], { tag: 'markdown', content: '❌ **router Runtime**　spawn codex ENOENT' });
    assert.equal(nowFacts(settled).Router.runtime, 'traex', 'what is set now is still the old runtime');
  });

  it('keeps applying to a separately selected worker runtime after a router switch fails', async () => {
    const snapshot = snapshotFor();
    const settings = settingsOn(snapshot);
    settings.setRuntime('traex');
    const interaction = {
      value: { draft: { router: 'codex', worker: 'traex' }, seen: JSON.stringify(currentSettings(snapshot, settings)) },
      form: { worker_effort: 'medium' },
    };
    const result = await applySettings({
      snapshot, settings, interaction,
      run: () => ({ ok: false, text: 'spawn codex ENOENT' }),
      runWorkers: (name, value) => {
        assert.deepEqual([name, value], ['effort', 'medium']);
        settings.setEffort('traex', value);
        return { ok: true };
      },
    });

    assert.deepEqual(result.steps.map(({ ok }) => ok), [false, true]);
    assert.equal(settings.own('traex').effort, 'medium');
  });

  it('applies the runtime chosen last when the form is submitted before its redraw, without the old form values', async () => {
    const snapshot = snapshotFor({ runtime: 'codex', model: '', effort: 'medium',
      catalogs: { codex: [{ id: 'gpt-6.2-astra', efforts: ['low', 'medium'] }] } });
    const settings = settingsOn(snapshot);
    // The card was drawn for codex; agy was then chosen above the form.
    const drawn = settingsCard({ snapshot, settings });
    const choice = JSON.parse(JSON.stringify(drawn)).body.elements[1].columns[0].elements[1].behaviors[0].value;
    const latest = nextDraft({ value: choice, option: 'agy' }, settings);
    assert.deepEqual(latest, { router: 'agy', worker: 'router' });
    const runs = [];
    const result = await applySettings({
      snapshot, settings, latest,
      interaction: { value: { ...choice, superagent_settings: 'apply' },
        form: { router_model: 'default', router_effort: 'medium', worker_model: 'default', worker_effort: 'default' } },
      run: (name, value) => { runs.push([name, value]); return { ok: true, text: `ok ${value}` }; },
      runWorkers: () => assert.fail('a following worker needs no change'),
    });

    assert.deepEqual(runs, [['runtime', 'agy']], 'the codex effort from the old form is not applied to agy');
    assert.deepEqual(result.steps.map(({ label, ok }) => [label, ok]), [['router Runtime', true]]);
    assert.deepEqual(result.skipped, ['router']);
    assert.match(JSON.stringify(settledCard({ ...result, snapshot, settings })), /router 的模型和推理档位没有改/);
    // A second choice builds on the first, whether or not its redraw arrived.
    assert.deepEqual(nextDraft({ value: { ...choice, side: 'worker' }, option: 'codex' }, settings, latest), { router: 'agy', worker: 'codex' });
  });

  it('skips worker model and effort when its runtime change fails', async () => {
    const snapshot = snapshotFor();
    const settings = settingsOn(snapshot);
    const interaction = {
      value: { draft: { router: 'pi', worker: 'traex' }, seen: JSON.stringify(currentSettings(snapshot, settings)) },
      form: { worker_model: 'gpt-5.6-sol', worker_effort: 'medium' },
    };
    const result = await applySettings({
      snapshot, settings, interaction,
      run: () => assert.fail('router settings should not change'),
      runWorkers: (name, value) => {
        assert.deepEqual([name, value], ['runtime', 'traex']);
        return { ok: false, text: 'runtime is unavailable' };
      },
    });

    assert.deepEqual(result.steps.map(({ ok }) => ok), [false]);
    assert.equal(settings.preferred(), 'pi');
  });

  it('offers only the runtimes this machine can start', () => {
    const card = settingsCard({ snapshot: snapshotFor(), settings: settingsOn({ runtime: 'pi', model: 'pi', effort: 'max' }),
      availability: ONE_MACHINE });

    // The catalogue has eleven runtimes; this machine runs three, and the dropdown
    // says so instead of offering eight that would fail to start.
    assert.deepEqual(runtimeOptions(card).options.map((option) => option.value), ['pi', 'dsh']);
    // The workers run on a subset of the same catalogue; Pi is the router's runtime
    // here, so the worker list offers following it, and DSH, which workers also run on.
    assert.deepEqual(runtimeOptions(card, 'worker_runtime').options.map((option) => option.value), ['router', 'dsh']);
    // What was left out is not listed under the row either.
    assert.doesNotMatch(JSON.stringify(card.body), /codex|volc/);

    // Drawn without a probe (older callers), the card keeps the whole catalogue.
    const unprobed = settingsCard({ snapshot: snapshotFor() });
    assert.deepEqual(runtimeOptions(unprobed).options.map((option) => option.value),
      ['codex', 'traex', 'claude', 'pi', 'dsh', 'opencode', 'qoder', 'agy', 'copilot', 'droid', 'deerflow']);
  });

  it('keeps the runtimes in use listed even when the probe no longer finds them', () => {
    // Runtimes that disappeared from PATH after the daemon started are still where
    // the agent and its workers run: the card has to name them rather
    // than draw a dropdown that omits them.
    const values = new Map([['worker_runtime', 'codex']]);
    const settings = new WorkerSettings({ router: () => ({ runtime: 'claude', model: 'sonnet', effort: '' }),
      store: { getSetting: (key) => values.get(key) ?? '', setSetting: (key, value) => values.set(key, value) } });
    const card = settingsCard({ snapshot: snapshotFor({ runtime: 'claude', model: 'sonnet' }), settings,
      availability: ONE_MACHINE });

    // Catalogue order: the keep list is what the instance is set to, not where it is.
    assert.deepEqual(runtimeOptions(card).options.map((option) => option.value), ['codex', 'claude', 'pi', 'dsh']);
    assert.equal(runtimeOptions(card).initial, 'claude');
    assert.deepEqual(runtimeOptions(card, 'worker_runtime').options.map((option) => option.value), ['codex', 'claude', 'pi', 'dsh']);
    assert.equal(runtimeOptions(card, 'worker_runtime').initial, 'codex');
  });

  it('does not turn a submitted selector into a model change', async () => {
    const snapshot = snapshotFor();
    const settings = settingsOn({ runtime: 'pi', model: 'pi', effort: 'max' });
    const value = { draft: { router: 'pi', worker: 'router' }, seen: JSON.stringify(currentSettings(snapshot, settings)) };
    const ran = [];
    const run = async (name, arg) => { ran.push(['router', name, arg]); return { ok: true, text: 'ok' }; };
    const runWorkers = async (name, value) => { ran.push(['workers', name, value]); return { ok: true, text: 'ok' }; };

    const unchanged = await applySettings({ interaction: { value, form: {} }, snapshot, settings, run, runWorkers });
    assert.equal(unchanged.stale, false);
    assert.deepEqual(unchanged.steps, []);
    assert.deepEqual(ran, []);

    // The one thing the form can send for the router's model is a real id.
    const applied = await applySettings({ interaction: { value, form: { router_model: 'ollama/deepseek-v4.1-flash:1017' } },
      snapshot, settings, run, runWorkers });
    assert.deepEqual(applied.steps.map((step) => [step.label, step.ok]), [['router 模型', true]]);
    assert.deepEqual(ran, [['router', 'model', 'ollama/deepseek-v4.1-flash:1017']]);
  });
});

describe('runtime settings card in the daemon', () => {
  // The daemon's card handler on a stub runtime: each refresh snapshot waits on
  // a gate the test opens, so redraws can land out of order.
  function harness() {
    const gates = [];
    const edits = [];
    const transitions = [];
    let failEdit = false;
    const state = { runtime: 'codex', revision: 0 };
    const snap = () => ({ runtime: state.runtime, model: '', resolvedModel: 'gpt-6.2-astra', effort: 'medium', revision: state.revision,
      models: state.runtime === 'codex' ? [{ id: 'gpt-6.2-astra', efforts: ['low', 'medium'] }] : [], capabilities: {}, work: {}, session: {} });
    const agentRuntime = {
      snapshot: ({ catalog } = {}) => (catalog === 'refresh' && gates.length ? gates.shift().promise : Promise.resolve()).then(snap),
      transition: async (request) => {
        transitions.push(request);
        state.runtime = request.runtime;
        state.revision += 2;
        return { ok: true, runtime: request.runtime, model: '', unchanged: false };
      },
    };
    const daemon = {
      agentRuntime, workerSettings: null, config: {}, tasks: null, cardEditWaitMs: 0,
      connectors: { isOwner: () => false, updateCard: async (id, card) => {
        if (failEdit) { failEdit = false; throw new Error('edit failed'); }
        edits.push(card);
      } },
      routerSaved: () => ({}), runtimesAvailableHere: () => null, recordSystemActivity() {},
    };
    const handle = (interaction) => PersonalAgentDaemon.prototype.handleSettingsCard.call(daemon,
      { chatType: 'p2p', parentId: 'om_settingscard', conversationKey: 'k', data: { interaction } });
    const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); gates.push({ promise }); return open; };
    return { handle, gate, edits, transitions, snap, failEdit: () => { failEdit = true; } };
  }
  const applyDraft = (card) => JSON.stringify(card).match(/"name":"apply"[^]*?"draft":(\{[^}]*\})/)[1];

  it('draws only the newest redraw and applies the runtime chosen last, from a stale button', async () => {
    const h = harness();
    const choice = settingsCard({ snapshot: h.snap() }).body.elements[1].columns[0].elements[1].behaviors[0].value;
    const openFirst = h.gate();
    const openSecond = h.gate();
    const first = h.handle({ value: choice, option: 'agy' });
    const second = h.handle({ value: choice, option: 'claude' });
    openSecond();
    await second;
    openFirst();
    await first;
    assert.equal(h.edits.length, 1, 'the earlier choice does not draw over the later one');
    assert.equal(applyDraft(h.edits[0]), JSON.stringify({ router: 'claude', worker: null }));

    // Applied from the card as first drawn (its button still says codex).
    await h.handle({ value: { ...choice, superagent_settings: 'apply' }, form: { router_model: 'default', router_effort: 'medium' } });
    assert.deepEqual(h.transitions.map(({ kind, runtime }) => [kind, runtime]), [['select-runtime', 'claude']]);
    assert.match(JSON.stringify(h.edits.at(-1)), /设置已应用/);
    // A settled card takes no further redraws.
    await h.handle({ value: choice, option: 'agy' });
    assert.equal(h.edits.length, 2);
  });

  it('keeps the card working when it could not be settled', async () => {
    const h = harness();
    const choice = settingsCard({ snapshot: h.snap() }).body.elements[1].columns[0].elements[1].behaviors[0].value;
    h.failEdit();
    await assert.rejects(h.handle({ value: { ...choice, superagent_settings: 'cancel' } }), /edit failed/);
    await h.handle({ value: { ...choice, superagent_settings: 'cancel' } });
    assert.match(JSON.stringify(h.edits.at(-1)), /已取消/);
  });
});

describe('listen in /status', () => {
  const owner = {
    level: 'mention', held: 7, error: 'listen.json key "chat" is unknown', blind: ['weixin'],
    chats: [{ name: '发版群', level: 'all', own: true }, { name: 'oc_quiet12345678', level: 'mention', own: false }],
  };

  it('shows a group only its own level', () => {
    assert.equal(listenStatusText({ level: 'all' }), '本群叫醒它：每条消息');
    const card = statusCard({ headline: '状态：空闲', snapshot: snapshotFor(), listen: { level: 'mention' } });
    assert.deepEqual(factBlocks(card)[0], [{ key: '本群叫醒它', value: '被找时' }]);
  });

  it('shows the owner the default, each configured chat, what was held, a broken file and blind instances', () => {
    assert.equal(listenStatusText(owner), [
      '群里叫醒它：被找时（默认）',
      '单独设置的群：发版群 每条消息 · oc_quiet12345678 被找时（默认）',
      '近 24 小时压下：7 条（只作上下文）',
      'listen.json：有错误，仍用上一份：listen.json key "chat" is unknown',
      '看不到 @ 的实例：weixin',
    ].join('\n'));
    const card = statusCard({ headline: '状态：空闲', snapshot: snapshotFor(), listen: owner });
    assert.deepEqual(factBlocks(card)[0].map((row) => row.key),
      // A card's text writes @ full width, so it can never mention anyone.
      ['群里叫醒它', '单独设置的群', '近 24 小时压下', 'listen.json', '看不到 ＠ 的实例']);
    // A healthy file with no chat of its own and every instance seeing @mentions says only that.
    assert.equal(listenStatusText({ ...owner, chats: [], error: null, blind: [], held: 0 }),
      '群里叫醒它：被找时（默认）\n近 24 小时压下：0 条（只作上下文）');
  });

  it('shows the owner the judge backend, and its error while the last call failed', () => {
    const healthy = { ...owner, chats: [], error: null, blind: [], held: 0, level: 'smart' };
    assert.equal(listenStatusText({ ...healthy, judge: { api: 'systemone', model: 'doubao-lite', error: null } }),
      '群里叫醒它：判断相关时（默认）\n近 24 小时压下：0 条（只作上下文）\n判定后端：systemone · doubao-lite');
    assert.match(listenStatusText({ ...healthy, judge: { api: 'chat', model: 'm', error: 'chat judge: HTTP 401' } }),
      /判定后端：chat · m\n判定上次失败：chat judge: HTTP 401$/);
  });

  it('says nothing about listen where it has no part (a non-owner direct chat)', () => {
    assert.equal(listenStatusText(null), '');
    assert.equal(factBlocks(statusCard({ headline: '状态：空闲', snapshot: snapshotFor() })).length, 0);
  });
});

describe('the models a task\'s worker may be asked onto', () => {
  it('lists Codex\'s cached models, hidden ones too, and has no list for a runtime that takes any id', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-models-'));
    const before = process.env.CODEX_HOME;
    t.after(() => {
      if (before === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = before;
      fs.rmSync(home, { recursive: true, force: true });
    });
    process.env.CODEX_HOME = home;
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-6-astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }] },
      { slug: 'gpt-5.6-sol', visibility: 'hide', supported_reasoning_levels: [{ effort: 'medium' }] },
    ] }));
    assert.deepEqual(await workerModels('codex'), [
      { id: 'gpt-6-astra', efforts: ['low', 'ultra'] },
      { id: 'gpt-5.6-sol', efforts: ['medium'] },
    ]);
    // Claude Code and DSH take ids no list here names.
    assert.equal(await workerModels('claude'), null);
    assert.equal(await workerModels('dsh'), null);
  });

  it('discovers agy and qoder dynamic models for the /runtime card with isolated MCP and display names', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamic-models-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    assert.deepEqual(parseAgyModelsOutput('gemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high   Claude Opus 5.5 (High)\n\n'), [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', efforts: [] },
      { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', efforts: [] },
    ]);

    const agyProbeFile = path.join(dir, 'agy-home.json');
    const agyBin = path.join(dir, 'agy');
    fs.writeFileSync(agyBin, `#!${process.execPath}
      const fs = require('node:fs');
      const path = require('node:path');
      const mcpPath = path.join(process.env.HOME || '', '.gemini', 'config', 'mcp_config.json');
      const mcp = fs.existsSync(mcpPath) ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null;
      fs.writeFileSync(${JSON.stringify(agyProbeFile)}, JSON.stringify({ home: process.env.HOME, mcp }));
      process.stdout.write('gemini-4-neon-high\\tGemini Neon (High)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n');
    `, { mode: 0o755 });

    const qoderBin = path.join(dir, 'qoderclicn');
    fs.writeFileSync(qoderBin, `#!${process.execPath}
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        const type = msg.request?.type;
        if (type === 'daemon.initialize') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { daemon_protocol_version: 2 } } }));
        } else if (type === 'daemon.get_models') {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [
            { value: 'auto', displayName: 'Auto', isDefault: true, serverModel: { key: 'auto' } },
            { value: 'qmodel_latest', displayName: 'Qwen4-Max', serverModel: { key: 'qmodel_latest' } },
          ] } } }));
        }
      });
    `, { mode: 0o755 });

    const snapshot = await settingsModels(snapshotFor(), ['agy', 'qoder'], { agyBin, qoderBin });
    const probed = JSON.parse(fs.readFileSync(agyProbeFile, 'utf8'));
    assert.notEqual(probed.home, os.homedir(), 'agy models runs in an isolated HOME');
    assert.deepEqual(probed.mcp, { mcpServers: {} }, 'agy models starts no MCP servers');

    assert.deepEqual(snapshot.catalogs.agy, [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', efforts: [] },
      { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', efforts: [] },
    ]);
    assert.deepEqual(snapshot.catalogs.qoder.map(({ id, displayName }) => ({ id, displayName })), [
      { id: 'auto', displayName: 'Auto' },
      { id: 'qmodel_latest', displayName: 'Qwen4-Max' },
    ]);

    const qoderCard = settingsCard({ snapshot, draft: { router: 'qoder', worker: null } });
    assert.deepEqual(routerModelOptions(qoderCard).options, [
      { value: 'default', label: 'Runtime 默认' },
      { value: 'auto', label: 'Auto' },
      { value: 'qmodel_latest', label: 'Qwen4-Max' },
    ]);
    assert.doesNotMatch(JSON.stringify(qoderCard), /暂未读取到模型目录/);

    const agyCard = settingsCard({ snapshot, draft: { router: 'agy', worker: null } });
    assert.deepEqual(routerModelOptions(agyCard).options, [
      { value: 'default', label: 'Runtime 默认' },
      { value: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ]);
    assert.doesNotMatch(JSON.stringify(agyCard), /暂未读取到模型目录/);

    // Duplicate display names append their id in parentheses after the name.
    const dupCard = settingsCard({
      snapshot: snapshotFor({
        runtime: 'qoder', model: 'qoder', resolvedModel: '',
        catalogs: {
          qoder: [
            { id: 'prov-a/ds', displayName: 'DeepSeek', efforts: [] },
            { id: 'prov-b/ds', displayName: 'DeepSeek', efforts: [] },
            { id: 'raw-only', efforts: [] },
          ],
        },
      }),
      draft: { router: 'qoder', worker: null },
    });
    assert.deepEqual(routerModelOptions(dupCard).options, [
      { value: 'default', label: 'Runtime 默认' },
      { value: 'prov-a/ds', label: 'DeepSeek（prov-a/ds）' },
      { value: 'prov-b/ds', label: 'DeepSeek（prov-b/ds）' },
      { value: 'raw-only', label: 'raw-only' },
    ]);

    assert.deepEqual(await workerModels('agy', { agyBin }), [
      { id: 'gemini-4-neon-high', efforts: [] },
      { id: 'claude-opus-5-5-high', efforts: [] },
    ]);
  });

  it('tears down the agy process tree on timeout, leaving no MCP grandchild behind', { skip: process.platform === 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tree-'));
    const pidFile = path.join(dir, 'grandchild.pid');
    const bin = path.join(dir, 'agy');
    fs.writeFileSync(bin, `#!${process.execPath}
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
      setInterval(() => {}, 1000); // the leader hangs and lists nothing
    `, { mode: 0o755 });
    let grandchildPid;
    t.after(() => {
      if (grandchildPid) { try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await assert.rejects(discoverAgyModels(bin, { timeoutMs: 1500 }), (error) => error.killed === true);
    grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(grandchildPid > 0, 'the leader spawned a grandchild before hanging');
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const deadline = Date.now() + 3000;
    while (alive(grandchildPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(alive(grandchildPid), false, 'the MCP grandchild dies with the leader instead of leaking');
  });

  it('does not re-probe a runtime that keeps listing nothing on every card redraw', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-empty-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const counter = path.join(dir, 'probes');
    const bin = path.join(dir, 'agy');
    fs.writeFileSync(bin, `#!${process.execPath}
      require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x');
    `, { mode: 0o755 });
    const probes = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const config = { agyBin: bin };
    await settingsModels(snapshotFor(), ['agy'], config);
    const afterFirst = probes();
    assert.ok(afterFirst > 0, 'the first card probes agy');
    await settingsModels(snapshotFor(), ['agy'], config);
    await settingsModels(snapshotFor(), ['agy'], config);
    assert.equal(probes(), afterFirst, 'redraws inside the negative-cache window do not re-probe');
  });
});

it('pages long Pi catalogues on redraw, keeping saved models visible and every entry reachable', () => {
  const models = Array.from({ length: 310 }, (_, i) => ({ id: 'provider/' + 'model-'.repeat(12) + i, efforts: ['low'] }));
  const snapshot = snapshotFor({ catalogs: { pi: models }, model: models.at(-1).id });
  const settings = settingsOn(snapshot);
  settings.setModel('pi', models[290].id);
  let card = settingsCard({ snapshot, settings });
  const found = new Set();
  for (let i = 0; i < 30; i++) {
    assert.ok(Buffer.byteLength(JSON.stringify(card)) < 30 * 1024);
    assert.ok(JSON.stringify(card).match(/"tag":/g).length < 200);
    const router = routerModelOptions(card);
    assert.equal(router.initial, snapshot.model);
    assert.equal(selects(card).find(x => x.name === 'worker_model').initial, models[290].id);
    for (const { value } of router.options) found.add(value);
    if (found.size === models.length) break;
    const controls = card.body.elements.find(e => e.columns?.[2]?.elements?.[0]?.text?.content === '下一页');
    const value = controls.columns[2].elements[0].behaviors[0].value;
    card = redrawn({ snapshot, settings, interaction: { value } });
  }
  assert.equal(found.size, models.length);
});
