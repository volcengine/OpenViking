// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Listen } from '../src/listen.mjs';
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

const fixed = { source: 'pi', model: 'sample/pi-a', effort: 'off' };
const reply = text => ({ stopReason: 'stop', content: [{ type: 'text', text }] });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function isolatePi(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-judge-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

test('Pi parses only complete bare or fenced decisions with a bounded single-line reason', async () => {
  const { models } = await fakePi();
  const run = text => {
    models.completeSimple = async () => reply(text);
    return askPi({}, fixed, 'synthetic', { load: async () => ({ models }) });
  };
  const raw = JSON.stringify({ verdict: 'notify', reason: ' first\nsecond ' });
  for (const text of [raw, '```JSON\r\n' + raw + '\r\n```', ' ```\n' + raw + '\n``` ']) {
    assert.deepEqual(await run(text), { p: 1, reason: 'first ⏎ second' });
  }
  assert.deepEqual(await run(JSON.stringify({ verdict: 'ignore', reason: '文'.repeat(201) })), { p: 0, reason: '文'.repeat(200) });
  assert.deepEqual(await run('{"verdict":"ignore","reason":123}'), { p: 0, reason: null });
  for (const invalid of ['{"verdict":true}', '{"verdict":"maybe"}', '[]', 'null', raw + raw, 'ignore ' + raw,
    '```js\n' + raw + '\n```', '```json\n' + raw, raw + '```', '```json\n' + raw + '\n``` extra']) {
    await assert.rejects(run(invalid), /malformed answer/);
  }
});

test('Pi shares discovery only inside one active judge, never a conversation or a decision', async t => {
  const dir = isolatePi(t);
  t.mock.timers.enable({ apis: ['Date'] });
  let loads = 0, checks = 0;
  const state = { runtime: 'pi', model: fixed.model, effort: 'off' };
  const host = { config: {}, agentRuntime: { snapshot: () => state } };
  const cold = Promise.withResolvers();
  const loadPi = async () => {
    loads++;
    await cold.promise;
    return { models: {
      getAvailable: async () => { checks++; return [piModel, { ...piModel, id: 'pi-b' }]; },
      completeSimple: async (model, context) => {
        assert.equal(context.messages.length, 1);
        const material = context.messages[0].content;
        const first = material.includes('synthetic');
        assert.notEqual(first, material.includes('other-message'));
        return reply(JSON.stringify({ verdict: first ? 'notify' : 'ignore', reason: model.id }));
      },
    } };
  };
  const judge = activeJudge(host, { source: 'router' }, { loadPi });
  assert.equal(loads, 0);
  const other = { ...input, messages: [{ ...input.messages[0], text: 'other-message' }] };
  const jobs = [judge.ask(input, 'one'), judge.ask(other, 'two')];
  cold.resolve();
  assert.deepEqual(await Promise.all(jobs), [{ p: 1, reason: 'pi-a' }, { p: 0, reason: 'pi-a' }]);
  await judge.ask(input);
  assert.equal(loads, 1);
  assert.equal(checks, 3);
  await activeJudge({ config: {} }, fixed, { loadPi }).ask(input);
  await activeJudge(host, fixed, { loadPi }).ask(input);
  assert.equal(loads, 3);
  state.effort = 'low';
  await judge.ask(input);
  state.model = 'sample/pi-b';
  assert.equal((await judge.ask(input)).reason, 'pi-b');
  assert.equal(loads, 5);
  fs.writeFileSync(path.join(dir, 'auth.json'), '{"sample":{}}');
  await judge.ask(input);
  fs.writeFileSync(path.join(dir, 'models.json'), '{}');
  await judge.ask(input);
  assert.equal(loads, 7);
  t.mock.timers.tick(60_000);
  await judge.ask(input);
  assert.equal(loads, 8);
});

test('a failing or superseded Pi load never sends a message or poisons the next call', async t => {
  const dir = isolatePi(t);
  let loads = 0, sent = 0;
  const loadPi = async () => {
    if (++loads === 1) throw new Error('private provider details');
    if (loads === 2) fs.writeFileSync(path.join(dir, 'models.json'), '{}');
    const { models } = await fakePi();
    models.completeSimple = async () => { sent++; return reply('{"verdict":"ignore"}'); };
    return { models };
  };
  const judge = activeJudge({ config: {} }, fixed, { loadPi });
  for (let i = 0; i < 2; i++) await assert.rejects(judge.ask(input), { message: 'pi judge: request failed' });
  assert.equal(sent, 0);
  assert.equal((await judge.ask(input)).p, 0);
  assert.equal(loads, 3);
});

test('a slow group cannot occupy both slots, even across threads; other tenants and connectors advance', async () => {
  const calls = [];
  const classify = async (_, target, material) => {
    assert.doesNotMatch(material, /tenant-|connector-/);
    const gate = Promise.withResolvers();
    calls.push(gate);
    await gate.promise;
    return { p: 1, reason: null };
  };
  const judge = activeJudge({ config: {} }, fixed, { classify });
  const listen = new Listen({ judge, profile: () => input.profile, store: { catchUp: () => ({ rows: [] }) } });
  const ask = (seq, tenantKey, connectorInstance = 'connector-a') => listen.ask('scope' + seq, [{
    seq, tenantKey, connectorInstance, threadId: String(seq), chatId: 'same', senderId: 'user', receivedAtMs: 1, content: 'test',
  }]);
  const first = ask(1, 'tenant-a');
  const thread = ask(2, 'tenant-a');
  const tenant = ask(3, 'tenant-b');
  const connector = ask(4, 'tenant-a', 'connector-b');
  await nextTurn();
  assert.equal(calls.length, 2);
  calls[1].resolve();
  assert.equal(await tenant, true);
  await nextTurn();
  assert.equal(calls.length, 3);
  calls[2].resolve();
  assert.equal(await connector, true);
  assert.equal(calls.length, 3);
  calls[0].resolve();
  assert.equal(await first, true);
  await nextTurn();
  calls[3].resolve();
  assert.equal(await thread, true);
});

test('timeouts release slots, reject overflow and bound even providers that ignore abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = Promise.withResolvers();
  const started = [];
  const classify = async (_, target, material, { signal }) => {
    started.push(signal);
    await slow.promise;
    return { p: 1, reason: null };
  };
  const judge = activeJudge({ config: {} }, fixed, { classify });
  const jobs = Array.from({ length: 10 }, (_, i) => judge.ask(input, String(i)).catch(error => error.message));
  await assert.rejects(judge.ask(input, 'overflow'), /busy/);
  assert.equal(started.length, 2);
  t.mock.timers.tick(10_000);
  await nextTurn();
  assert.equal(started.length, 4);
  assert.ok(started.slice(0, 2).every(signal => signal.aborted));
  t.mock.timers.tick(10_000);
  await nextTurn();
  assert.equal(started.length, 4);
  const results = await Promise.all(jobs);
  assert.ok(results.slice(0, 4).every(message => /timed out/.test(message)));
  assert.ok(results.slice(4).every(message => /busy/.test(message)));
  slow.resolve();
  await nextTurn();
  assert.equal((await judge.ask(input)).p, 1);
  assert.equal(started.length, 5);
});

test('a router switch discards stale verdicts and prevents queued material reaching another model', async () => {
  const state = { runtime: 'pi', model: fixed.model };
  const host = { config: {}, agentRuntime: { snapshot: () => state } };
  const first = Promise.withResolvers();
  const calls = [];
  const judge = activeJudge(host, { source: 'router' }, { classify: async (_, target) => {
    calls.push(target.model);
    await first.promise;
    return { p: 1, reason: null };
  } });
  const a = judge.ask(input, 'a');
  const b = judge.ask(input, 'a');
  await assert.rejects(judge.ask(input, 'a'), /busy/);
  state.model = 'sample/next';
  first.resolve();
  await Promise.all([a, b].map(p => assert.rejects(p, /request failed/)));
  assert.deepEqual(calls, [fixed.model]);
  assert.equal((await judge.ask(input, 'a')).p, 1);
  assert.deepEqual(calls, [fixed.model, state.model]);
});

test('initializing empty Pi stores is harmless, replacing them during discovery prevents dispatch', async t => {
  const dir = isolatePi(t);
  const auth = path.join(dir, 'auth.json');
  let loads = 0, sent = 0;
  const loadPi = async () => {
    if (++loads === 1) {
      fs.writeFileSync(auth, '{}');
      fs.writeFileSync(path.join(dir, 'models-store.json'), '{}');
    } else if (loads === 2) {
      fs.writeFileSync(auth, '{"sample":{}}');
    }
    const { models } = await fakePi();
    models.completeSimple = async () => { sent++; return reply('{"verdict":"notify"}'); };
    return { models };
  };
  const judge = activeJudge({ config: {} }, fixed, { loadPi });
  assert.equal((await judge.ask(input)).p, 1);
  assert.equal((await judge.ask(input)).p, 1);
  assert.equal(loads, 1);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  await assert.rejects(judge.ask(input), /request failed/);
  assert.equal(sent, 2);
  assert.equal((await judge.ask(input)).p, 1);
  assert.equal(loads, 3);
});

test('timed-out discovery cannot dispatch late or displace its successful replacement', async t => {
  isolatePi(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let loads = 0;
  const calls = [];
  const loadPi = async () => {
    const id = ++loads;
    if (id === 1) {
      started.resolve();
      await release.promise;
    }
    const { models } = await fakePi();
    models.completeSimple = async () => { calls.push(id); return reply('{"verdict":"notify"}'); };
    return { models };
  };
  const judge = activeJudge({ config: {} }, fixed, { loadPi });
  const first = judge.ask(input, 'slow');
  await started.promise;
  t.mock.timers.tick(10_000);
  await assert.rejects(first, /timed out/);
  assert.equal((await judge.ask(input, 'other')).p, 1);
  release.resolve();
  await nextTurn();
  assert.equal((await judge.ask(input, 'slow')).p, 1);
  assert.deepEqual(calls, [2, 2]);
  assert.equal(loads, 2);
});
