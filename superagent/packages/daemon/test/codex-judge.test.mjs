// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { activeJudge, askCodex } from '../src/codex-judge.mjs';

const input = { profile: { names: [], tasks: [] }, messages: [{ sender: 'test', atMs: 1, text: 'synthetic' }] };
const target = { model: 'model-one', effort: 'low' };

function fake(result = {}) {
  const calls = [];
  function launch(command, args, { env, windowsHide }) {
    assert.equal(windowsHide, true);
    assert.equal(env.PERSONAL_AGENT_AUTHORITY, undefined);
    assert.equal(env.PERSONAL_AGENT_SOCKET, undefined);
    assert.equal(env.LISTEN_JUDGE_API_KEY, undefined);
    assert.equal(args.includes('app-server'), true);
    assert.equal(args.some(x => x.includes('synthetic')), false);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const send = frame => child.stdout.write(JSON.stringify(frame) + '\n');
    child.stdin.on('end', () => child.emit('close'));
    child.stdin.on('data', buf => {
      const { id, method, params } = JSON.parse(buf);
      calls.push({ method, params });
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') send({ id, result: {
        model: params.model, thread: { id: 'temporary', ephemeral: true },
        isolatedDynamicTools: true, instructionSources: [], ...result.start,
      } });
      if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'turn' } } });
        if (result.request) return send({ method: 'item/tool/call', id: 21, params: {} });
        const threadId = params.threadId;
        send({ method: 'item/completed', params: { threadId,
          item: { type: 'agentMessage', text: result.text ?? '{"verdict":"notify"}' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } });
      }
    });
    return child;
  }
  return { calls, run: () => askCodex({}, target, 'synthetic', { launch,
    environment: { PERSONAL_AGENT_SOCKET: 'none', PERSONAL_AGENT_AUTHORITY: 'none', LISTEN_JUDGE_API_KEY: 'none' } }) };
}

test('only an acknowledged ephemeral and tool-free thread can receive messages', async () => {
  const { run, calls } = fake();
  assert.equal((await run()).p, 1);
  const first = calls.find(c => c.method === 'thread/start').params;
  assert.equal(first.ephemeral && first.isolatedDynamicTools, true);
  assert.deepEqual(first.dynamicTools, []);
  assert.deepEqual(first.environments, []);
  assert.equal(first.sandbox, 'read-only');
  assert.equal(first.approvalPolicy, 'never');
  const turn = calls.find(c => c.method === 'turn/start').params;
  assert.equal(turn.threadId, 'temporary');
  assert.equal(turn.effort, target.effort);
  assert.deepEqual(turn.outputSchema.properties.verdict.enum, ['notify', 'ignore']);
  assert.equal((await fake({ text: '{"verdict":"ignore"}' }).run()).p, 0);
});

test('mismatched model or missing isolation blocks submission before the first turn', async () => {
  for (const start of [{ isolatedDynamicTools: false }, { instructionSources: ['other'] },
    { thread: { id: 'old', ephemeral: false } }, { model: 'other' }]) {
    const { run, calls } = fake({ start });
    await assert.rejects(run(), /isolation unavailable|unexpected model/);
    assert.equal(calls.some(c => c.method === 'turn/start'), false);
    assert.equal(JSON.stringify(calls).includes('synthetic'), false);
  }
});

test('tool requests and unrecognized answers fail closed without returning message content', async () => {
  await assert.rejects(fake({ request: true }).run(), /unexpected capability/);
  await assert.rejects(fake({ text: 'synthetic' }).run(), /^Error: Codex judge: invalid response$/);
  await assert.rejects(fake({ text: '{"verdict":"other"}' }).run(), /invalid response/);
});

test('a live router change is resolved at each batch, independent mode stays pinned', async () => {
  const state = { runtime: 'codex', models: [], resolvedModel: 'first', effort: 'medium' };
  const host = { config: {}, agentRuntime: { snapshot: () => state } };
  const called = [];
  const classify = async (_, value) => { called.push([value.model, value.effort]); return { p: 1 }; };
  const router = activeJudge(host, { source: 'router' }, { classify });
  const pinned = activeJudge(host, { source: 'codex', ...target }, { classify });
  await router.ask(input);
  state.model = 'second';
  state.effort = 'high';
  await router.ask(input);
  await pinned.ask(input);
  state.runtime = 'other';
  await assert.rejects(router.ask(input), /router unavailable/);
  assert.deepEqual(called, [['first', 'medium'], ['second', 'high'], ['model-one', 'low']]);
});
