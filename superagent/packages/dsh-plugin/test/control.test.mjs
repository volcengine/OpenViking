// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Model catalogue, selection, settings and credentials over fake DSH services.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelControl } from '../src/control.ts';

function modelFixture({ llm, settings, credentials, ...bounds } = {}) {
  const services = { llm, settings, credentials };
  const agent = { selections: [], model: { select(selection) { agent.selections.push(selection); } } };
  return { agent, control: new ModelControl({ get: name => services[name] }, bounds) };
}

test('superagent/llm/models isolates one route and reports its configured credential', async () => {
  const llm = {
    listProviders: () => [{ id: 'good', name: 'Good' }, { id: 'bad', name: 'Bad' }],
    listModels: async (provider) => {
      if (provider === 'bad') throw Object.assign(new Error('no credential for bad'), { code: 'MISSING_CREDENTIAL' });
      return [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text', 'image'] }];
    },
  };
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: { good: { apiKeyEnv: 'GOOD_KEY' } } } }],
  };
  const credentials = { describe: async (ref) => ({ configured: ref === 'GOOD_KEY' }) };
  const { control } = modelFixture({ llm, settings, credentials });

  const result = await control.models();
  assert.deepEqual(result.providers.map(provider => provider.provider), ['good', 'bad']);
  assert.deepEqual(result.providers[0], {
    provider: 'good',
    name: 'Good',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text', 'image'], efforts: null }],
    error: null,
    credential: { ref: 'GOOD_KEY', present: true, known: true },
  });
  // The failing route is reported, not fatal, and carries no credential block.
  assert.equal(result.providers[1].error.code, 'MISSING_CREDENTIAL');
  assert.deepEqual(result.providers[1].models, []);
  assert.equal(result.providers[1].credential, null);
});

test('superagent/llm/models distinguishes an unread credential from a missing one', async () => {
  const llm = { listProviders: () => [{ id: 'seeded', name: 'Seeded' }], listModels: async () => [] };
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: { seeded: { apiKeyEnv: 'SEEDED_KEY' } } } }],
  };
  // credentials is the only service that activates late; the catalogue still
  // answers and says the state is unknown instead of claiming it is absent.
  const unactivated = modelFixture({ llm, settings });
  const [pending] = (await unactivated.control.models()).providers;
  assert.deepEqual(pending.credential, { ref: 'SEEDED_KEY', present: null, known: false });

  const unreadable = { describe: async () => { throw new Error('credential store is unreadable'); } };
  const { control } = modelFixture({ llm, settings, credentials: unreadable });
  const [failed] = (await control.models()).providers;
  assert.deepEqual(failed.credential, { ref: 'SEEDED_KEY', present: null, known: false });

  const absent = { describe: async () => ({ configured: false }) };
  const known = modelFixture({ llm, settings, credentials: absent });
  const [configured] = (await known.control.models()).providers;
  assert.deepEqual(configured.credential, { ref: 'SEEDED_KEY', present: false, known: true });
});

test('superagent/llm/models keeps the answer when a provider hangs', async () => {
  const llm = {
    listProviders: () => [{ id: 'fast', name: 'Fast' }, { id: 'hung', name: 'Hung' }],
    listModels: (provider) => provider === 'hung'
      ? new Promise(() => {})
      : Promise.resolve([{ id: 'm', name: 'M' }]),
  };
  const { control } = modelFixture({ llm, modelsTimeoutMs: 20 });
  const result = await control.models();
  assert.deepEqual(result.providers[0].models, [{ id: 'm', name: 'M', inputModalities: null, efforts: null }]);
  assert.equal(result.providers[1].error.code, 'BRIDGE_TIMEOUT');
});

test('superagent/llm/models reports NOT_READY before the llm service activates', async () => {
  const { control } = modelFixture({});
  await assert.rejects(
    () => control.models(),
    (error) => error.code === -32002
      && error.data?.code === 'NOT_READY'
      && error.data?.service === 'llm',
  );
});

test('superagent/llm/model/info returns DSH model metadata unchanged', async () => {
  const info = {
    provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat',
    inputModalities: ['text'], context: { contextWindow: 1000 },
    reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
  };
  const llm = { resolveModelInfo: async (provider, model) => ({ ...info, provider, id: model }) };
  const { control } = modelFixture({ llm });
  assert.deepEqual(await control.modelInfo({ provider: 'deepseek', model: 'deepseek-chat' }), info);
  await assert.rejects(
    () => control.modelInfo({ provider: '', model: 'x' }),
    (error) => error.code === -32602,
  );
});

test('superagent/llm/model/info answers a hung adapter with BRIDGE_TIMEOUT instead of waiting', async () => {
  // The metadata lookup is local in DSH, but the adapter behind it is not.
  // Unbounded, this handler would hold the request until the caller's own timeout
  // and then write a late response onto the wire.
  const llm = { resolveModelInfo: () => new Promise(() => {}) };
  const { control } = modelFixture({ llm, modelInfoTimeoutMs: 20 });
  await assert.rejects(
    () => control.modelInfo({ provider: 'deepseek', model: 'deepseek-chat' }),
    (error) => error.code === 'BRIDGE_TIMEOUT'
      && /resolveModelInfo\(deepseek\/deepseek-chat\) timed out after 20ms/.test(error.message),
  );
});

test('superagent/session/model/select records the request, not the resolved default effort', async () => {
  const calls = [];
  const llm = {
    resolveCallConfig: async (selection) => {
      calls.push(selection);
      // resolveCallConfig materializes the adapter default and maxTokens; neither
      // may be recorded as the caller's choice.
      return { ...selection, reasoningEffort: selection.reasoningEffort ?? 'high', maxTokens: 256000 };
    },
  };
  const { control, agent } = modelFixture({ llm });
  const selected = await control.selectModel(agent, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(calls, [{ provider: 'deepseek', model: 'deepseek-chat' }]);
  assert.deepEqual(selected, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null });
  assert.deepEqual(agent.selections, [{ provider: 'deepseek', model: 'deepseek-chat' }]);
});

test('superagent/session/model/select records an explicit effort and returns only the request', async () => {
  const calls = [];
  const llm = {
    resolveCallConfig: async (selection) => {
      calls.push(selection);
      return { ...selection, reasoningEffort: 'max', maxTokens: 1 };
    },
  };
  const { control, agent } = modelFixture({ llm });
  const selected = await control.selectModel(agent, {
    provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low',
  });
  assert.deepEqual(calls, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }]);
  assert.deepEqual(selected, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' });
  assert.deepEqual(agent.selections, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }]);
  assert.equal('maxTokens' in selected, false);
});

test('superagent/session/model/select never selects when validation fails', async () => {
  const llm = {
    resolveCallConfig: async () => {
      throw Object.assign(new Error('does not support reasoning effort "xhigh"'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
    },
  };
  const { control, agent } = modelFixture({ llm });
  await assert.rejects(
    () => control.selectModel(agent, { provider: 'deepseek', model: 'm', reasoningEffort: 'xhigh' }),
    (error) => error.code === 'UNSUPPORTED_REASONING_EFFORT',
  );
  assert.deepEqual(agent.selections, []);
});

test('superagent/settings rejects every namespace but llm-pi-ai', async () => {
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', revision: 3, value: { providers: {} } }],
    mutate: async () => {},
  };
  const { control } = modelFixture({ settings });
  assert.deepEqual(control.describeSettings({ ns: 'llm-pi-ai' }), {
    ns: 'llm-pi-ai', descriptor: { ns: 'llm-pi-ai', revision: 3, value: { providers: {} } },
  });
  await assert.rejects(
    () => control.mutateSettings({ ns: 'llm', ops: [{ op: 'set', path: ['x'], value: 1 }] }),
    (error) => error.code === -32602 && /namespace/.test(error.message),
  );
  await assert.rejects(
    () => control.mutateSettings({ ns: 'llm-pi-ai', ops: [] }),
    (error) => error.code === -32602 && /ops/.test(error.message),
  );
});

test('superagent/credentials validates the reference and never echoes the value', async () => {
  const stored = [];
  const credentials = {
    set: async (ref, value) => { stored.push([ref, value]); },
    unset: async () => {},
  };
  const { control } = modelFixture({ credentials });
  await assert.rejects(
    () => control.setCredential({ ref: 'not a ref', value: 'secret-value' }),
    (error) => error.code === -32602 && !error.message.includes('secret-value'),
  );
  await assert.rejects(
    () => control.setCredential({ ref: 'DEEPSEEK_KEY', value: '' }),
    (error) => error.code === -32602,
  );
  assert.deepEqual(await control.setCredential({ ref: 'DEEPSEEK_KEY', value: 'k' }), { ok: true });
  assert.deepEqual(stored, [['DEEPSEEK_KEY', 'k']]);
});

test('the efforts of a catalogue come with it when asked for, and one lookup that fails is unknown, not empty', async () => {
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => ['a', 'b', 'c'].map(id => ({ id, name: id })),
    resolveModelInfo: async (_provider, model) => {
      if (model === 'b') throw new Error('no metadata');
      return model === 'a' ? { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } : {};
    },
  };
  const { control } = modelFixture({ llm });
  const efforts = async params => (await control.models(params)).providers[0].models.map(model => model.efforts);
  assert.deepEqual(await efforts({ efforts: true }), [['low', 'high'], null, []]);
  assert.deepEqual(await efforts(), [null, null, null]);

  llm.resolveModelInfo = () => new Promise(() => {});
  const slow = modelFixture({ llm, modelInfoTimeoutMs: 20, effortsBudgetMs: 10 });
  assert.deepEqual((await slow.control.models({ efforts: true })).providers[0].models.map(model => model.efforts), [null, null, null]);
});
