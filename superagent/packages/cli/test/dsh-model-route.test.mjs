// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The rules and the settings-service write behind the DSH model route that
// `ovsa setup` and the console add.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DSH_BRIDGE_CLI_METHODS } from '../../daemon/src/dsh-runtime.mjs';
import { test } from '../../daemon/test/dsh-node-gate.mjs';
import { installNodeCommand } from '../../daemon/test/fake-executable.mjs';
import { addModelOps, modelIdProblem, parseModelId } from '../src/dsh-model-plan.mjs';
import { writeModelDraft } from '../src/dsh-model-store.mjs';
import { guessProtocol, routeFromGateway } from '../src/dsh-model-wizard.mjs';
import { setLanguage } from '../src/i18n.mjs';

setLanguage('en');

const DEEPSEEK = {
  api: 'openai-completions',
  baseURL: 'http://127.0.0.1:8080/v1',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  displayName: 'DeepSeek Gateway',
  models: [
    { id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text', 'image'], contextWindow: 1000000, maxTokens: 384000 },
  ],
};

const baseSpec = {
  route: 'deepseek',
  model: 'deepseek-chat',
  api: 'openai-completions',
  baseURL: DEEPSEEK.baseURL,
  keyEnv: null,
  name: null,
  input: null,
  contextWindow: null,
  maxTokens: null,
  noReasoning: false,
};

function applyOps(providers, ops) {
  const next = structuredClone(providers);
  for (const op of ops) {
    const keys = op.path.slice(1);
    if (op.op === 'unset') {
      let node = next;
      for (const key of keys.slice(0, -1)) node = node?.[key];
      if (node) delete node[keys[keys.length - 1]];
      continue;
    }
    let node = next;
    for (const key of keys.slice(0, -1)) {
      if (!node[key] || typeof node[key] !== 'object') node[key] = {};
      node = node[key];
    }
    node[keys[keys.length - 1]] = structuredClone(op.value);
  }
  return next;
}

test('addModelOps creates a route, keeps unnamed fields, and is idempotent', () => {
  const spec = {
    ...baseSpec,
    name: 'DeepSeek Gateway',
    input: ['text', 'image'],
    contextWindow: 1000000,
    maxTokens: 384000,
  };
  const notes = [];
  const seeded = applyOps({}, addModelOps({}, spec, { notes }));
  assert.deepEqual(seeded.deepseek, {
    api: 'openai-completions',
    baseURL: DEEPSEEK.baseURL,
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    displayName: 'DeepSeek Gateway',
    models: [{
      id: 'deepseek-chat', name: 'DeepSeek Gateway', input: ['text', 'image'], contextWindow: 1000000, maxTokens: 384000,
    }],
  });

  // The same spec again changes nothing; a spec that does not name a field
  // leaves it alone.
  const again = addModelOps(seeded, spec, { notes });
  assert.deepEqual(applyOps(seeded, again), seeded);
  const updated = addModelOps(seeded, { ...baseSpec, name: 'DeepSeek Chat', noReasoning: true }, { notes });
  const profile = applyOps(seeded, updated).deepseek;
  assert.equal(profile.models.length, 1, 'the same model id updates in place instead of appending');
  assert.deepEqual(profile.models[0], {
    id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text', 'image'], contextWindow: 1000000, maxTokens: 384000,
    reasoningEfforts: false,
  });
  assert.equal(profile.baseURL, DEEPSEEK.baseURL);
  assert.equal(profile.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(profile.displayName, 'DeepSeek Gateway', 'a later write does not rename the route');

  // A second model keeps the first one and the route's other fields.
  const second = applyOps(seeded, addModelOps(seeded, { ...baseSpec, model: 'group/second-model', input: ['text'] }, { notes }));
  assert.deepEqual(second.deepseek.models.map((model) => model.id), ['deepseek-chat', 'group/second-model']);
  assert.equal(second.deepseek.apiKeyEnv, 'DEEPSEEK_API_KEY', 'an existing route keeps its reference');
});

test('addModelOps defaults the protocol of a new route and honours an explicit reference', () => {
  const profile = applyOps({}, addModelOps({}, {
    ...baseSpec, route: 'gateway', model: 'model-a', api: null, baseURL: 'https://gateway.test/v1', keyEnv: 'CUSTOM_REF_KEY',
  })).gateway;
  assert.equal(profile.api, 'openai-completions', 'a new route defaults to the completion protocol');
  assert.equal(profile.apiKeyEnv, 'CUSTOM_REF_KEY');
  assert.equal(profile.models[0].id, 'model-a');
  assert.ok(!('reasoningEfforts' in profile.models[0]), 'reasoning is only declared when asked for');
});

test('addModelOps merges into an existing route instead of replacing it', () => {
  const providers = {
    deepseek: { ...DEEPSEEK, transport: 'sse', defaultInput: ['text'], models: [{ id: 'legacy-model', name: 'Legacy' }] },
  };
  const profile = applyOps(providers, addModelOps(providers, { ...baseSpec, name: 'DeepSeek Chat' })).deepseek;
  assert.equal(profile.transport, 'sse', 'an unnamed field survives the upsert');
  assert.deepEqual(profile.defaultInput, ['text']);
  assert.equal(profile.api, 'openai-completions');
  assert.deepEqual(profile.models.map((model) => model.id), ['legacy-model', 'deepseek-chat']);
});

// P1-1: a new route derives its reference from its name, and two legal names
// can derive the same one. The second route must not silently point at the
// first route's credential.
test('addModelOps does not hand a new route a reference another route already resolves', () => {
  const notes = [];
  const first = applyOps({}, addModelOps({}, { ...baseSpec, route: 'foo-bar', model: 'model-one', baseURL: 'http://one.test/v1' }, { notes }));
  const second = applyOps(first, addModelOps(first, { ...baseSpec, route: 'foo_bar', model: 'model-two', baseURL: 'http://two.test/v1' }, { notes }));
  assert.equal(second['foo-bar'].apiKeyEnv, 'FOO_BAR_API_KEY');
  assert.notEqual(second.foo_bar.apiKeyEnv, 'FOO_BAR_API_KEY',
    'the second route must not resolve the first route\'s secret');
  assert.match(second.foo_bar.apiKeyEnv, /^FOO_BAR_API_KEY_\d+$/);
  assert.ok(notes.some((note) => /already used by foo-bar/.test(note)), 'the disambiguation is reported');

  // A route that already has its own reference keeps it on a later write.
  const third = applyOps(second, addModelOps(second, { ...baseSpec, route: 'foo_bar', model: 'model-three' }, { notes }));
  assert.equal(third.foo_bar.apiKeyEnv, second.foo_bar.apiKeyEnv);
});

// The verifier found `add r1/m --key-env SHARED` twice silently gave two routes
// one reference: the same shared-secret state the migration must never write.
// An explicit reuse is the one place the operator asks for it, so it is refused
// with the sentence that explains what sharing a reference means.
test('addModelOps refuses a reference another route already resolves', () => {
  const notes = [];
  const providers = applyOps({}, addModelOps({}, {
    ...baseSpec, route: 'foo-bar', model: 'm1', baseURL: 'http://one.test/v1', keyEnv: 'SHARED_API_KEY',
  }, { notes }));
  assert.throws(
    () => addModelOps(providers, { ...baseSpec, route: 'foo_bar', model: 'm1', baseURL: 'http://two.test/v1', keyEnv: 'SHARED_API_KEY' }, { notes }),
    /SHARED_API_KEY[\s\S]*already resolved by foo-bar[\s\S]*another reference/,
  );
  // The route that owns the reference may keep naming it: that is an upsert,
  // not a share.
  const own = applyOps(providers, addModelOps(providers, { ...baseSpec, route: 'foo-bar', model: 'm2', keyEnv: 'SHARED_API_KEY' }, { notes }));
  assert.equal(own['foo-bar'].apiKeyEnv, 'SHARED_API_KEY');
});

test('addModelOps warns when an existing route already shares its reference', () => {
  // A hand-edited document can share one reference between two routes. The
  // write is an upsert and does not re-point them, but the sharing is said out
  // loud instead of staying invisible.
  const providers = {
    'foo-bar': { api: 'openai-completions', baseURL: 'http://one.test/v1', apiKeyEnv: 'SHARED_API_KEY', models: [{ id: 'm1' }] },
    foo_bar: { api: 'openai-completions', baseURL: 'http://two.test/v1', apiKeyEnv: 'SHARED_API_KEY', models: [{ id: 'm1' }] },
  };
  const notes = [];
  addModelOps(providers, { ...baseSpec, route: 'foo_bar', model: 'm2' }, { notes });
  assert.ok(notes.some((note) => /also resolved by foo-bar/.test(note)));
  assert.ok(notes.some((note) => /same secret/.test(note)));
});

test('addModelOps refuses the shapes the prompts would have refused', (t) => {
  // The write seam, not only the wizard: `writeModelDraft` and setup both reach
  // it, so a route the CLI could no longer address must not get written.
  const base = {
    api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', name: null,
    keyEnv: null, input: null, contextWindow: null, maxTokens: null, noReasoning: false,
  };
  const rejected = [
    [{ ...base, route: 'has space', model: 'm' }, /route (id|name)/],
    [{ ...base, route: 'a/b', model: 'm' }, /route (id|name)/],
    [{ ...base, route: 'r', model: 'has space' }, /model (id|name)/],
    [{ ...base, route: 'r', model: 'm', baseURL: 'ftp://127.0.0.1:9/v1' }, /http\(s\)/],
    [{ ...base, route: 'r', model: 'm', keyEnv: 'BAD KEY' }, /credential reference/],
  ];
  for (const [spec, pattern] of rejected) {
    assert.throws(() => addModelOps({}, spec), pattern, `should refuse ${spec.route}/${spec.model}`);
  }
  // The legitimate shape still writes.
  const ops = addModelOps({}, { ...base, route: 'ok', model: 'm' });
  assert.equal(ops[0].path[1], 'ok');
  assert.deepEqual(ops[0].value.models.map((entry) => entry.id), ['m']);
});

// The shared model-id contract (brief §4): the CLI validates the model half of
// `<route>/<model>` with the same grammar the daemon uses, which admits `@`.
test('the model id is validated with the shared grammar', () => {
  // The wizard validates the id it is given with this helper; the flags are
  // gone, so the rule is asserted where it lives.
  // A control character is what the shared grammar refuses; a space is a legal
  // id for a real dsh, so OpenViking SuperAgent must not invent a narrower rule.
  assert.match(modelIdProblem('deepseek', 'model\x01'), /Invalid model name/);
  assert.equal(modelIdProblem('deepseek', 'model@2026-01'), null);
  // A space is served by DSH but stays out of OpenViking SuperAgent's grammar: the id is refused
  // and the message says why, rather than writing an id `/model` could never
  // select.
  assert.match(modelIdProblem('deepseek', 'has space'), /Invalid model name/);
});

// P2-4: the length bound is the one in the shared grammar, and `/model` applies
// it to the *complete* `<route>/<model>` argument (commands.mjs tests
// `command.arg`). The wizard validates the same complete string, so measuring
// only the model half would accept an id that `/model` then refused.
test('the model-id bound applies to the complete route/model id', async (t) => {
  const { MODEL_ID_PATTERN } = await import('../../daemon/src/runtime-catalog.mjs');
  const bound = Number(/\{1,(\d+)\}/.exec(MODEL_ID_PATTERN.source)?.[1]);
  assert.equal(bound, 256, 'the shared grammar is the single source of the bound');
  const route = 'deepseek';
  const idOfLength = (length) => `m${'x'.repeat(length - 1)}`;

  // A complete id of exactly `bound` characters is the last legal one.
  const exactId = idOfLength(bound - route.length - 1);
  assert.equal(`${route}/${exactId}`.length, bound);
  assert.equal(modelIdProblem(route, exactId), null);

  // One character more is refused, and the message states the bound.
  const overId = idOfLength(bound - route.length);
  assert.equal(`${route}/${overId}`.length, bound + 1);
  assert.match(modelIdProblem(route, overId), new RegExp(String(bound)));

  // The review's case: a 256-character model half is legal on its own, but with
  // a route in front the complete id is 263 characters and cannot be selected.
  const longHalf = idOfLength(256);
  assert.equal(MODEL_ID_PATTERN.test(longHalf), true, 'the model half alone matches');
  assert.match(modelIdProblem(route, longHalf), /263|256/);

  // The model half may contain slashes; the bound counts the whole id.
  assert.equal(modelIdProblem(route, 'deepseek-chat'), null);
  assert.match(modelIdProblem(route, `group/${idOfLength(252)}`), new RegExp(String(bound)));
  assert.deepEqual(parseModelId('deepseek/deepseek-chat'), { route: 'deepseek', model: 'deepseek-chat' });
});

// The measured gap: a real DSH 0.2.2-rc.1 lists and selects `m+v1`, so the
// shared grammar admits it; the wizard validates with that same grammar.
test('the shared grammar admits the "+" a real DSH serves', () => {
  assert.equal(modelIdProblem('deepseek', 'm+v1'), null);
  assert.deepEqual(parseModelId('deepseek/m+v1'), { route: 'deepseek', model: 'm+v1' });
  assert.deepEqual(
    applyOps({}, addModelOps({}, { ...baseSpec, route: 'deepseek', model: 'm+v1' })).deepseek.models.map((model) => model.id),
    ['m+v1'],
  );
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

// A bridge that answers the handshake and the read, and refuses one method.
const REFUSING_DSH = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const methods = ${JSON.stringify(DSH_BRIDGE_CLI_METHODS)};
const answers = {
  'superagent/hello': { bridge: 'superagent-dsh-bridge', version: 2, methods },
  'superagent/settings/describe': { ns: 'llm-pi-ai', descriptor: process.env.REFUSE === 'describe' ? null : { revision: 0, value: { providers: {} } } },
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
  return {
    home,
    calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n'),
    write: () => writeModelDraft({
      dataDir,
      draft: { route: 'newroute', model: 'm1', api: 'openai-completions', baseURL: 'http://new.test/v1', name: 'New', keyEnv: null, keyValue: 'sk-test' },
      bin: installNodeCommand(dataDir, 'fake-dsh', { body: REFUSING_DSH }),
      env: { PATH: process.env.PATH, CALLS: calls, REFUSE: refuse, REFUSE_CODE: code },
    }),
  };
}

test('a refused key leaves the route unwritten', async (t) => {
  const f = refusingWrite(t, 'superagent/credentials/set');
  await assert.rejects(f.write(), /refused/);
  assert.ok(!f.calls().includes('superagent/settings/mutate'));
});

test('a refused route takes its key back, and an override names the home patch', async (t) => {
  const f = refusingWrite(t, 'superagent/settings/mutate', 'SETTINGS_OVERRIDDEN');
  await assert.rejects(f.write(), (error) => error.message.includes(path.join(f.home, 'cordis.patch.yml')));
  assert.ok(f.calls().includes('superagent/credentials/unset'));
});

test('an unreadable settings document is named, and nothing is written', async (t) => {
  const f = refusingWrite(t, 'describe');
  await assert.rejects(f.write(), (error) => error.message.includes(path.join(f.home, 'profiles', 'sdk', 'cordis.patch.yml')));
  assert.ok(!f.calls().includes('superagent/credentials/set'));
});
