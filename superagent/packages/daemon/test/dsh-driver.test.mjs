// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dshNodeSupported } from './dsh-node-gate.mjs';
import { findExecutable } from '../src/platform/index.mjs';
import { refreshRuntimePath } from '../src/runtime-env.mjs';
import { runtimeAvailability } from '../src/runtime-availability.mjs';
import { probeProcess } from '../src/runtime/runtime-process.mjs';
import { closeDshHost, dshHost } from '../src/dsh-host/manager.mjs';
import { createDshDriver } from '../src/runtime/drivers/dsh.mjs';
import { DSH_HOST_PROTOCOL, DSH_HOST_PROTOCOL_VERSION, DSH_SESSION_METHODS, dshProfilePatchPath } from '../src/dsh-runtime.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  const config = { dataDir: dir, workspace: dir, connectors: [], actionMcpPath: '/fake/mcp.mjs',
    actionSocketPath: path.join(dir, 'actions.sock'), ...options.config };
  const writes = [];
  const seen = [];
  const specs = [];
  const socket = {};
  dshHost(config).connect = async (spec) => { specs.push(spec); return { socket, token: 'one-use' }; };
  const host = Object.fromEntries(['modelWorking', 'note', 'thinking', 'toolCalled', 'toolEnded',
    'usage', 'interactionDeclined', 'settingsChanged', 'contextCompacted', 'fatal'].map(name => [name, value => seen.push([name, value])]));
  const driver = createDshDriver({ config, logger: quiet, host,
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 }, probe: async () => ({ stdout: '0.4.0-rc.2' }) });
  const feed = frame => driver.receive(`${JSON.stringify(frame)}\n`);
  const reply = (frame, result) => feed({ id: frame.id, result });
  const failure = (frame, message, code = -32603) => feed({ id: frame.id, error: { code, message } });
  driver.attach({ write(text) {
    const frame = JSON.parse(text); writes.push(frame);
    queueMicrotask(() => {
      if (options.answer?.(frame, { reply, failure }) === true) return;
      if (frame.method === 'session/bind') reply(frame, { protocol: DSH_HOST_PROTOCOL, version: DSH_HOST_PROTOCOL_VERSION, methods: DSH_SESSION_METHODS });
      if (frame.method === 'session/open' || frame.method === 'session/resume' || frame.method === 'session/cancel') reply(frame, {});
      if (frame.method === 'superagent/session/model/select') reply(frame, frame.params);
      if (frame.method === 'superagent/llm/models') reply(frame, { providers: [{ provider: 'test', models: [{ id: 'model', name: 'model', efforts: ['low', 'high', 'unheard-of'] }, { id: 'other', name: 'other', efforts: null }] }] });
      if (frame.method === 'superagent/llm/model/info') reply(frame, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
    });
  } });
  t.after(async () => { driver.detach(new Error('test complete')); await closeDshHost(config); fs.rmSync(dir, { recursive: true, force: true }); });
  const params = { model: 'test/model', effort: 'high', systemPrompt: 'POLICY', authorityToken: 'task-token' };
  await driver.preflight();
  assert.equal(await driver.launch(params), socket);
  const connected = driver.connect();
  if (options.noConnect) return { driver, connected, writes, seen };
  await connected;
  const session = options.resume ? await driver.resume(options.resume, params) : await driver.open(params);
  const calls = method => writes.filter(frame => frame.method === method);
  const event = (type, data, sessionId = session.sessionId) => feed({ method: 'session/event', params: { sessionId, type, ...data } });
  const turn = { acknowledged: () => seen.push(['ack']), ended: value => seen.push(['end', value]) };
  const acknowledge = async (index = 0, before = false) => {
    const frame = calls('session/steer')[index];
    if (before) event('input', { messageId: `m${index}` });
    reply(frame, { messageId: `m${index}` });
    await flush();
    if (!before) event('input', { messageId: `m${index}` });
  };
  const idle = async () => { reply(calls('session/wait').at(-1), {}); await flush(); };
  return { driver, config, params, specs, session, writes, seen, feed, reply, failure, calls, event, turn, acknowledge, idle };
}

test('the host is told what the session is, and the connection only presents its token', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.specs, [{ role: 'router', owner: 'router', policy: 'POLICY', cwd: f.config.workspace,
    authority: 'task-token', preset: 'router', enforceRouterBudget: false }]);
  assert.deepEqual(f.calls('session/bind').map(frame => frame.params), [{ token: 'one-use' }]);
  assert.doesNotMatch(JSON.stringify(f.writes), /task-token|POLICY/);
  assert.deepEqual(f.calls('session/open')[0].params, { sessionId: f.session.sessionId, provider: 'test', model: 'model', reasoningEffort: 'high' });
});

test('only a router that hands work off is held to the budget, and a legacy one works with a worker\'s tools', async t => {
  const of = async scheduler => {
    const [{ role, preset, enforceRouterBudget }] = (await fixture(t, { config: { scheduler } })).specs;
    return { role, preset, enforceRouterBudget };
  };
  assert.deepEqual(await of('workers'), { role: 'router', preset: 'router', enforceRouterBudget: true });
  assert.deepEqual(await of('inbox'), { role: 'router', preset: 'router', enforceRouterBudget: false });
  assert.deepEqual(await of('legacy'), { role: 'router', preset: 'worker', enforceRouterBudget: false });
});

test('a compaction resets history, turn or not, and only this session\'s', async t => {
  const f = await fixture(t);
  f.event('compacted', {}, 'other-session');
  f.event('compacted');
  assert.equal(f.seen.filter(([name]) => name === 'contextCompacted').length, 1);
});

test('consumption before ACK is recognized; the end of a turn alone does not finish', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge(0, true);
  f.event('end', { reason: { kind: 'completed' } });
  assert.deepEqual(f.seen.filter(([name]) => name === 'ack' || name === 'end'), [['ack']]);
  await f.idle();
  assert.deepEqual(f.seen.at(-1), ['end', {}]);
});

test('steer accepted across an idle response is waited again and never duplicated', async t => {
  const f = await fixture(t);
  f.driver.prompt('first', f.turn);
  await f.acknowledge();
  f.driver.steer('next', { taken: () => f.seen.push(['taken']), dropped: () => assert.fail('not dropped') });
  await f.idle();
  assert.equal(f.seen.some(([name]) => name === 'end'), false);
  await f.acknowledge(1);
  f.event('end', { reason: { kind: 'completed' } });
  await flush();
  await f.idle();
  assert.equal(f.calls('session/steer').length, 2);
  assert.equal(f.seen.filter(([name]) => name === 'taken').length, 1);
  assert.equal(f.seen.filter(([name]) => name === 'end').length, 1);
});

test('unobserved accepted input kills connection instead of claiming success or replaying', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  f.reply(f.calls('session/steer')[0], { messageId: 'unknown' });
  await flush();
  for (let i = 0; i < 3; i++) await f.idle();
  assert.match(f.seen.find(([name]) => name === 'fatal')[1].message, /confirm consumption/);
  assert.equal(f.seen.some(([name]) => name === 'end'), false);
});

test('a missing cache reading invalidates the whole turn even after later measured reads', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  for (const cacheReadTokens of [0, undefined, 3]) {
    f.event('usage', { usage: { inputTokens: 10, cacheReadTokens, outputTokens: 1 } });
  }
  const usages = f.seen.filter(([name]) => name === 'usage').map(([, data]) => data);
  assert.deepEqual(usages.map(u => u.cachedInputTokens), [0, undefined, undefined]);
  assert.deepEqual(usages.map(u => u.inputTokens), [10, 20, 33]);
});

test('output, usage and the provider\'s failure reach the engine', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  f.event('text', { text: 'child' }, 'child');
  f.event('text', { text: 'root' });
  f.event('usage', { usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 3 } });
  f.event('tool-start', { id: 'c1', name: 'task', server: 'personal_agent', input: { action: 'create' } });
  f.event('tool-end', { id: 'c1', failed: false, output: 'ok' });
  f.event('end', { reason: { kind: 'error', message: 'rate limited', code: 'RATE_LIMIT', status: 429 } });
  await f.idle();
  assert.deepEqual(f.seen.filter(([name]) => name === 'note'), [['note', 'root']]);
  assert.equal(f.seen.find(([name]) => name === 'usage')[1].inputTokens, 14);
  assert.deepEqual(f.seen.find(([name]) => name === 'toolCalled')[1], { id: 'c1', name: 'task', server: 'personal_agent', input: { action: 'create' } });
  assert.deepEqual(f.seen.find(([name]) => name === 'toolEnded')[1], { id: 'c1', failed: false, output: 'ok' });
  const { error } = f.seen.at(-1)[1];
  assert.equal(error.message, 'rate limited');
  assert.deepEqual(error.failure, { status: 429, code: 'RATE_LIMIT' });
});

test('resume reasserts model and clear-effort sends no pinned default', async t => {
  const f = await fixture(t, { resume: 'stored-session' });
  assert.equal(f.session.sessionId, 'stored-session');
  assert.equal(f.calls('superagent/session/model/select').length, 1);
  const applied = await f.driver.applySettings({ model: 'test/new', effort: '' });
  assert.equal(applied.effort, '');
  assert.equal('reasoningEffort' in f.calls('superagent/session/model/select').at(-1).params, false);
});

test('native model capabilities drive the catalogue', async t => {
  const f = await fixture(t);
  const models = await f.driver.listModels();
  assert.equal(models[0].id, 'test/model');
  assert.deepEqual(models[0].efforts, ['low', 'high']);
  assert.equal(models[0].effortsKnown, true);
  assert.equal(models[1].effortsKnown, false);
  assert.deepEqual(f.calls('superagent/llm/models').map(frame => frame.params), [{ efforts: true }]);
});

test('configuration content change requests an Engine relaunch', async t => {
  const f = await fixture(t);
  assert.equal(f.driver.needsReload(), false);
  const file = dshProfilePatchPath({ dataDir: f.config.dataDir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '[]');
  assert.equal(f.driver.needsReload(), true);
  assert.equal(await f.driver.applySettings({ model: 'test/model', effort: '' }), null);
});

test('configuration change defers router reload while another session holds the shared host', async t => {
  const f = await fixture(t);
  const host = dshHost(f.config);
  const worker = { destroyed: false };
  host.clients.add(worker);
  const file = dshProfilePatchPath({ dataDir: f.config.dataDir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '[]');
  assert.equal(f.driver.needsReload(), false);
  const selected = await f.driver.applySettings({ model: 'test/model', effort: '' });
  assert.deepEqual(selected, { model: 'test/model', effort: '' });
  // Once the worker leaves, the router is the sole client and can reload.
  host.clients.delete(worker);
  assert.equal(f.driver.needsReload(), true);
  assert.equal(await f.driver.applySettings({ model: 'test/model', effort: '' }), null);
});

test('cancel clears the inbox and waits for whole-agent idle', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  const cancelled = f.driver.cancel();
  await flush();
  assert.equal(f.calls('session/cancel')[0].params.keepInbox, false);
  assert.equal(f.driver.canSteer(), false);
  f.event('end', { reason: { kind: 'aborted' } });
  for (const frame of f.calls('session/wait')) f.reply(frame, {});
  await cancelled;
});

test('an incompatible host plugin fails before opening a session', async t => {
  const f = await fixture(t, { noConnect: true, answer(frame, { reply }) {
    if (frame.method !== 'session/bind') return false;
    reply(frame, { protocol: 'other' }); return true;
  } });
  await assert.rejects(f.connected, /incompatible/);
});

test('a session that cannot open on its model says where to look, and selects no other', async t => {
  const f = await fixture(t, { noConnect: true, answer(frame, { failure }) {
    if (frame.method !== 'session/open') return false;
    failure(frame, 'unknown provider route'); return true;
  } });
  await f.connected;
  await assert.rejects(f.driver.open(), error => {
    assert.match(error.message, /unknown provider/);
    assert.match(error.message, /check the instance DSH route and credentials/);
    assert.doesNotMatch(error.message, /ovsa dsh/);
    assert.match(error.message, /No alternate provider/);
    assert.equal(error.code, -32603);
    return true;
  });
  assert.equal(f.writes.filter(frame => frame.method === 'session/open').length, 1);
});

test('oversized input is refused before writing any frame', async t => {
  const f = await fixture(t);
  f.driver.prompt('界'.repeat(5_400_000), f.turn);
  assert.equal(f.calls('session/steer').length, 0);
  assert.equal(f.calls('session/wait').length, 0);
  const result = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(result.refused, true);
  assert.match(result.error.message, /frame limit/);
});

test('Windows dsh preflight finds the detected CLI after stripping empty PATH entries',
  { skip: process.platform !== 'win32' || !dshNodeSupported }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh test '));
    const tools = path.join(root, 'tools');
    const bin = path.join(root, 'new bin');
    const config = { dataDir: root, workspace: root, connectors: [], larkCliBin: path.join(tools, 'lark-cli.exe') };
    const original = process.env.PATH;
    t.after(async () => {
      process.env.PATH = original;
      await closeDshHost(config);
      fs.rmSync(root, { recursive: true, force: true });
    });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'dsh.cmd'), '"node" "%dp0%\\cli.js" %*\r\n');
    fs.writeFileSync(path.join(bin, 'cli.js'), 'if (process.argv[2] !== "--version") process.exit(1); console.log("0.4.0-rc.2")');
    process.env.PATH = [root, '', tools, ''].join(';');
    await refreshRuntimePath({ force: true, read: async () => bin });
    assert.equal(runtimeAvailability(config).dsh.available, true);
    const driver = createDshDriver({ config, logger: quiet, probe: (command, args, env) => {
      assert.equal(findExecutable(command, { ...env, PATH: tools }), null);
      assert.equal(findExecutable(command, env)?.toLowerCase(), path.join(bin, 'dsh.cmd').toLowerCase());
      return probeProcess({ runtime: 'dsh', cwd: root, command, args, env, startTimeoutMs: 5000 });
    } });
    await driver.preflight();
  });
