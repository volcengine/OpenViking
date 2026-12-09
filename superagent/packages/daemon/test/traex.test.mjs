// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTraexDriver } from '../src/runtime/drivers/traex.mjs';
import { parseTraexQuotaRouting } from '../src/traex-quota-config.mjs';
import { FakeAppServer, deliver, flush, handshake, makeStore, newAgent as newAppServerAgent, waitFor } from './helpers/app-server-runtime.mjs';

// The TraeX runtime as the factory builds it: the engine over the app-server
// driver in its TraeX dialect, against a scripted `traecli app-server`.

const newAgent = (store = makeStore({ runtime: 'traex' }), options = {}, config = {}) => newAppServerAgent(store, {
  authorityToken: 'traex-token',
  child: () => new FakeAppServer({ threadId: 'th-traex-1' }),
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

  it('routes an opted-in turn to the backup without replacing the thread or changing the requested model', async (t) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'ovsa-traex-routing-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const observedAt = Date.now();
    const resetsAt = observedAt + 60_000;
    await writeFile(path.join(dataDir, 'traex-quota.json'), JSON.stringify({
      version: 1, observedAt,
      daily: { primary: { usedPercent: 85, resetsAt }, backup: { usedPercent: 10, resetsAt } },
    }));
    const env = newAgent(undefined, {
      model: 'gpt-primary',
      child: () => new FakeAppServer({ answers: { 'model/list': () => ({ data: [
        { id: 'gpt-primary', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
        { id: 'GPT-Backup', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      ] }) } }),
    }, {
      dataDir,
      traexQuotaRouting: parseTraexQuotaRouting({ enabled: true, models: [
        { model: 'gpt-primary', quotaKey: 'primary' }, { model: 'gpt-backup', quotaKey: 'backup' },
      ] }),
    });
    t.after(() => env.agent.stop());
    const child = await handshake(env);
    await waitFor(() => env.agent.driver.selectTurnSettings()?.model === 'GPT-Backup');
    await deliver(env.agent, 'use available quota');
    const turn = child.ofMethod('turn/start').at(-1);
    assert.deepEqual([turn.params.model, turn.params.effort], ['GPT-Backup', 'low']);
    assert.equal(turn.params.threadId, 'th-1');
    assert.equal(child.ofMethod('thread/start').length, 1);
    assert.equal(env.agent.model, 'gpt-primary');
    child.complete();
  });

  it('keeps the last good model list after a failed refresh but replaces it on a valid empty reply', async (t) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'ovsa-traex-catalogue-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const pollMs = 60_000;
    const observedAt = Date.now();
    const resetsAt = observedAt + pollMs;
    await writeFile(path.join(dataDir, 'traex-quota.json'), JSON.stringify({
      version: 1, observedAt,
      daily: { primary: { usedPercent: 95, resetsAt }, backup: { usedPercent: 10, resetsAt } },
    }));
    const env = newAgent(undefined, { model: 'gpt-primary' }, {
      dataDir,
      traexQuotaRouting: parseTraexQuotaRouting({ enabled: true, pollMs, models: [
        { model: 'gpt-primary', quotaKey: 'primary' }, { model: 'gpt-backup', quotaKey: 'backup' },
      ] }),
    });
    t.after(() => env.agent.stop());
    // Drive quota refreshes explicitly. Keep a real timer handle so the
    // driver's unref and shutdown paths still run unchanged.
    const realSetInterval = globalThis.setInterval;
    let refresh;
    const interval = t.mock.method(globalThis, 'setInterval', (callback, delay, ...args) => {
      if (delay !== pollMs) return realSetInterval(callback, delay, ...args);
      refresh = callback;
      return realSetInterval(callback, delay, ...args);
    });
    let child;
    try {
      child = await handshake(env);
    } finally {
      interval.mock.restore();
    }
    assert.equal(typeof refresh, 'function');
    const listings = () => child.ofMethod('model/list');
    const requestRefresh = () => {
      const count = listings().length;
      refresh();
      const requests = listings();
      assert.equal(requests.length, count + 1);
      return requests.at(-1).id;
    };
    const selected = () => env.agent.driver.selectTurnSettings()?.model;
    const offered = [{ id: 'gpt-backup', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }];
    child.feed({ id: listings()[0].id, result: { data: offered } });
    await waitFor(() => selected() === 'gpt-backup');

    child.feed({ id: requestRefresh(), error: { code: -32603, message: 'temporary model list failure' } });
    await flush();
    await deliver(env.agent, 'keep using the available backup');
    assert.equal(child.ofMethod('turn/start').at(-1).params.model, 'gpt-backup');
    child.complete();

    child.feed({ id: requestRefresh(), result: { data: [] } });
    await flush();
    await deliver(env.agent, 'the server no longer offers the backup');
    assert.equal(child.ofMethod('turn/start').at(-1).params.model, 'gpt-primary');
    child.complete();
  });

  it('exposes app-server reasoning efforts as TraeX effort controls', async () => {
    const env = newAgent();
    const child = await handshake(env);
    const listing = env.agent.listModels();
    await flush();
    child.feed({ id: child.ofMethod('model/list').at(-1).id, result: { data: [
      { id: 'gpt-5.5', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ] } });
    assert.deepEqual(await listing, [{ id: 'gpt-5.5', effortsKnown: true, efforts: ['high'] }]);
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
