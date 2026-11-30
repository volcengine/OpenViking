// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applySettings, currentSettings, settingsCard } from '../src/settings-card.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';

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

// The rows of every table on the card.
function tables(card) {
  const found = [];
  JSON.stringify(card, (key, value) => {
    if (value && value.tag === 'table') found.push(value.rows);
    return value;
  });
  return found;
}

const routerModelOptions = (card) => selects(card).find((select) => select.name === 'router_model');
const workerModelOptions = (card) => selects(card).find((select) => select.name === 'worker_model');
const runtimeOptions = (card, name = 'router_runtime') => selects(card).find((select) => select.name === name);

// What runtime-availability.mjs reports for an install that has the two bundled
// runtimes plus DSH, which is what a fresh install looks like.
const ONE_MACHINE = {
  pi: { available: true },
  omp: { available: true },
  durable: { available: true },
  dsh: { available: true },
  codex: { available: false },
  traex: { available: false },
  claude: { available: false },
  opencode: { available: false },
  agy: { available: false },
  volc: { available: false },
};

describe('runtime settings card', () => {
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
    assert.equal(tables(card)[0][0].model, '默认（ollama/deepseek-v4.1-flash:1017）');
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
    assert.equal(tables(card)[0][0].model, 'ollama/deepseek-v4.1-flash:1017');
    // A worker on the router's runtime takes the router's model, so the
    // inherited option says which one.
    assert.deepEqual(workerModelOptions(card).options.map((option) => option.label),
      ['ollama/deepseek-v4.1-flash:1017', 'ollama/deepseek-v4.1-flash:1017']);
    assert.equal(workerModelOptions(card).initial, 'default');
  });

  it('offers only the runtimes this machine can start', () => {
    const card = settingsCard({ snapshot: snapshotFor(), settings: settingsOn({ runtime: 'pi', model: 'pi', effort: 'max' }),
      availability: ONE_MACHINE });

    // The catalogue has ten runtimes; this machine runs four, and the dropdown
    // says so instead of offering six that would fail to start.
    assert.deepEqual(runtimeOptions(card).options.map((option) => option.value), ['pi', 'omp', 'durable', 'dsh']);
    // The workers run on a subset of the same catalogue; Pi is the router's runtime
    // here, so the worker list offers following it and the other supported worker runtime.
    assert.deepEqual(runtimeOptions(card, 'worker_runtime').options.map((option) => option.value), ['router', 'omp']);
    // What was left out is not listed under the row either.
    assert.doesNotMatch(JSON.stringify(card.body), /codex|volc/);

    // Drawn without a probe (older callers), the card keeps the whole catalogue.
    const unprobed = settingsCard({ snapshot: snapshotFor() });
    assert.deepEqual(runtimeOptions(unprobed).options.map((option) => option.value),
      ['codex', 'traex', 'claude', 'volc', 'pi', 'omp', 'durable', 'dsh', 'opencode', 'agy']);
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
    assert.deepEqual(runtimeOptions(card).options.map((option) => option.value), ['codex', 'claude', 'pi', 'omp', 'durable', 'dsh']);
    assert.equal(runtimeOptions(card).initial, 'claude');
    assert.deepEqual(runtimeOptions(card, 'worker_runtime').options.map((option) => option.value), ['pi', 'omp', 'codex', 'claude']);
    assert.equal(runtimeOptions(card, 'worker_runtime').initial, 'codex');
  });

  it('uses only the OMP live catalog, never its models.json', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-card-omp-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'models.json'), JSON.stringify({
      providers: { legacy: { models: [{ id: 'from-file', reasoning: true }] } },
    }));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = directory;
    t.after(() => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    });
    const catalog = [{ id: 'acme/live', efforts: ['off', 'high'] }];
    const snapshot = snapshotFor({ runtime: 'omp', model: 'omp', resolvedModel: '', catalogs: { omp: catalog } });
    const settings = settingsOn({ runtime: 'omp', model: 'omp', effort: '' });

    assert.deepEqual(routerModelOptions(settingsCard({ snapshot, settings })).options.map((option) => option.value),
      ['default', 'acme/live']);
    assert.deepEqual(workerModelOptions(settingsCard({ snapshot, settings })).options.map((option) => option.value),
      ['default', 'acme/live']);

    // Without a snapshot catalog OMP has no model choices; a stale Pi-compatible
    // models.json must not leak into the card.
    const empty = settingsCard({ snapshot: { ...snapshot, catalogs: {} }, settings });
    assert.deepEqual(routerModelOptions(empty).options.map((option) => option.value), ['default']);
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
