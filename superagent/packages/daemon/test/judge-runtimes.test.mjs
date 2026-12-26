// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import deployment from '../../../deployment-config.cjs';
import { activeJudge, validateChoice } from '../src/codex-judge.mjs';
import { askPi, cachedChoices, copilotRequest, runtimeCatalog } from '../src/judge-runtimes.mjs';

const input = { profile: { names: [], tasks: [] }, messages: [{ sender: 'test', atMs: 1, text: 'synthetic' }] };
const piModel = { provider: 'sample', id: 'pi-a', reasoning: false };
const fakePi = async () => ({ models: { getAvailable: async () => [piModel, { ...piModel, id: 'other', type: 'image' }] } });

test('a live router change updates the next decision and never reroutes an independent choice', async () => {
  const state = { runtime: 'codex', model: 'abc', effort: 'medium' };
  const host = { config: {}, agentRuntime: { snapshot: () => state } };
  const calls = [];
  const adapters = Object.fromEntries(['codex', 'copilot', 'pi'].map(id =>
    [id, async (_, target, material) => {
      assert.match(material, /synthetic/);
      calls.push([id, target.model, target.effort]);
      return { p: 1, reason: null };
    }]));
  const follow = activeJudge(host, { source: 'router' }, { adapters });
  const fixed = activeJudge(host, { source: 'copilot', model: 'fixed', effort: 'low' }, { adapters });
  await follow.ask(input);
  Object.assign(state, { runtime: 'copilot', model: 'other', effort: 'high' });
  await follow.ask(input);
  Object.assign(state, { runtime: 'pi', model: 'sample/pi-a', effort: 'off' });
  await follow.ask(input);
  await fixed.ask(input);
  assert.deepEqual(calls, [
    ['codex', 'abc', 'medium'], ['copilot', 'other', 'high'], ['pi', 'sample/pi-a', 'off'], ['copilot', 'fixed', 'low'],
  ]);
  state.phase = 'switching';
  await assert.rejects(follow.ask(input), /unavailable/);
  state.phase = 'ready';
  state.runtime = 'unknown';
  await assert.rejects(follow.ask(input), /unavailable/);
  assert.equal(calls.length, 4);
});

test('separate per-host catalogues, coalesced reads, supported efforts and model types', async () => {
  const host = { agentRuntime: { snapshot: () => ({ runtime: 'codex', models: [{ id: 'a' }] }) } };
  let count = 0;
  const listCopilot = async () => { count++; return [{ id: 'copilot-a', efforts: ['low'] }, { id: '../bad' }]; };
  const result = await Promise.all([1, 2].map(() => runtimeCatalog(host, 'copilot', { listCopilot })));
  assert.equal(count, 1);
  assert.deepEqual(result[0], result[1]);
  assert.equal(result[0].body.models.length, 1);
  assert.deepEqual(cachedChoices({}, 'copilot'), []);
  const pi = await runtimeCatalog(host, 'pi', { loadPi: fakePi });
  assert.deepEqual(pi.body.models, [{ id: 'sample/pi-a', efforts: ['off'], defaultEffort: '' }]);
  validateChoice(host, { source: 'copilot', model: 'copilot-a', effort: 'low' });
  validateChoice(host, { source: 'pi', model: 'sample/pi-a' });
  assert.throws(() => validateChoice(host, { source: 'pi', model: 'copilot-a' }), /unavailable/);
  assert.throws(() => validateChoice(host, { source: 'copilot', model: 'copilot-a', effort: 'high' }), /unavailable/);
  assert.equal((await runtimeCatalog(host, 'unsupported')).status, 400);
  const failure = await runtimeCatalog({}, 'copilot', { listCopilot: async () => { throw Error('private'); } });
  assert.deepEqual(failure, { status: 400, body: { error: 'judge_catalog_unavailable' } });
});

test('the runtime config accepts only selectors, never bin paths or credentials', () => {
  const parse = deployment.parseRuntimeJudge;
  for (const value of [{ source: 'router' }, { source: 'codex', model: 'known' }, { source: 'copilot', model: 'a' },
    { source: 'pi', model: 'provider/chat', effort: 'off' }]) assert.deepEqual(parse(value), value);
  for (const bad of [{ source: 'router', model: 'fixed' }, { source: 'copilot', model: 'a', bin: 'x' },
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

function copilot({ login = true, changed = false, tool = false, text = '{"verdict":"notify"}' } = {}) {
  const calls = [];
  function launch(bin, args, { env, cwd }) {
    assert.equal(env.LARK_APP_SECRET, undefined);
    assert.equal(env.PERSONAL_AGENT_SOCKET, undefined);
    assert.equal(env.LISTEN_JUDGE_API_KEY, undefined);
    assert.equal(args.some(x => x.includes('synthetic')), false);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const send = msg => {
      const data = JSON.stringify({ jsonrpc: '2.0', ...msg });
      child.stdout.write('Content-Length: ' + Buffer.byteLength(data) + '\r\n\r\n' + data);
    };
    child.stdin.on('end', () => child.emit('close'));
    child.stdin.on('data', bytes => {
      const { id, method, params } = JSON.parse(bytes.toString().split('\r\n\r\n')[1]);
      calls.push(method);
      const respond = result => send({ id, result });
      if (method === 'ping') return respond({ protocolVersion: 4 });
      if (method === 'auth.getStatus') return respond({ isAuthenticated: login });
      if (method === 'session.create') {
        assert.equal(params.workingDirectory, cwd);
        assert.equal(params.ephemeral, true);
        assert.deepEqual(params.availableTools, []);
        assert.deepEqual(params.excludedTools, ['builtin:*', 'mcp:*', 'custom:*']);
        assert.equal(params.enableConfigDiscovery, false);
        assert.equal(params.skipCustomInstructions, true);
        assert.equal(params.enableSkills, false);
        assert.equal(params.reasoningEffort, 'low');
        return respond({ sessionId: 'ephemeral', modelState: { modelId: changed ? 'other' : params.model } });
      }
      respond({});
      if (method === 'session.send') {
        const event = (type, data) => send({ method: 'session.event', params: { sessionId: params.sessionId, event: { type, data } } });
        if (tool) event('tool.execution_start', {});
        event('assistant.message', { content: text });
        event('session.idle', {});
      }
    });
    return child;
  }
  return { calls, run: () => copilotRequest({}, { model: 'known', effort: 'low' }, 'synthetic', {
    launch, timeoutMs: 1000, environment: { LARK_APP_SECRET: 'fake', PERSONAL_AGENT_SOCKET: 'fake', LISTEN_JUDGE_API_KEY: 'fake' },
  }) };
}

test('Copilot checks the headless model, isolates each decision and deletes the session', async () => {
  const { calls, run } = copilot();
  assert.deepEqual(await run(), { p: 1, reason: null });
  assert.deepEqual(calls, ['ping', 'auth.getStatus', 'session.create', 'session.options.update', 'session.send', 'session.delete']);
});

test('no prompt on auth failure or wrong model, no fallback after tool requests or invalid output', async () => {
  for (const failure of [{ login: false }, { changed: true }, { tool: true }, { text: 'private' }]) {
    const { calls, run } = copilot(failure);
    await assert.rejects(run(), /Copilot request unavailable/);
    if (failure.changed || failure.login === false) assert(!calls.includes('session.send'));
  }
});
