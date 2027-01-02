// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// A DeepSeek Harness runtime with no route that serves a model, reached through
// `ovsa setup`. The wizard adds one route, the draft stays in memory until the
// instance is saved, and the manifest names the route fully qualified.
//
// The probe and the draft check are the only pieces faked: no real `dsh` and no
// network are involved. The write itself is the real one (a fresh DSH home has
// no document to merge with, so it needs no settings service).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DEFAULT_RUNTIME_ID, resolveRuntimeModelTarget } from '../../daemon/src/runtime-catalog.mjs';
import { defaultDshSkillRoots } from '../../daemon/src/dsh-config.mjs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import { DSH_CONTROL_METHODS, DSH_HOST_PROTOCOL, DSH_HOST_PROTOCOL_VERSION } from '../../daemon/src/dsh-runtime.mjs';
import { test as dshTest } from '../../daemon/test/dsh-node-gate.mjs';
import { installNodeCommand } from '../../daemon/test/fake-executable.mjs';
import { addModelOps, modelIdProblem } from '../src/dsh-model-plan.mjs';
import { Prompter } from '../src/prompt.mjs';
import { foundRuntimes } from '../src/runtimes.mjs';
import { setupCommand } from '../src/setup.mjs';
import { guessProtocol, routeFromGateway, validateDshModelDraft, writeDshModelDraft } from '../src/dsh-model-wizard.mjs';

// A DeepSeek Harness detected in a throwaway home: the protocol works, no route
// serves a model. This is the state setup used to accept silently.
function dshRuntime(overrides = {}) {
  return {
    id: 'dsh', label: 'DeepSeek Harness', model: 'dsh',
    bin: '/opt/dsh/bin/dsh', binEnv: 'DSH_BIN', installed: true, available: true,
    route: '', fallbackRoute: 'deepseek-official/deepseek-flash',
    note: 'DSH host compatible (0.4.0-rc.2); the built-in route deepseek-official/deepseek-flash needs DEEPSEEK_API_KEY',
    ...overrides,
  };
}

const OTHER_RUNTIMES = [
  { id: 'codex', label: 'Codex', model: 'codex:', bin: '/opt/codex/bin/codex', binEnv: 'CODEX_BIN', available: false, note: 'not installed' },
];

// The real Prompter, driven by a script. `tty` is what the wizard reads to
// decide whether it may ask; the answers here replace the key-by-key reader so
// a test can script a terminal without a terminal.
class ScriptedPrompter extends Prompter {
  constructor({ input, output, script, onAsk = () => {} }) {
    super({ input, output });
    this.tty = true;
    this.fancy = false;
    this.script = script;
    this.questions = [];
    this.choices = new Map();
    this.onAsk = onAsk;
  }

  scripted(question, choices = [], options = {}) {
    this.asked += 1;
    this.questions.push(question);
    this.choices.set(question, choices);
    this.onAsk(question);
    const hit = this.script.find((entry) => entry.match.test(question));
    if (!hit) throw new Error(`unscripted question: ${question}`);
    return typeof hit.answer === 'function' ? hit.answer(choices, options) : hit.answer;
  }

  async text(question, { initial = '' } = {}) {
    const value = await this.scripted(question);
    return String(value ?? '') === '' ? initial : String(value);
  }

  async confirm(question) {
    return Boolean(await this.scripted(question));
  }

  async select(question, choices, options) {
    const value = await this.scripted(question, choices, options);
    return typeof value === 'number' ? choices[value].value : value;
  }

  async multiselect(question, choices) {
    const value = await this.scripted(question, choices);
    return Array.isArray(value) ? value : [value];
  }

  async secret(question) {
    return String((await this.scripted(question)) ?? '');
  }
}

function harness(t, { runtimes, detectDsh, script = [], answers = [], onAsk = () => {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-setup-dsh-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const prompter = script.length
    ? new ScriptedPrompter({ input, output, script, onAsk })
    : new Prompter({ input, output });
  if (!script.length) input.end(answers.map((line) => `${line}\n`).join(''));
  const calls = [];
  const dsh = {
    probe: async ({ env, dataDir }) => {
      calls.push(['probe', dataDir]);
      return detectDsh({ env, dataDir });
    },
    validate: async ({ draft }) => {
      calls.push(['validate', draft]);
      return { ok: true, route: `${draft.route}/${draft.model}` };
    },
  };
  const options = {
    prompter,
    soul: { read: async () => '', write: async () => {} },
    env: { HOME: home, PATH: '', LARK_CLI_BIN: '/opt/lark/bin/lark-cli', OV_SUPERAGENT_LANG: 'en' },
    homeDir: home,
    detect: {
      search: () => foundRuntimes(runtimes),
      openViking: async () => ({ configPath: null, url: 'http://127.0.0.1:1933', usable: true }),
      dsh: async (args) => dsh.probe(args),
    },
    newer: async () => null,
    suggest: () => ({ id: 'primary', displayName: 'Primary' }),
    dshModels: { validate: dsh.validate },
    configureOV: async ({ preferredConfigPath, detect, ...rest }) => {
      const detected = await detect({ ...rest, configPath: preferredConfigPath });
      return preferredConfigPath ? { ...detected, configPath: preferredConfigPath } : detected;
    },
    connect: {
      qq: async ({ plan }) => { calls.push(['qq', plan.dataDir]); },
      telegram: async ({ plan }) => { calls.push(['telegram', plan.dataDir]); },
      lark: async ({ plan, profile: own, resolveProfile }) => {
        const profile = resolveProfile ? await resolveProfile(null, []) : own;
        calls.push(['lark', plan.id, profile]);
        return { profile, ownerOpenId: 'ou_owner' };
      },
      weixin: async ({ plan }) => { calls.push(['weixin', plan.dataDir]); },
      greet: async (message) => { calls.push(['greet', message.userId]); },
    },
    control: {
      start: async (target) => { calls.push(['start', target]); },
      restart: async (target) => { calls.push(['restart', target]); },
      remove: async (targets) => { calls.push(['remove', targets]); },
    },
    listen: async ({ port }) => ({ wait: async () => true }),
    allocate: async () => 3738,
  };
  return {
    home, options, prompter, calls, written: () => written,
    dataDir: path.join(home, '.ov-superagent', 'data', 'primary'),
    manifest: () => JSON.parse(fs.readFileSync(path.join(home, '.ov-superagent', 'config.json'), 'utf8')),
  };
}

// Every answer the DSH questions need, in a terminal flow, with `weixin` as the
// chat app (no Feishu page, so the DSH questions are the only interactive ones).
function dshAnswers({ add = true, pasteKey = 'sk-test-only' } = {}) {
  return [
    { match: /Add a model route now\?/, answer: add },
    // The route id is derived from this host (`api.deepseek.com` -> `deepseek`),
    // so the four answers below are the whole wizard.
    { match: /Gateway base URL/, answer: 'https://api.deepseek.com/v1' },
    { match: /^Protocol$/, answer: 'openai-completions' },
    { match: /Model id/, answer: 'deepseek-chat' },
    { match: /^Credential$/, answer: 'paste' },
    { match: /Key value/, answer: pasteKey },
    { match: /Write it this way\?/, answer: true },
    { match: /Where to chat with it/, answer: 'weixin' },
  ];
}

test('a new DSH instance has a profile of its own and the default skill directories, without being asked about them', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  const agent = h.manifest().agents[0];
  assert.equal(agent.dshHomeMode, 'isolated');
  assert.deepEqual(agent.dshSkillRoots, defaultDshSkillRoots('isolated'));
  assert.equal(fs.existsSync(path.join(h.home, '.dsh')), false, 'host configuration is untouched');
  assert.equal(fs.existsSync(path.join(h.dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml')), true);
});

test('choosing DSH with no usable route offers the add-model step and writes it at save', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);

  // The wizard asked what it needs, in the order the fields are needed.
  const asked = h.prompter.questions;
  assert.ok(asked.some((question) => /Add a model route now\?/.test(question)), asked.join('\n'));
  const fields = ['Gateway base URL', 'Protocol', 'Model id', 'Credential', 'Key value', 'Write it this way?'];
  const positions = fields.map((field) => asked.findIndex((question) => new RegExp(field).test(question)));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, `field order: ${asked.join(' | ')}`);

  // The draft stayed in memory until the instance was saved (see the dedicated
  // test): nothing here was written into the instance home ahead of time.
  // The manifest names the route fully qualified -- `dsh`, and a bare
  // `provider/model`, would both resolve somewhere else (see the trap test).
  const manifest = h.manifest();
  assert.equal(manifest.agents[0].model, 'dsh:deepseek/deepseek-chat');
  assert.deepEqual(manifest.env, { DSH_BIN: '/opt/dsh/bin/dsh' });

  // The Cordis patch holds the route, and the credential holds the pasted key.
  const settings = path.join(h.dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml');
  const document = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(document.map((row) => row.id), ['llm-pi-ai']);
  const profile = document[0].config.providers.deepseek;
  assert.equal(profile.api, 'openai-completions');
  assert.equal(profile.baseURL, 'https://api.deepseek.com/v1');
  assert.equal(profile.displayName, 'deepseek', 'the display name defaults to the derived route');
  assert.equal(profile.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.deepEqual(profile.models.map((model) => model.id), ['deepseek-chat']);
  const credentials = path.join(h.dataDir, 'dsh', 'home', '.credentials.yaml');
  assert.match(fs.readFileSync(credentials, 'utf8'), /^version: 1\nrefs:\n {2}DEEPSEEK_API_KEY: "sk-test-only"\n$/);
  if (supportsFileModes) assert.equal(fs.statSync(credentials).mode & 0o777, 0o600, 'the credential document is private');

  // The draft was checked in a throwaway home before anything was written.
  const validation = h.calls.find((call) => call[0] === 'validate');
  assert.deepEqual(validation[1], {
    route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1', name: 'deepseek', keyEnv: 'DEEPSEEK_API_KEY', keyValue: 'sk-test-only',
  });
});

test('a corrected route keeps a typed reference, and a failed check can be kept', async (t) => {
  let summaries = 0;
  const h = harness(t, {
    runtimes: [dshRuntime(), ...OTHER_RUNTIMES],
    detectDsh: () => null,
    script: [
      { match: /Add a model route now\?/, answer: true },
      { match: /Gateway base URL/, answer: 'https://api.anthropic.com/v1' },
      // Enter: the protocol the URL implies.
      { match: /^Protocol$/, answer: (choices, { initial }) => choices[initial].value },
      { match: /Model id/, answer: 'model-a' },
      { match: /^Credential$/, answer: 'ref' },
      { match: /^Credential reference$/, answer: 'ACME_TOKEN' },
      { match: /Write it this way\?/, answer: () => (summaries += 1) > 1 },
      { match: /^Route id$/, answer: 'gateway2' },
      { match: /Keep this route anyway\?/, answer: true },
      { match: /Where to chat with it/, answer: 'weixin' },
    ],
  });
  h.options.dshModels.validate = async () => ({ ok: false, reason: 'no model', note: '' });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(summaries, 2);
  assert.equal(h.manifest().agents[0].model, 'dsh:gateway2/model-a');
  const home = path.join(h.dataDir, 'dsh', 'home');
  const { providers } = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'sdk-preset', 'cordis.patch.yml'), 'utf8'))[0].config;
  assert.deepEqual(Object.keys(providers), ['gateway2']);
  assert.equal(providers.gateway2.api, 'anthropic-messages');
  assert.equal(providers.gateway2.apiKeyEnv, 'ACME_TOKEN');
  assert.equal(fs.existsSync(path.join(home, '.credentials.yaml')), false, 'a reference alone stores no value');
});

test('the draft is not written to the instance home before the instance is saved', async (t) => {
  let existingAtSavePrompt;
  const h = harness(t, {
    runtimes: [dshRuntime(), ...OTHER_RUNTIMES],
    detectDsh: () => null,
    script: dshAnswers(),
    onAsk: (question) => {
      if (/Where to chat with it/.test(question)) existingAtSavePrompt = fs.existsSync(h.dataDir);
    },
  });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(existingAtSavePrompt, false, 'nothing under the instance dataDir before it is saved');
  assert.equal(fs.existsSync(h.dataDir), true, 'the instance exists once it is saved');
});

test('declining the model offer explains the problem and saves nothing', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers({ add: false }) });
  await assert.rejects(setupCommand(h.options), /DeepSeek Harness has no usable model; nothing was saved/);

  // Nothing about a route was asked after the refusal, and nothing was written.
  assert.equal(h.prompter.questions.some((question) => /Gateway base URL/.test(question)), false);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.equal(fs.existsSync(path.join(h.dataDir, 'dsh')), false);
  assert.match(h.written(), /Add a model route: run .* setup/);
});

test('without a terminal, setup prints the hint and refuses to save a model-less DSH', async (t) => {
  const h = harness(t, {
    runtimes: [dshRuntime()],
    detectDsh: () => null,
    // A line-driven Prompter (no isTTY): the wizard must not add a question.
    answers: [],
  });
  await assert.rejects(setupCommand(h.options), /DeepSeek Harness has no usable model; nothing was saved/);
  assert.match(h.written(), /Add a model route: run .* setup/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
});

test('editing an instance that already has DSH routes probes its own home and does not prompt', async (t) => {
  // First, a normal setup; the edit probe below supplies the instance's route.
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  // An instance that runs keeps its DSH home; this one never got a route.
  fs.mkdirSync(path.join(h.dataDir, 'dsh', 'home'), { recursive: true, mode: 0o700 });

  // Editing it: detection still sees a throwaway home (no route), but the
  // instance's own home serves one, so setup must not offer the wizard.
  const probes = [];
  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find((choice) => choice.value?.id === 'primary').value },
    {
      match: /Change Primary/,
      answer: (choices) => {
        menuCalls += 1;
        // First the "Agent runtime" row, then give up on the changes.
        return menuCalls === 1
          ? choices.find((choice) => choice.label.trim() === 'Agent runtime').value
          : choices.find((choice) => choice.value === 'quit').value;
      },
    },
    { match: /^Agent runtime$/, answer: (choices) => choices.find((choice) => choice.value?.route).value },
    { match: /DSH configuration/, answer: 'isolated' },
    { match: /Which skill directories/, answer: (choices) => choices.map(choice => choice.value) },
    { match: /Add a model route now\?/, answer: false },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async ({ dataDir }) => {
    probes.push(dataDir);
    return dshRuntime({ route: 'deepseek/deepseek-chat', note: 'model route deepseek/deepseek-chat' });
  };
  assert.equal(await setupCommand(h.options), 0);

  assert.deepEqual(probes, [h.dataDir], 'the instance home was probed');
  assert.equal(h.options.prompter.questions.some((question) => /Add a model route now\?/.test(question)), false);
  const runtimeQuestion = h.options.prompter.questions.find((question) => /^Agent runtime$/.test(question));
  const choices = h.options.prompter.choices.get(runtimeQuestion);
  assert.match(choices.find((choice) => choice.value?.id === 'dsh').hint, /deepseek\/deepseek-chat/);
});

test('an existing DSH instance can change skill roots directly', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.manifest().agents[0].model, /^dsh:/);
  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find(choice => choice.value?.id === 'primary').value },
    { match: /Change Primary/, answer: (choices) => {
      menuCalls += 1;
      return menuCalls === 1
        ? choices.find(choice => choice.label.trim() === 'DSH configuration & skills').value
        : choices.find(choice => choice.value === 'save').value;
    } },
    { match: /Which skill directories/, answer: ['host-agents'] },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async () => dshRuntime({ route: 'deepseek/deepseek-chat' });
  fs.mkdirSync(path.join(h.home, '.dsh'), { recursive: true });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].dshHomeMode, 'isolated');
  assert.deepEqual(h.manifest().agents[0].dshSkillRoots, ['host-agents']);
  assert.match(h.manifest().agents[0].model, /^dsh:/, 'the configured route survives a config-only edit');
});

test('editing a legacy shared profile migrates to an independent home without copying credentials', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.manifest().agents[0].model, /^dsh:/);
  const manifest = h.manifest();
  manifest.agents[0].dshHomeMode = 'shared';
  manifest.agents[0].dshSkillRoots = ['host-agents'];
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify(manifest));
  const shared = path.join(h.home, '.dsh');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, '.credentials.yaml'), 'test-original-credentials');
  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find(choice => choice.value?.id === 'primary').value },
    { match: /Change Primary/, answer: (choices) => {
      menuCalls += 1;
      return menuCalls === 1
        ? choices.find(choice => choice.label.trim() === 'DSH configuration & skills').value
        : choices.find(choice => choice.value === 'save').value;
    } },
    { match: /Migrate to independent DSH/, answer: true },
    { match: /Which skill directories/, answer: ['host-agents'] },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async ({ dataDir }) => { assert.equal(dataDir, h.dataDir); return dshRuntime({ route: 'deepseek/deepseek-chat' }); };
  fs.mkdirSync(path.join(h.home, '.dsh'), { recursive: true });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].dshHomeMode, 'isolated');
  assert.deepEqual(h.manifest().agents[0].dshSkillRoots, ['host-agents']);
  assert.equal(fs.readFileSync(path.join(shared, '.credentials.yaml'), 'utf8'), 'test-original-credentials');
  assert.doesNotMatch(fs.readFileSync(path.join(h.dataDir, 'dsh', 'home', '.credentials.yaml'), 'utf8'), /test-original-credentials/);
  assert.ok(!h.options.prompter.questions.includes('DSH configuration'));
});

test('declining shared profile migration keeps its model, roots and home', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.manifest().agents[0].model, /^dsh:/);
  const manifest = h.manifest();
  manifest.agents[0].dshHomeMode = 'shared';
  manifest.agents[0].dshSkillRoots = ['host-agents'];
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify(manifest));
  const shared = path.join(h.home, '.dsh');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, '.credentials.yaml'), 'test-original-credentials');
  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find(choice => choice.value?.id === 'primary').value },
    { match: /Change Primary/, answer: (choices) => {
      menuCalls += 1;
      return menuCalls === 1
        ? choices.find(choice => choice.label.trim() === 'DSH configuration & skills').value
        : choices.find(choice => choice.value === 'save').value;
    } },
    { match: /Migrate to independent DSH/, answer: false },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async ({ dataDir }) => { assert.equal(dataDir, h.dataDir); return dshRuntime({ route: 'deepseek/deepseek-chat' }); };
  fs.mkdirSync(path.join(h.home, '.dsh'), { recursive: true });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].dshHomeMode, 'shared');
  assert.equal(h.manifest().agents[0].model, manifest.agents[0].model);
  assert.ok(!h.options.prompter.questions.some(question => /Which skill directories|Add a model route/.test(question)));
  assert.deepEqual(h.manifest().agents[0].dshSkillRoots, ['host-agents']);
  assert.equal(fs.readFileSync(path.join(shared, '.credentials.yaml'), 'utf8'), 'test-original-credentials');
  assert.doesNotMatch(fs.readFileSync(path.join(h.dataDir, 'dsh', 'home', '.credentials.yaml'), 'utf8'), /test-original-credentials/);
  assert.ok(!h.options.prompter.questions.includes('DSH configuration'));
});

test('declining migration after reselecting DSH restores the original runtime choice', async (t) => {
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.manifest().agents[0].model, /^dsh:/);
  const manifest = h.manifest();
  manifest.agents[0].dshHomeMode = 'shared';
  manifest.agents[0].dshSkillRoots = ['host-agents'];
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify(manifest));
  const shared = path.join(h.home, '.dsh');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, '.credentials.yaml'), 'test-original-credentials');
  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find(choice => choice.value?.id === 'primary').value },
    { match: /Change Primary/, answer: (choices) => {
      menuCalls += 1;
      return menuCalls === 1
        ? choices.find(choice => choice.label.trim() === 'Agent runtime').value
        : choices.find(choice => choice.value === 'save').value;
    } },
    { match: /^Agent runtime$/, answer: choices => choices.find(choice => choice.value?.id === 'dsh').value },
    { match: /Migrate to independent DSH/, answer: false },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async ({ dataDir }) => { assert.equal(dataDir, h.dataDir); return dshRuntime({ route: 'deepseek/deepseek-chat' }); };
  fs.mkdirSync(path.join(h.home, '.dsh'), { recursive: true });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].dshHomeMode, 'shared');
  assert.equal(h.manifest().agents[0].model, manifest.agents[0].model);
  assert.ok(!h.options.prompter.questions.some(question => /Which skill directories|Add a model route/.test(question)));
  assert.deepEqual(h.manifest().agents[0].dshSkillRoots, ['host-agents']);
  assert.equal(fs.readFileSync(path.join(shared, '.credentials.yaml'), 'utf8'), 'test-original-credentials');
  assert.doesNotMatch(fs.readFileSync(path.join(h.dataDir, 'dsh', 'home', '.credentials.yaml'), 'utf8'), /test-original-credentials/);
  assert.ok(!h.options.prompter.questions.includes('DSH configuration'));
});

test('saving an instance whose own home serves a route replaces the bare dsh alias with the qualified id', async (t) => {
  // The state the owner's machine was in: the manifest says `dsh`, but the
  // instance's own DSH home serves a custom route. Setup must not keep the
  // alias, because `dsh` resolves to the built-in route that serves nothing.
  const h = harness(t, { runtimes: [dshRuntime(), ...OTHER_RUNTIMES], detectDsh: () => null, script: dshAnswers() });
  assert.equal(await setupCommand(h.options), 0);
  const configPath = path.join(h.home, '.ov-superagent', 'config.json');
  const initial = h.manifest();
  initial.agents[0].model = 'dsh';
  fs.writeFileSync(configPath, JSON.stringify(initial));
  assert.equal(h.manifest().agents[0].model, 'dsh');
  fs.mkdirSync(path.join(h.dataDir, 'dsh', 'home'), { recursive: true, mode: 0o700 });

  let menuCalls = 0;
  const script = [
    { match: /What to do/, answer: (choices) => choices.find((choice) => choice.value?.id === 'primary').value },
    {
      match: /Change Primary/,
      answer: (choices) => {
        menuCalls += 1;
        // Rename it (a change to save), then save.
        if (menuCalls === 1) return choices.find((choice) => choice.label.trim() === 'Bot name').value;
        return choices.find((choice) => choice.value === 'save').value;
      },
    },
    { match: /Bot name/, answer: 'OpenViking SuperAgent Two' },
  ];
  const output = new PassThrough();
  output.on('data', () => {});
  h.options.prompter = new ScriptedPrompter({ input: new PassThrough(), output, script });
  h.options.detect.dsh = async () => dshRuntime({ route: 'deepseek/deepseek-chat' });
  assert.equal(await setupCommand(h.options), 0);

  const manifest = h.manifest();
  assert.equal(manifest.agents[0].displayName, 'OpenViking SuperAgent Two');
  assert.equal(manifest.agents[0].model, 'dsh:deepseek/deepseek-chat');
  assert.equal(resolveRuntimeModelTarget(manifest.agents[0].model).runtime, 'dsh');
});

test('a bare provider/model would start the default runtime, so the manifest gets the qualified id', () => {
  // The second trap on this path: no runtime owns a bare `provider/model`, and
  // resolveRuntimeModelTarget falls through to the DEFAULT runtime (codex).
  assert.equal(resolveRuntimeModelTarget('deepseek/deepseek-chat').runtime, DEFAULT_RUNTIME_ID);
  const qualified = resolveRuntimeModelTarget('dsh:deepseek/deepseek-chat');
  assert.equal(qualified.runtime, 'dsh');
  assert.equal(qualified.model, 'deepseek/deepseek-chat');
});

test('the draft check seeds a throwaway DSH home, then removes it', async (t) => {
  const draft = {
    route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions',
    baseURL: 'http://127.0.0.1:9/v1', name: 'DeepSeek', keyEnv: 'DEEPSEEK_API_KEY', keyValue: 'sk-test-only',
  };
  let seen = null;
  const result = await validateDshModelDraft({
    bin: '/opt/dsh/bin/dsh',
    env: { PATH: '' },
    draft,
    probe: async (bin, { dataDir }) => {
      seen = {
        bin,
        dataDir,
        settings: JSON.parse(fs.readFileSync(path.join(dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml'), 'utf8')),
        credentials: fs.readFileSync(path.join(dataDir, 'dsh', 'home', '.credentials.yaml'), 'utf8'),
      };
      return { compatible: true, route: 'deepseek/deepseek-chat', routes: [{ provider: 'deepseek', models: ['deepseek-chat'], credential: true, error: '' }] };
    },
  });
  assert.equal(result.ok, true, result.reason || result.note);
  assert.equal(seen.bin, '/opt/dsh/bin/dsh');
  assert.equal(seen.settings[0].config.providers.deepseek.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.match(seen.credentials, /DEEPSEEK_API_KEY: "sk-test-only"/);
  assert.equal(fs.existsSync(seen.dataDir), false, 'the throwaway home is removed');
});

test('the draft check reports a route DSH did not offer', async () => {
  const draft = { route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', name: null, keyEnv: 'DEEPSEEK_API_KEY', keyValue: null };
  const result = await validateDshModelDraft({
    bin: 'dsh',
    env: {},
    draft,
    probe: async () => ({ compatible: true, route: '', routes: [{ provider: 'deepseek', models: [], credential: false, error: '' }], note: 'deepseek: 0 models' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.note, /0 models/);
});

test('a fresh DSH home is seeded with both documents, and only the route it was given', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-setup-dsh-write-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const written = await writeDshModelDraft({
    dataDir,
    draft: { route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', name: 'DeepSeek', keyEnv: 'OTHER_KEY', keyValue: 'sk-test-only' },
  });
  assert.equal(written.via, 'file');
  assert.equal(written.keyRef, 'OTHER_KEY');
  if (supportsFileModes) {
    assert.equal(fs.statSync(written.settings).mode & 0o777, 0o600);
    assert.equal(fs.statSync(written.credentials).mode & 0o777, 0o600);
  }
  const document = JSON.parse(fs.readFileSync(written.settings, 'utf8'));
  assert.deepEqual(Object.keys(document[0].config.providers), ['deepseek']);
});

test('an instance home that already has a settings document keeps every other route', async (t) => {
  // The merge path: once DSH has written the document, setup must not replace
  // it. It goes through the settings service, the same upsert the model menu
  // performs, so an existing route and its key survive.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-setup-dsh-merge-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const document = path.join(dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(document), { recursive: true, mode: 0o700 });
  fs.writeFileSync(document, `${JSON.stringify([{
    id: 'llm-pi-ai',
    config: { providers: { existing: { api: 'openai-completions', baseURL: 'http://127.0.0.1:8/v1', apiKeyEnv: 'EXISTING_API_KEY', models: [{ id: 'kept-model' }] } } },
  }])}\n`, { mode: 0o600 });
  const bin = installNodeCommand(dataDir, 'fake-dsh', { file: fileURLToPath(new URL('../../daemon/test/fake-dsh.mjs', import.meta.url)) });

  const written = await writeDshModelDraft({
    dataDir,
    bin,
    env: { PATH: process.env.PATH, DSH_HOME: '' },
    draft: { route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', name: 'DeepSeek', keyEnv: 'DEEPSEEK_API_KEY', keyValue: 'sk-test-only' },
  });
  assert.equal(written.via, 'service');
  const providers = JSON.parse(fs.readFileSync(document, 'utf8'))[0].config.providers;
  assert.deepEqual(Object.keys(providers).sort(), ['deepseek', 'existing']);
  assert.equal(providers.existing.apiKeyEnv, 'EXISTING_API_KEY');
  assert.equal(providers.deepseek.api, 'openai-completions');
  assert.equal(written.keyRef, 'DEEPSEEK_API_KEY');
  assert.match(fs.readFileSync(path.join(dataDir, 'dsh', 'home', '.credentials.yaml'), 'utf8'), /DEEPSEEK_API_KEY: "?sk-test-only"?/);
});

test('adding a route keeps the fields and models it does not name', () => {
  const spec = { route: 'deepseek', model: 'deepseek-chat', api: 'openai-completions', baseURL: 'http://one.test/v1', keyEnv: 'DEEPSEEK_API_KEY', name: 'DeepSeek' };
  const existing = { api: 'openai-completions', baseURL: 'http://old.test/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', transport: 'sse', models: [{ id: 'legacy', name: 'Legacy' }] };
  const [{ path: at, value }] = addModelOps({ deepseek: existing }, spec);
  assert.deepEqual(at, ['providers', 'deepseek']);
  assert.deepEqual(value, { ...existing, baseURL: 'http://one.test/v1', models: [...existing.models, { id: 'deepseek-chat', name: 'DeepSeek' }] });
  assert.deepEqual(addModelOps({ deepseek: value }, spec)[0].value, value, 'the same write again changes nothing');
});

test('a route write refuses a shared reference and the shapes the prompts refuse', () => {
  const base = { route: 'r', model: 'm', api: 'openai-completions', baseURL: 'http://one.test/v1', keyEnv: 'R_API_KEY', name: null };
  const providers = { other: { apiKeyEnv: 'R_API_KEY', models: [] } };
  assert.throws(() => addModelOps(providers, base), (error) => /R_API_KEY/.test(error.message) && /other/.test(error.message));
  for (const wrong of [{ route: 'has space' }, { route: 'a/b' }, { model: 'has space' }, { baseURL: 'ftp://one.test/v1' }, { keyEnv: 'BAD KEY' }]) {
    assert.throws(() => addModelOps({}, { ...base, ...wrong }), undefined, JSON.stringify(wrong));
  }
  assert.equal(addModelOps({}, base)[0].value.apiKeyEnv, 'R_API_KEY');
});

test('a model id follows the /model grammar, measured with its route', () => {
  for (const id of ['model@2026-01', 'm+v1', 'group/model', 'x'.repeat(247)]) assert.equal(modelIdProblem('deepseek', id), null, id);
  for (const id of ['has space', 'model\x01', 'x'.repeat(248)]) assert.ok(modelIdProblem('deepseek', id), id);
});

test('a gateway route id comes from the registry label, not from a public suffix', () => {
  // Two unrelated registries under the same public suffix must not collide: the
  // route id is also the model id prefix the operator types.
  assert.equal(routeFromGateway('https://api.example.co.uk/v1'), 'example');
  assert.equal(routeFromGateway('https://api.example.com.cn/v1'), 'example');
  assert.equal(routeFromGateway('https://gw.example.com.au/v1'), 'example');
  assert.equal(routeFromGateway('https://a.b.c.d.example.co.uk/v1'), 'example');
  assert.equal(routeFromGateway('https://api.corp.example.com.cn/v1'), 'example');
  // The plain single-label suffix keeps its existing answer.
  assert.equal(routeFromGateway('https://api.deepseek.com/v1'), 'deepseek');
  // A host that is only a suffix has no registry label; the leftmost stands in
  // rather than producing an empty id.
  assert.equal(routeFromGateway('https://co.uk/v1'), 'co');
  // Non-DNS hosts keep the generic answer.
  assert.equal(routeFromGateway('http://192.0.2.10:3425/v1'), 'gateway');
  assert.equal(routeFromGateway('http://[2001:db8::1]:8080/v1'), 'gateway');
  assert.equal(routeFromGateway('not a url'), 'gateway');
});

test('the protocol defaults to what the gateway URL implies', () => {
  assert.equal(guessProtocol('https://api.deepseek.com/v1'), 'openai-completions');
  assert.equal(guessProtocol('https://api.anthropic.com/v1'), 'anthropic-messages');
  assert.equal(guessProtocol('https://gateway.test/anthropic'), 'anthropic-messages');
  assert.equal(guessProtocol('https://api.openai.com/v1'), 'openai-responses');
  assert.equal(guessProtocol('https://gateway.test/codex/v1'), 'openai-responses');
});

// A host that answers the handshake and the read, and refuses one method.
const REFUSING_DSH = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const methods = ${JSON.stringify(DSH_CONTROL_METHODS)};
const answers = {
  'superagent/hello': { protocol: ${JSON.stringify(DSH_HOST_PROTOCOL)}, version: ${DSH_HOST_PROTOCOL_VERSION}, methods },
  'superagent/settings/describe': { ns: 'llm-pi-ai', descriptor: { revision: 0, value: { providers: {} } } },
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  fs.appendFileSync(process.env.CALLS, method + '\\n');
  const reply = method === process.env.REFUSE
    ? { error: { code: -32603, message: 'refused', data: { code: process.env.REFUSE_CODE } } }
    : { result: answers[method] ?? {} };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n', () => { if (method === 'shutdown') process.exit(0); });
});
`;

function refusingWrite(t, refuse, code = '') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-route-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = path.join(dataDir, 'calls');
  const home = path.join(dataDir, 'dsh', 'home');
  // An existing document is what sends the write through DSH.
  const settings = path.join(home, 'profiles', 'sdk-preset', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(settings), { recursive: true, mode: 0o700 });
  fs.writeFileSync(settings, '[]\n', { mode: 0o600 });
  return {
    home,
    calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n'),
    write: () => writeDshModelDraft({
      dataDir,
      draft: { route: 'newroute', model: 'm1', api: 'openai-completions', baseURL: 'http://new.test/v1', name: 'New', keyEnv: 'NEWROUTE_API_KEY', keyValue: 'sk-test' },
      bin: installNodeCommand(dataDir, 'fake-dsh', { body: REFUSING_DSH }),
      env: { PATH: process.env.PATH, CALLS: calls, REFUSE: refuse, REFUSE_CODE: code },
    }),
  };
}

dshTest('a refused key leaves the route unwritten', async (t) => {
  const f = refusingWrite(t, 'superagent/credentials/set');
  await assert.rejects(f.write(), /refused/);
  assert.ok(!f.calls().includes('superagent/settings/mutate'));
});

dshTest('a refused route takes its key back, and an override names the home patch', async (t) => {
  const f = refusingWrite(t, 'superagent/settings/mutate', 'SETTINGS_OVERRIDDEN');
  await assert.rejects(f.write(), (error) => error.message.includes(path.join(f.home, 'cordis.patch.yml')));
  assert.ok(f.calls().includes('superagent/credentials/unset'));
});

dshTest('a concurrent change is reported, and the stored key is kept', async (t) => {
  const f = refusingWrite(t, 'superagent/settings/mutate', 'SETTINGS_CONFLICT');
  await assert.rejects(f.write(), /请重试|try again/);
  const calls = f.calls();
  assert.equal(calls.filter((method) => method === 'superagent/settings/mutate').length, 1);
  assert.ok(calls.includes('superagent/credentials/set'));
  assert.ok(!calls.includes('superagent/credentials/unset'));
});
