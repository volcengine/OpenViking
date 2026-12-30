// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTraexDriver } from '../src/runtime/drivers/traex.mjs';
import { FakeAppServer, deliver, flush, handshake, makeStore, newAgent as newAppServerAgent, waitFor } from './helpers/app-server-runtime.mjs';

// The TraeX runtime as the factory builds it: the engine over the app-server
// driver in its TraeX dialect, against a scripted `traecli app-server`.

// As traecli 0.225.0 lists them: one of its own, and one the owner added as
// [[models]] in traecli.toml.
const LISTED = [
  { id: 'my-model', model: 'vendor/my-model-2026', modelProviderId: 'custom.my-model', hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  { id: 'Doubao-Seed-2.1-Turbo', model: 'Seed-2.1-Turbo', modelProviderId: 'trae', hidden: false, supportedReasoningEfforts: [] },
];

const newAgent = (store = makeStore({ runtime: 'traex' }), options = {}, config = {}) => newAppServerAgent(store, {
  authorityToken: 'traex-token',
  child: () => new FakeAppServer({ threadId: 'th-traex-1', answers: { 'model/list': () => ({ data: LISTED }) } }),
  ...options,
}, config, createTraexDriver);

describe('TraeX runtime on the app-server driver', () => {
  it('explains a startup protocol mismatch with bounded, redacted stderr', async () => {
    const env = newAgent(undefined, { child: () => new FakeAppServer({ answers: { initialize: false } }) });
    const rejected = assert.rejects(env.agent.start(), (error) => {
      assert.match(error.message, /requires a TraeX with app-server support/);
      assert.match(error.message, /unknown subcommand.*app-server/);
      assert.doesNotMatch(error.message, /super-secret/);
      assert.ok(error.message.length < 2500);
      return true;
    });
    await flush();
    env.children[0].stderr.emit('data', 'unknown subcommand app-server; api_key=sup');
    env.children[0].stderr.emit('data', `er-secret\n${'x'.repeat(10000)}`);
    env.children[0].finish(1);
    await rejected;
  });

  it('starts traecli app-server over stdio without Codex-only service-tier flags', async () => {
    const env = newAgent(undefined, {}, {
      projectDir: '/release',
      larkCliBin: '/fake/lark-cli',
      slackCliBin: '/fake-slack/slack',
      actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
      actionSocketPath: '/tmp/traex-actions.sock',
      maxReplyChars: 1_000,
      dryRun: true,
    });
    await handshake(env);
    const [{ bin, args, options }] = env.spawnCalls;
    assert.equal(bin, 'traecli');
    assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
    const rendered = args.filter((arg) => !arg.startsWith('developer_instructions=')).join('\n');
    assert.match(rendered, /mcp_servers\.personal_agent\.command/);
    const toolArgs = args.find((arg) => arg.startsWith('mcp_servers.personal_agent.args='));
    assert.deepEqual(JSON.parse(toolArgs.slice(toolArgs.indexOf('=') + 1)), [
      '/release/packages/daemon/src/actions/mcp.mjs',
      '--socket', '/tmp/traex-actions.sock', '--authority', 'traex-token',
    ]);
    assert.doesNotMatch(rendered, /model_reasoning_effort/);
    assert.doesNotMatch(rendered, /service_tier="fast"/);
    assert.doesNotMatch(rendered, /features\.fast_mode=true/);
    assert.doesNotMatch(rendered, /features\.plugins=false/);
    assert.doesNotMatch(rendered, /features\.tool_suggest=false/);
    assert.doesNotMatch(rendered, /features\.apps=false/);
    assert.doesNotMatch(rendered, /--effort/);
    assert.equal(options.env.LARKSUITE_CLI_PROFILE, 'test-profile');
    assert.ok(options.env.PATH.startsWith(['/fake', '/fake-slack', ''].join(path.delimiter)));
    assert.equal(options.env.OPENVIKING_USAGE_VIEW, 'off');
    assert.equal(options.env.PERSONAL_AGENT_SOCKET, '/tmp/traex-actions.sock');
    assert.equal(options.env.PERSONAL_AGENT_AUTHORITY, 'traex-token');
    await env.agent.stop();
  });

  it('applies TraeX model and effort on the next turn in the same thread', async () => {
    const env = newAgent(undefined, { model: 'gpt-5.6-sol' });
    const child = await handshake(env);
    const threadStart = child.ofMethod('thread/start').at(-1);
    assert.deepEqual(threadStart.params.config, { model_reasoning_effort: 'medium' });

    await deliver(env.agent, 'hello');
    const turn = child.ofMethod('turn/start').at(-1);
    assert.equal(turn.params.model, 'gpt-5.6-sol');
    assert.equal(turn.params.effort, 'medium');
    assert.equal(Object.hasOwn(turn.params, 'config'), false);

    env.agent.applySettings({ model: 'gpt-5.6-terra', effort: 'xhigh' });
    child.complete();
    await deliver(env.agent, 'next turn');
    await waitFor(() => child.ofMethod('turn/start').length === 2);
    const next = child.ofMethod('turn/start').at(-1);
    assert.deepEqual([next.params.model, next.params.effort], ['gpt-5.6-terra', 'xhigh']);
    assert.equal(next.params.threadId, turn.params.threadId);
    assert.equal(child.ofMethod('thread/start').length, 1);
    assert.equal(child.ofMethod('turn/interrupt').length, 0);
    await env.agent.stop();
  });

  it('lets persisted TraeX model setting override a fresh-start initial model', async () => {
    const store = makeStore({ runtime: 'traex' });
    store.settings.traex_model = 'gpt-saved';
    const env = newAgent(store, { initialModel: 'gpt-env' });
    const child = await handshake(env);
    await deliver(env.agent, 'hello');
    const turn = child.ofMethod('turn/start').at(-1);
    assert.equal(turn.params.model, 'gpt-saved');
    assert.equal(turn.params.effort, 'medium');
    await env.agent.stop();
  });

  it('names the provider of the model with the thread and with every turn, across a change of model', async () => {
    const env = newAgent(undefined, { model: 'Seed-2.1-Turbo' });
    const child = await handshake(env);
    assert.equal(child.ofMethod('thread/start')[0].params.modelProvider, 'trae');
    await deliver(env.agent, 'one');
    assert.equal(child.ofMethod('turn/start')[0].params.modelProvider, 'trae');

    env.agent.applySettings({ model: 'my-model', effort: 'high' });
    child.complete();
    await deliver(env.agent, 'two');
    await waitFor(() => child.ofMethod('turn/start').length === 2);
    const { model, modelProvider } = child.ofMethod('turn/start')[1].params;
    assert.deepEqual([model, modelProvider], ['my-model', 'custom.my-model']);
    await env.agent.stop();
  });

  it('names the provider when it resumes a thread', async () => {
    const first = newAgent(undefined, { model: 'my-model' });
    await handshake(first);
    await deliver(first.agent, 'one');
    first.children[0].complete();
    await first.agent.stop();
    const again = newAgent(first.store, { model: 'my-model' });
    const child = await handshake(again);
    assert.equal(child.ofMethod('thread/resume')[0].params.modelProvider, 'custom.my-model');
    await again.agent.stop();
  });

  it('starts without a provider when model/list fails, the model is not listed, or none is asked for', async () => {
    // A TraeX without model/list.
    const failing = () => {
      const child = new FakeAppServer();
      const { write } = child.stdin;
      child.stdin.write = (line) => {
        const { id, method } = JSON.parse(line);
        if (method === 'model/list') queueMicrotask(() => child.feed({ id, error: { code: -32601, message: 'method not found' } }));
        return write(line);
      };
      return child;
    };
    for (const options of [{ model: 'my-model', child: failing }, { model: 'not-listed' }, {}]) {
      const env = newAgent(undefined, options);
      const child = await handshake(env);
      assert.equal('modelProvider' in child.ofMethod('thread/start')[0].params, false);
      await env.agent.stop();
    }
  });

  it('exposes app-server reasoning efforts as TraeX effort controls', async () => {
    const env = newAgent();
    const child = await handshake(env);
    child.answers['model/list'] = () => ({ data: [
      { id: 'gpt-5.5', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ] });
    assert.deepEqual(await env.agent.listModels(), [{ id: 'gpt-5.5', effortsKnown: true, efforts: ['high'] }]);
    await env.agent.stop();
  });

  it('publishes and records TraeX session ownership separately from Codex', async () => {
    const env = newAgent();
    const child = await handshake(env);
    assert.equal(env.agent.runtime, 'traex');
    assert.equal(env.store.session.runtime, 'traex');
    assert.match(env.agent.sessionDescriptor.policyHash, /^[0-9a-f]+$/);
    assert.notEqual(env.agent.sessionDescriptor.policyHash, newAppServerAgent(makeStore()).agent.sessionDescriptor.policyHash);

    await deliver(env.agent, 'do work', 7);
    child.complete();
    const completed = env.store.activities.at(-1);
    assert.match(completed.eventKey, /^traex:th-traex-1:[0-9a-f-]{36}:agent\.turn_completed:/);
    assert.equal(completed.metadata.runtime, 'traex');
    await env.agent.stop();
  });

  it('passes TraeX completion policy through the launch, and Codex gets none', async () => {
    const env = newAgent(undefined, {}, { scheduler: 'workers' });
    const child = await handshake(env);
    const transmitted = JSON.stringify({ args: env.spawnCalls[0].args, requests: child.frames });
    assert.match(transmitted, /always end with a short, non-empty final answer/);
    assert.match(env.agent.systemPrompt, /## Internal turn completion/);
    assert.doesNotMatch(newAppServerAgent(makeStore()).agent.systemPrompt, /## Internal turn completion/);
    await env.agent.stop();
  });
});
