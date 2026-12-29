// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import deployment from '../../../deployment-config.cjs';
import { activeJudge, validateChoice } from '../src/runtime-judge.mjs';
import { askPi, cachedChoices, runtimeCatalog } from '../src/judge-runtimes.mjs';

const input = { profile: { names: [], tasks: [] }, messages: [{ sender: 'test', atMs: 1, text: 'synthetic' }] };
const piModel = { provider: 'sample', id: 'pi-a', reasoning: false };
const fakePi = async () => ({ models: { getAvailable: async () => [piModel, { ...piModel, id: 'other', type: 'image' }] } });

test('a live router change updates the next decision and never reroutes an independent choice', async () => {
  const state = { runtime: 'pi', model: 'sample/one', effort: 'off' };
  const host = { config: {}, agentRuntime: { snapshot: () => state } };
  const calls = [];
  const classify = async (_, target, material) => {
    assert.match(material, /synthetic/);
    calls.push(target.model);
    return { p: 1, reason: null };
  };
  const follow = activeJudge(host, { source: 'router' }, { classify });
  const fixed = activeJudge(host, { source: 'pi', model: 'sample/fixed' }, { classify });
  await follow.ask(input);
  state.model = 'sample/two';
  await follow.ask(input);
  state.phase = 'switching';
  await assert.rejects(follow.ask(input), /unavailable/);
  state.phase = 'ready';
  for (const runtime of ['copilot', 'codex', 'unknown']) {
    state.runtime = runtime;
    await assert.rejects(follow.ask(input), /unavailable/);
    assert.throws(() => validateChoice(host, { source: 'router' }), /unavailable/);
    assert.equal((await runtimeCatalog(host, runtime)).status, 400);
  }
  await fixed.ask(input);
  assert.deepEqual(calls, ['sample/one', 'sample/two', 'sample/fixed']);
});

test('separate per-host catalogues, coalesced reads, supported efforts and model types', async () => {
  const host = {};
  let count = 0;
  const loadPi = async () => { count++; return fakePi(); };
  const result = await Promise.all([1, 2].map(() => runtimeCatalog(host, 'pi', { loadPi })));
  assert.equal(count, 1);
  assert.deepEqual(result[0], result[1]);
  assert.deepEqual(cachedChoices({}, 'pi'), []);
  assert.deepEqual(result[0].body.models, [{ id: 'sample/pi-a', efforts: ['off'], defaultEffort: '' }]);
  validateChoice(host, { source: 'pi', model: 'sample/pi-a' });
  assert.throws(() => validateChoice(host, { source: 'pi', model: 'unlisted' }), /unavailable/);
  assert.throws(() => validateChoice(host, { source: 'pi', model: 'sample/pi-a', effort: 'high' }), /unavailable/);
  const failure = await runtimeCatalog({}, 'pi', { loadPi: async () => { throw Error('private'); } });
  assert.deepEqual(failure, { status: 400, body: { error: 'judge_catalog_unavailable' } });
});

test('the runtime config accepts only selectors, never bin paths or credentials', () => {
  const parse = deployment.parseRuntimeJudge;
  for (const value of [{ source: 'router' },
    { source: 'pi', model: 'provider/chat', effort: 'off' }]) assert.deepEqual(parse(value), value);
  for (const bad of [{ source: 'codex', model: 'known' }, { source: 'copilot', model: 'a' },
    { source: 'router', model: 'fixed' }, { source: 'copilot', model: 'a', bin: 'x' },
    { source: 'pi', model: 'a', apiKey: 'fake' }, { source: 'unknown', model: 'abc' }]) assert.throws(() => parse(bad));
});

test('Pi receives only the prompt without agent tools and requires a complete verdict', async () => {
  const { models } = await fakePi();
  let response = { stopReason: 'stop', content: [{ type: 'text', text: '{"verdict":"ignore"}' }] };
  models.completeSimple = async (model, context, options) => {
    assert.equal(model, piModel);
    assert.deepEqual(context.tools, []);
    assert.equal(context.messages.length, 1);
    assert.equal(context.messages[0].content, 'synthetic');
    assert.equal(options.maxRetries, 0);
    return response;
  };
  const run = (model = 'sample/pi-a') => askPi({}, { model }, 'synthetic', { load: async () => ({ models }) });
  assert.deepEqual(await run(), { p: 0, reason: null });
  response.content.push({ type: 'toolCall' });
  await assert.rejects(run(), /failed/);
  await assert.rejects(run('missing'), /unavailable/);
});
