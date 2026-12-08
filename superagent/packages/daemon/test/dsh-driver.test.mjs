// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dshHost, closeDshHost } from '../src/dsh-host/manager.mjs';
import { createDshDriver } from '../src/runtime/drivers/dsh.mjs';
import { DSH_BRIDGE_DAEMON_METHODS, dshProfilePatchPath } from '../src/dsh-runtime.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  const config = { dataDir: dir, workspace: dir, connectors: [], actionMcpPath: '/fake/mcp.mjs',
    actionSocketPath: path.join(dir, 'actions.sock'), ...options.config };
  const writes = [];
  const seen = [];
  const host = Object.fromEntries(['modelWorking', 'note', 'thinking', 'toolCalled', 'toolEnded',
    'usage', 'interactionDeclined', 'settingsChanged', 'fatal'].map(name => [name, value => seen.push([name, value])]));
  const driver = createDshDriver({ config, logger: quiet, host,
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, ...options.timeouts }, probe: async () => ({ stdout: '0.2.2-rc.5' }) });
  const feed = frame => driver.receive(`${JSON.stringify(frame)}\n`);
  const reply = (frame, result) => feed({ id: frame.id, result });
  const failure = (frame, message, code = -32603) => feed({ id: frame.id, error: { code, message } });
  driver.attach({ write(text) {
    const frame = JSON.parse(text); writes.push(frame);
    queueMicrotask(() => {
      if (options.answer?.(frame, { reply, failure }) === true) return;
      if (frame.method === 'initialize') reply(frame, {});
      if (frame.method === 'superagent/hello') reply(frame, { bridge: 'superagent-dsh-bridge', version: 2, methods: DSH_BRIDGE_DAEMON_METHODS });
      if (frame.method === 'session/working-directory/get' || frame.method === 'session/resume' || frame.method === 'session/cancel') reply(frame, {});
      if (frame.method === 'superagent/session/model/select') reply(frame, frame.params);
      if (frame.method === 'superagent/llm/models') reply(frame, { providers: [{ provider: 'test', models: [{ id: 'model', name: 'model' }] }] });
      if (frame.method === 'superagent/llm/model/info') reply(frame, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
    });
  } });
  t.after(async () => { driver.detach(new Error('test complete')); await closeDshHost(config); fs.rmSync(dir, { recursive: true, force: true }); });
  const params = { dir, model: 'test/model', effort: 'high', systemPrompt: 'POLICY', authorityToken: 'task-token' };
  await driver.preflight();
  const launch = driver.launch(params);
  const connected = driver.connect();
  if (options.noConnect) return { driver, connected, writes, seen };
  await connected;
  const session = options.resume ? await driver.resume(options.resume, params) : await driver.open(params);
  const calls = method => writes.filter(frame => frame.method === method);
  const event = (type, data, sessionId = session.sessionId) => feed({ method: 'session.event', params: { sessionId, event: { type, data } } });
  const turn = { acknowledged: () => seen.push(['ack']), ended: value => seen.push(['end', value]) };
  const acknowledge = async (index = 0, before = false) => {
    const frame = calls('session/steer')[index];
    if (before) event('user/message', { id: `m${index}` });
    reply(frame, { messageId: `m${index}` });
    await flush();
    if (!before) event('user/message', { id: `m${index}` });
  };
  const idle = async () => { reply(calls('session/wait').at(-1), {}); await flush(); };
  return { driver, config, params, launch, session, writes, seen, feed, reply, failure, calls, event, turn, acknowledge, idle };
}

test('channel carries no authority and binds the selected role and skills inside the daemon', async t => {
  const f = await fixture(t, { config: { dshSkillRoots: [] } });
  assert.match(f.launch.env.DSH_HOME, /dsh[/\\]home$/);
  const descriptor = JSON.parse(fs.readFileSync(f.launch.args.at(-1)));
  assert.equal(descriptor.authority, undefined);
  assert.equal(f.launch.env.PERSONAL_AGENT_AUTHORITY, undefined);
  const { spec } = dshHost(f.config).offers.get(descriptor.ticket);
  assert.equal(spec.role, 'router');
  assert.equal(spec.policy, 'POLICY');
  assert.deepEqual(spec.skillDirs, []);
});

test('legacy main session requests the worker composition', async t => {
  const f = await fixture(t, { config: { scheduler: 'legacy' } });
  const descriptor = JSON.parse(fs.readFileSync(f.launch.args.at(-1)));
  assert.equal(dshHost(f.config).offers.get(descriptor.ticket).spec.role, 'worker');
});

test('consumption before ACK is recognized; turn/end alone does not finish', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge(0, true);
  f.event('turn/end', { reason: { kind: 'completed' } });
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
  f.event('turn/end', { reason: { kind: 'completed' } });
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

test('root output and usage exclude child sessions and preserve structured model failures', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'child' }] } }, 'child');
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'root' }] }, usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 3 } });
  f.event('turn/end', { reason: { kind: 'error', error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } });
  await f.idle();
  assert.deepEqual(f.seen.filter(([name]) => name === 'note'), [['note', 'root']]);
  assert.equal(f.seen.find(([name]) => name === 'usage')[1].inputTokens, 14);
  assert.equal(f.seen.at(-1)[1].error.failure.status, 429);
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

test('SDK approval requests are rejected, including descendants', async t => {
  const f = await fixture(t);
  f.feed({ id: 'ask', method: 'approval/request', params: { sessionId: 'child' } });
  assert.deepEqual(f.writes.at(-1), { jsonrpc: '2.0', id: 'ask', result: { outcome: 'rejected' } });
});

test('cancel clears SDK inbox and waits for whole-agent idle', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  const cancelled = f.driver.cancel();
  await flush();
  assert.equal(f.calls('session/cancel')[0].params.keepInbox, false);
  assert.equal(f.driver.canSteer(), false);
  f.event('turn/end', { reason: { kind: 'aborted' } });
  for (const frame of f.calls('session/wait')) f.reply(frame, {});
  await cancelled;
});

test('incompatible bridge fails before opening a session', async t => {
  const f = await fixture(t, { noConnect: true, answer(frame, { reply }) {
    if (frame.method !== 'superagent/hello') return false;
    reply(frame, { bridge: 'other' }); return true;
  } });
  await assert.rejects(f.connected, /incompatible/);
});

test('explicit unavailable model fails rather than silently selecting another provider', async t => {
  const f = await fixture(t, { noConnect: true, answer(frame, { failure }) {
    if (frame.method !== 'initialize') return false;
    failure(frame, 'unknown provider route'); return true;
  } });
  await assert.rejects(f.connected, error => {
    assert.match(error.message, /unknown provider/);
    assert.match(error.message, /ovsa dsh model list/);
    assert.match(error.message, /No alternate provider/);
    assert.equal(error.code, -32603);
    return true;
  });
  assert.equal(f.writes.filter(frame => frame.method === 'initialize').length, 1);
});


test('oversized input is refused before writing any SDK frame', async t => {
  const f = await fixture(t);
  f.driver.prompt('界'.repeat(5_400_000), f.turn);
  assert.equal(f.calls('session/steer').length, 0);
  assert.equal(f.calls('session/wait').length, 0);
  const result = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(result.refused, true);
  assert.match(result.error.message, /frame limit/);
});

for (const resumed of [false, true]) test(`session ${resumed ? 'resume' : 'creation'} gets the startup budget`, async t => {
  const h = await fixture(t, {
    resume: resumed ? 'persisted-session' : null,
    timeouts: { startTimeoutMs: 1000, controlTimeoutMs: 20 },
    answer(frame, { reply }) {
      if (['session/working-directory/get', 'session/resume', 'superagent/session/model/select'].includes(frame.method)) {
        setTimeout(() => reply(frame, frame.method === 'superagent/session/model/select' ? frame.params : {}), 60);
        return true;
      }
    },
  });
  assert.ok(h.session.sessionId);
  assert.equal(JSON.parse(fs.readFileSync(h.launch.args[1], 'utf8')).startupMs, 1000);
});
