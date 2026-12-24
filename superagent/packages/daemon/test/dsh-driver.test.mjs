// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The DSH driver over its lease transport: the protocol frames it writes, the
// turn it settles, and the lease it asks for. No process, no host: the client
// is a fake with the surface the lease transport uses, and every request
// the driver makes is answered by the test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDshDriver, DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';
import { DshSessionBook, routerScope } from '../src/dsh-session-book.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const MODELS = { providers: [{ provider: 'test', models: [{ id: 'model', name: 'model' }] }] };
const EFFORTS = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };

// The `DshSessionClient` surface the lease transport calls, plus what the
// test needs to see: every request in order, the bind spec of every lease, and
// a way to lose the connection. An answer may be `{ result }`, `{ reject }` or
// `{ pending: true }` (settled by `idle()`), so a test can hold a turn open.
function fakeClient(options = {}) {
  const calls = [];
  const leases = [];
  const waits = [];
  const lost = new Set();
  const state = { steers: 0 };
  const client = {
    logger: quiet,
    running: true,
    starting: false,
    stateName: 'running',
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100, recycleGraceMs: 10 },
    onConnectionLost(fn) { lost.add(fn); return () => { lost.delete(fn); }; },
    lease(spec) {
      const lease = new FakeLease(client, spec, `lease-${leases.length + 1}`);
      leases.push(lease);
      return lease;
    },
    request(method, params, timeoutMs) { return client.answer(method, params, timeoutMs); },
    answer(method, params, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      const override = options.answer?.(method, params);
      if (override?.pending) {
        return new Promise(resolve => waits.push(() => resolve(override.result ?? {})));
      }
      if (override?.reject) return Promise.reject(override.reject);
      if (override) return Promise.resolve(override.result);
      if (method === 'session/wait') return new Promise(resolve => waits.push(() => resolve({})));
      if (method === 'session/steer') return Promise.resolve({ messageId: `m${state.steers++}` });
      if (method === 'session/working-directory/get') return Promise.resolve({});
      if (method === 'session/resume' || method === 'session/cancel') return Promise.resolve({});
      if (method === 'superagent/session/model/select') return Promise.resolve(params);
      if (method === 'superagent/llm/models') return Promise.resolve(MODELS);
      if (method === 'superagent/llm/model/info') return Promise.resolve(EFFORTS);
      return Promise.resolve({});
    },
    lose(error) {
      client.running = false;
      for (const lease of leases) lease._lost(error);
      for (const fn of lost) fn(error);
    },
  };
  return { client, calls, leases, waits, state, lost };
}

class FakeLease {
  constructor(client, spec, sessionId) {
    this.client = client;
    this.spec = spec;
    this.sessionId = sessionId;
    this.state = 'new';
    this.notifications = new Set();
    this.eventStream = new DshEventStream({ sessionId });
    this.ovsaSeq = 0;
  }

  async open() {
    this.state = 'opening';
    await this.client.request('ovsa/session/bind', { sessionId: this.sessionId, spec: this.spec });
    const result = await this.client.request('session/working-directory/get', { sessionId: this.sessionId });
    this.state = 'open';
    return { sessionId: this.sessionId, cwd: result?.cwd ?? this.spec.cwd };
  }

  async resume(sessionId) {
    this.sessionId = sessionId;
    this.state = 'opening';
    await this.client.request('ovsa/session/bind', { sessionId, spec: this.spec });
    await this.client.request('session/resume', { sessionId });
    this.state = 'open';
    return { sessionId };
  }

  request(method, params = {}, timeoutMs = this.client.timeouts.controlTimeoutMs) {
    return this.client.request(method, params, timeoutMs);
  }

  onNotification(fn) { this.notifications.add(fn); return () => { this.notifications.delete(fn); }; }

  notify(frame) {
    const method = frame?.method;
    if (method === DSH_OVSA_NOTIFICATIONS.event && frame.params?.sessionId === this.sessionId) {
      if (!this.eventStream.observeEvent(frame.params)) return;
    } else if (method === DSH_OVSA_NOTIFICATIONS.gap && frame.params?.sessionId === this.sessionId) {
      this.eventStream.observeGap(frame.params);
      return;
    }
    for (const fn of this.notifications) fn(frame);
  }

  async release() {
    if (this.state === 'sealed' || this.state === 'lost') return;
    this.state = 'sealed';
    await this.client.request('ovsa/session/release', { sessionId: this.sessionId });
  }

  _lost(error) { this.state = 'lost'; this.lastError = error; }
}

// One driver attached to one lease transport over the fake client. `start()`
// does what the engine does: create the transport, assign its callbacks,
// attach the driver, then hand it the driver's launch and the handshake.
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  const config = { dataDir: dir, workspace: dir, connectors: [], actionMcpPath: '/fake/mcp.mjs',
    actionSocketPath: path.join(dir, 'actions.sock'), dshSkillRoots: [], ...options.config };
  const seen = [];
  const host = Object.fromEntries(['modelWorking', 'note', 'thinking', 'toolCalled', 'toolEnded',
    'usage', 'interactionDeclined', 'settingsChanged', 'fatal'].map(name => [name, value => seen.push([name, value])]));
  const driver = createDshDriver({ config, logger: quiet, host,
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 }, probe: async () => ({ stdout: '0.3.0-rc.1' }) });
  const fake = fakeClient(options);
  const book = options.bookFactory?.(fake.client) ?? null;
  const transport = new DshLeaseTransport(fake.client, null, book);
  const exits = [];
  transport.onStdout = chunk => driver.receive(chunk);
  transport.onExit = exit => exits.push(exit);
  const params = { model: 'test/model', effort: 'high', systemPrompt: 'POLICY', authorityToken: 'task-token' };
  const requests = [];
  await driver.preflight();
  // The engine forwards the caller's deadline through the transport.
  driver.attach({ write: (text, timeoutMs) => transport.write(text, timeoutMs), trace: () => {}, transport });
  const start = transport.start(
    () => driver.launch({ dir: null, resume: options.resume, ...params }),
    async () => {
      requests.push(await driver.connect());
      requests.push(options.resume
        ? await driver.resume(options.resume, params)
        : await driver.open());
    },
  );
  const f = {
    driver, config, transport, fake, book, exits, seen, params, requests, dir,
    start,
    get session() { return requests.at(-1); },
    calls: method => fake.calls.filter(frame => frame.method === method),
    lease: () => fake.leases.at(-1),
    event(type, data, sessionId = requests.at(-1)?.sessionId) {
      const lease = fake.leases.at(-1);
      const seq = sessionId === lease.sessionId ? ++lease.ovsaSeq : 1;
      return f.eventAt(type, data, seq, sessionId);
    },
    // Emit at an explicit seq (for duplicate/out-of-order tests); does not
    // advance the lease's dense counter.
    eventAt(type, data, seq, sessionId = requests.at(-1)?.sessionId) {
      const lease = fake.leases.at(-1);
      lease.notify({
        method: DSH_OVSA_NOTIFICATIONS.event,
        params: {
          sessionId, seq, sourceSeq: seq, turnId: type === 'user/message' ? null : 1,
          type, payload: ovsaPayload(type, data),
        },
      });
    },
    // A seq the sender allocated but never delivered at all (neither event nor
    // gap), making the next emitted event jump over it.
    skipSeq(count = 1) {
      fake.leases.at(-1).ovsaSeq += count;
    },
    gap(fromSeq, toSeq, reason = 'translate_failed', sessionId = requests.at(-1)?.sessionId) {
      const lease = fake.leases.at(-1);
      // The sender allocated these seqs before discovering it could not deliver
      // them; keep the fake's counter in step so the next event follows the gap.
      if (sessionId === lease.sessionId && toSeq > lease.ovsaSeq) lease.ovsaSeq = toSeq;
      lease.notify({
        method: DSH_OVSA_NOTIFICATIONS.gap,
        params: { sessionId, fromSeq, toSeq, reason },
      });
    },
    status(status, sessionId = requests.at(-1)?.sessionId) {
      fake.leases.at(-1).notify({
        method: DSH_OVSA_NOTIFICATIONS.status,
        params: { sessionId, status },
      });
    },
    idle: async (n = 1) => {
      for (let i = 0; i < n; i += 1) {
        await flush();
        for (const resolve of fake.waits.splice(0)) resolve();
        await flush();
      }
    },
    turn: () => ({ acknowledged: () => seen.push(['ack']), ended: value => seen.push(['end', value]) }),
    acknowledge: async (index = 0, before = false) => {
      const frame = fake.calls.filter(item => item.method === 'session/steer')[index];
      if (before) f.event('user/message', { id: `m${index}` });
      await flush();
      if (!before) f.event('user/message', { id: `m${index}` });
      assert.ok(frame, `steer ${index} was written`);
    },
  };
  t.after(async () => {
    await transport.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (!options.noStart) await start;
  return f;
}

test('launch asks for a bound lease and carries no authority outside the bind spec', async t => {
  const f = await fixture(t);
  const request = f.transport.request;
  assert.equal(request.command, '');
  assert.deepEqual(request.args, []);
  assert.equal(request.lease.spec.authority, 'task-token');
  assert.equal(request.lease.spec.role, 'router');
  assert.equal(request.lease.spec.owner, 'router');
  assert.equal(request.lease.spec.policy, 'POLICY');
  assert.equal(request.lease.spec.cwd, f.config.workspace);
  assert.equal(request.lease.spec.socketPath, f.config.actionSocketPath);
  assert.deepEqual(request.lease.spec.skillDirs, []);
  assert.equal(request.lease.resumeSessionId, null);
  assert.equal(request.lease.model, 'test/model');
  // The bind precedes the session request, and the session is the client's.
  const methods = f.fake.calls.map(call => call.method);
  assert.ok(methods.indexOf('ovsa/session/bind') < methods.indexOf('session/working-directory/get'));
  assert.equal(f.session.sessionId, f.lease().sessionId);
});

test('legacy main session requests the worker composition', async t => {
  const f = await fixture(t, { config: { scheduler: 'legacy' } });
  assert.equal(f.transport.request.lease.spec.role, 'worker');
});

test('the transport registers and releases its router lease through the book', async t => {
  const f = await fixture(t, { bookFactory: (client) => new DshSessionBook({ client }) });
  const entries = f.book.entriesOf(routerScope());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, f.session.sessionId,
    'the opened session is adopted into the registry');
  const entry = entries[0];
  await f.transport.stop();
  assert.equal(f.book.entriesOf(routerScope()).length, 0);
  assert.equal(entry.lease.state, 'sealed');
});

test('a lost process drops the router entry without releasing it', async t => {
  const f = await fixture(t, { bookFactory: (client) => new DshSessionBook({ client }) });
  const entry = f.book.entriesOf(routerScope())[0];
  assert.ok(entry);
  f.fake.client.lose(Object.assign(new Error('dsh exited'), { code: 'DSH_CONNECTION_LOST' }));
  await flush();
  assert.equal(f.book.entriesOf(routerScope()).length, 0,
    'a dead process leaves no live entry in the registry');
  assert.equal(entry.lease.state, 'lost');
});

test('consumption before ACK is recognized; turn/end alone does not finish', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge(0, true);
  f.event('turn/end', { reason: { kind: 'completed' } });
  assert.deepEqual(f.seen.filter(([name]) => name === 'ack' || name === 'end'), [['ack']]);
  await f.idle();
  assert.deepEqual(f.seen.at(-1), ['end', {}]);
});

test('steer accepted across an idle response is waited again and never duplicated', async t => {
  const f = await fixture(t);
  f.driver.prompt('first', f.turn());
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

test('unobserved accepted input kills the lease instead of claiming success or replaying', async t => {
  const f = await fixture(t, { answer: method => (method === 'session/steer' ? { result: { messageId: 'unknown' } } : undefined) });
  f.driver.prompt('input', f.turn());
  await flush();
  for (let i = 0; i < 5; i++) await f.idle();
  assert.match(f.seen.find(([name]) => name === 'fatal')[1].message, /confirm consumption/);
  assert.equal(f.seen.some(([name]) => name === 'end'), false);
});

test('a missing cache reading invalidates the whole turn even after later measured reads', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn);
  await f.acknowledge();
  for (const cacheReadTokens of [0, undefined, 3]) {
    f.event('assistant/message', { usage: { inputTokens: 10, cacheReadTokens, outputTokens: 1 } });
  }
  const usages = f.seen.filter(([name]) => name === 'usage').map(([, data]) => data);
  // The quality panel reads the paired 'turn' totals: a step that does not
  // report its cache reads leaves the subset unknown for the whole turn, and a
  // later measured read cannot fill that earlier gap.
  assert.deepEqual(usages.map(u => u.inputScope), ['turn', 'turn', 'turn']);
  assert.deepEqual(usages.map(u => u.cachedInputTokens), [0, undefined, undefined]);
  assert.deepEqual(usages.map(u => u.inputTokens), [10, 20, 33]);
});

test('root output and usage exclude child sessions and preserve structured model failures', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge();
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'child' }] } }, 'child');
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'root' }] }, usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 3 } });
  f.event('turn/end', { reason: { kind: 'error', error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } });
  await f.idle();
  assert.deepEqual(f.seen.filter(([name]) => name === 'note'), [['note', 'root']]);
  assert.equal(f.seen.find(([name]) => name === 'usage')[1].inputTokens, 14);
  assert.equal(f.seen.at(-1)[1].error.failure.status, 429);
});

test('resume reports the session the lease restored, and a new route is selected once', async t => {
  const f = await fixture(t, { resume: 'stored-session' });
  assert.equal(f.session.sessionId, 'stored-session');
  assert.equal(f.lease().state, 'open');
  // One select, made by the lease before the handshake: the driver does not
  // re-assert the preset's route on resume.
  assert.equal(f.calls('superagent/session/model/select').length, 1);
  const applied = await f.driver.applySettings({ model: 'test/new', effort: '' });
  assert.equal(applied.effort, '');
  assert.equal('reasoningEffort' in f.calls('superagent/session/model/select').at(-1).params, false);
});

test('a resume the lease cannot restore asks the engine for a fresh session', async t => {
  const error = Object.assign(new Error('no recorded preset'), { code: -32603 });
  const f = await fixture(t, {
    resume: 'old-session', noStart: true,
    answer: method => (method === 'session/resume' ? { reject: error } : undefined),
  });
  await assert.rejects(f.start, value => {
    assert.equal(value.relaunch, 'fresh');
    return true;
  });
  assert.notEqual(f.lease().state, 'open');
  assert.equal(f.exits.length, 0, 'a failed start is not an exit');
});

test('a lost connection on resume is not turned into a fresh session', async t => {
  const error = Object.assign(new Error('dsh exited'), { code: 'DSH_CONNECTION_LOST' });
  const f = await fixture(t, {
    resume: 'old-session', noStart: true,
    answer: method => (method === 'session/resume' ? { reject: error } : undefined),
  });
  await assert.rejects(f.start, value => {
    assert.equal(value.relaunch, undefined);
    return true;
  });
});

test('native model capabilities drive the catalogue', async t => {
  const f = await fixture(t);
  const models = await f.driver.listModels();
  assert.equal(models[0].id, 'test/model');
  assert.deepEqual(models[0].efforts, ['low', 'high']);
  assert.equal(models[0].effortsKnown, true);
});

test('a settings change is applied to the live session, never by relaunching it', async t => {
  const f = await fixture(t);
  // One client serves every session; a relaunch would have to re-bind a sealed
  // session, which the plugin refuses. Settings go through select and the
  // native settings service instead (SPEC §5.9).
  assert.equal(f.driver.needsReload, undefined);
  const applied = await f.driver.applySettings({ model: 'test/other', effort: 'low' });
  assert.deepEqual(applied, { model: 'test/other', effort: 'low' });
  assert.equal(f.calls('superagent/session/model/select').length, 2);
});

test('a server request that reaches the session is declined, not answered by a person', async t => {
  const f = await fixture(t);
  f.lease().notify({ id: 'ask', method: 'approval/request', params: { sessionId: f.lease().sessionId } });
  await flush();
  // The lease transport routes only session methods; the client answers server
  // requests. A frame that arrives here is still refused and reported.
  assert.deepEqual(f.seen.find(([name]) => name === 'interactionDeclined'), ['interactionDeclined', 'approval/request']);
});

test('cancel clears the SDK inbox and waits for whole-agent idle', async t => {
  const f = await fixture(t);
  const handle = f.turn();
  f.driver.prompt('input', handle);
  await f.acknowledge();
  const cancelled = f.driver.cancel();
  await flush();
  let settled = false;
  cancelled.then(() => { settled = true; });
  await flush();
  assert.equal(settled, false, 'cancel waits for the session idle, not just the acknowledgement');
  assert.equal(f.calls('session/cancel')[0].params.keepInbox, false);
  assert.equal(f.calls('session/cancel')[0].params.sessionId, f.session.sessionId);
  assert.equal(f.driver.canSteer(), false);
  f.event('turn/end', { reason: { kind: 'aborted' } });
  await f.idle(2);
  await cancelled;
  const ended = f.seen.find(([name]) => name === 'end')[1];
  assert.match(ended.error.message, /cancelled|aborted/);
});

test('max-tokens is a truncated success, not a failed router turn', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge();
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'cut' }] },
    usage: { inputTokens: 2, outputTokens: 1 } });
  f.event('turn/end', { reason: { kind: 'max-tokens' } });
  await f.idle();
  assert.deepEqual(f.seen.find(([name]) => name === 'end')[1], { truncated: true });
});

test('an error event is only the verdict when no turn/end arrives', async t => {
  const success = await fixture(t);
  success.driver.prompt('input', success.turn());
  await success.acknowledge();
  success.event('error', { message: 'provider hiccup' });
  success.event('turn/end', { reason: { kind: 'completed' } });
  await success.idle();
  assert.deepEqual(success.seen.find(([name]) => name === 'end')[1], {});

  const failed = await fixture(t);
  failed.driver.prompt('input', failed.turn());
  await failed.acknowledge();
  failed.event('error', { message: 'provider hiccup' });
  await failed.idle();
  const ended = failed.seen.find(([name]) => name === 'end')[1];
  assert.equal(ended.error.message, 'provider hiccup');
});

test('a forked turn/end keeps the router waiting for the parent terminal', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge();
  f.event('turn/end', { reason: { kind: 'forked' } });
  await f.idle();
  assert.equal(f.seen.some(([name]) => name === 'end'), false);
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'parent' }] } });
  f.event('turn/end', { reason: { kind: 'completed' } });
  await f.idle();
  assert.deepEqual(f.seen.find(([name]) => name === 'end')[1], {});
  assert.equal(f.calls('session/wait').length, 2);
});

test('a plain gap fails the turn with the gap error and leaves the connection alive', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge(); // user/message seq 1
  f.gap(2, 2, 'translate_failed');
  f.event('turn/end', { reason: { kind: 'completed' } }); // seq 3
  await f.idle();
  const ended = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(ended.error.message, 'dsh event stream gap: seq 2..2');
  assert.deepEqual(ended.error.eventsLost, [{ kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'translate_failed' }]);
  assert.equal(f.seen.some(([name]) => name === 'fatal'), false, 'a plain gap never kills the shared process');
  assert.equal(f.transport.running, true, 'the connection stays open');

  // The next turn on the same lease continues from the advanced expectation.
  f.driver.prompt('again', f.turn());
  await f.acknowledge(1);
  f.event('turn/end', { reason: { kind: 'completed' } });
  await f.idle();
  assert.deepEqual(f.seen.filter(([name]) => name === 'end').at(-1)[1], {},
    'a later dense turn still completes on the same lease');
});

test('an unannounced jump over a max-tokens turn is an error, not a truncated success', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge(); // seq 1
  f.skipSeq(1); // seq 2 allocated-but-undelivered, no gap
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'cut' }] } }); // seq 3
  f.event('turn/end', { reason: { kind: 'max-tokens' } }); // seq 4
  await f.idle();
  const ended = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(ended.error.message, 'dsh event stream gap: seq 2..2');
  assert.equal(ended.truncated, undefined, 'truncated success is overridden by eventsLost');
  assert.equal(ended.error.failure, undefined);
  assert.deepEqual(ended.error.eventsLost, [{ kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'unannounced' }]);
});

test('a duplicate event is not reduced twice and still fails the turn as out of order', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  await f.acknowledge(); // seq 1
  f.event('assistant/message', { message: { content: [{ type: 'text', text: 'once' }] } }); // seq 2
  f.eventAt('assistant/message', { message: { content: [{ type: 'text', text: 'again' }] } }, 2); // duplicate seq 2
  f.event('turn/end', { reason: { kind: 'completed' } }); // seq 3
  await f.idle();
  assert.deepEqual(f.seen.filter(([name]) => name === 'note').map(([, value]) => value), ['once'],
    'the duplicate event authored no second note');
  const ended = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(ended.error.message, 'dsh event stream out of order: seq 2 (expected 3)');
  assert.deepEqual(ended.error.eventsLost, [{ kind: 'out-of-order', seq: 2, expected: 3 }]);
  assert.equal(f.seen.some(([name]) => name === 'fatal'), false);
});

test('unconfirmed accepted input plus eventsLost reports the gap on the fatal path', async t => {
  const f = await fixture(t);
  f.driver.prompt('input', f.turn());
  // The input's seq 1 is lost (gap explains it); turn/end is seq 2.
  f.gap(1, 1, 'oversized');
  f.event('turn/end', { reason: { kind: 'completed' } });
  await f.idle(5);
  const fatal = f.seen.find(([name]) => name === 'fatal')[1];
  assert.equal(fatal.message, 'dsh event stream gap: seq 1..1');
  assert.equal(f.seen.some(([name]) => name === 'end'), false, 'never a completed turn');
});

test('a clean cancellation without lost events keeps its cancelled verdict', async t => {
  const f = await fixture(t);
  const handle = f.turn();
  f.driver.prompt('input', handle);
  await f.acknowledge();
  const cancelled = f.driver.cancel();
  await flush();
  f.event('turn/end', { reason: { kind: 'aborted' } });
  await f.idle(2);
  await cancelled;
  const ended = f.seen.find(([name]) => name === 'end')[1];
  assert.match(ended.error.message, /cancelled|aborted/);
  assert.equal(ended.eventsLost, undefined);
});

test('preflight refuses a DSH below the minimum before a lease is asked for', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = createDshDriver({
    config: { dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [] }, logger: quiet,
    host: {}, timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 },
    probe: async () => ({ stdout: '0.2.3-alpha.4\n' }),
  });
  await assert.rejects(driver.preflight(), /unsupported DSH version 0\.2\.3-alpha\.4/);
});

test('preflight admits an untested release above the minimum and warns once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  const logger = { info() {}, error() {}, debug() {}, warn: (event, fields) => warnings.push([event, fields]) };
  const driver = createDshDriver({
    config: { dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [] }, logger,
    host: {}, timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 },
    probe: async () => ({ stdout: '0.3.0-rc.2\n' }),
  });
  await driver.preflight();
  assert.deepEqual(warnings, [['dsh_version_untested', { version: '0.3.0-rc.2', tested: '0.3.0-rc.1, 0.3.0-rc.3, 0.3.0-rc.4, 0.4.0-alpha.1' }]]);
});

test('the version probe carries no authority and no action socket', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-driver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let probed;
  const driver = createDshDriver({
    config: { dataDir: dir, workspace: dir, connectors: ['lark'], profile: 'test-profile', dshSkillRoots: [] },
    logger: quiet, host: {}, timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 },
    probe: async (command, args, env) => { probed = env; return { stdout: '0.3.0-rc.1' }; },
  });
  await driver.preflight();
  for (const key of Object.keys(probed)) assert.doesNotMatch(key, /^PERSONAL_AGENT_/);
  assert.match(probed.DSH_HOME, /dsh[/\\]home$/);
});

test('explicit unavailable model fails rather than silently selecting another provider', async t => {
  const f = await fixture(t, {
    noStart: true,
    answer: method => (method === 'superagent/session/model/select'
      ? { reject: Object.assign(new Error('unknown provider route'), { code: -32603 }) }
      : undefined),
  });
  await assert.rejects(f.start, error => {
    assert.match(error.message, /unknown provider/);
    assert.match(error.message, /ovsa dsh model list/);
    assert.match(error.message, /No alternate provider/);
    assert.equal(error.code, -32603);
    return true;
  });
  assert.equal(f.calls('superagent/session/model/select').length, 1);
});

test('oversized input is refused before writing any SDK frame', async t => {
  const f = await fixture(t);
  f.driver.prompt('界'.repeat(5_400_000), f.turn());
  assert.equal(f.calls('session/steer').length, 0);
  assert.equal(f.calls('session/wait').length, 0);
  const result = f.seen.find(([name]) => name === 'end')[1];
  assert.equal(result.refused, true);
  assert.match(result.error.message, /frame limit/);
});

test('a wait the driver leaves unbounded keeps its deadline through the lease transport', async t => {
  const f = await fixture(t);
  f.driver.prompt('hello', f.turn());
  assert.equal(f.calls('session/steer').length, 1);
  await f.acknowledge(0);
  // `session/wait` answers when the whole agent tree is idle, so the driver
  // asks for no deadline; the lease transport must not impose its own control
  // timeout on it, or a long model step is read as a lost connection.
  const wait = f.calls('session/wait').at(-1);
  assert.equal(wait.timeoutMs, Infinity);
  // Every other request keeps the engine's finite control timeout.
  assert.equal(f.calls('session/steer')[0].timeoutMs, 100);
});

test('the lease transport seals the session on kill and reports one exit', async t => {
  const f = await fixture(t);
  assert.equal(f.transport.running, true);
  const error = new Error('turn watchdog: no output');
  f.transport.kill(error);
  await flush();
  assert.equal(f.transport.running, false);
  assert.equal(f.lease().state, 'sealed');
  assert.equal(f.exits.length, 1);
  assert.equal(f.exits[0].error, error);
  f.transport.kill(new Error('again'));
  await flush();
  assert.equal(f.exits.length, 1, 'the exit is reported once');
  await f.transport.stop();
  assert.equal(f.exits.length, 1, 'stop() reports no exit');
});

test('the lease transport reports a lost connection as the session\'s exit', async t => {
  const f = await fixture(t);
  f.fake.client.lose(Object.assign(new Error('dsh exited (code 1, signal null)'), { code: 'DSH_CONNECTION_LOST' }));
  await flush();
  assert.equal(f.exits.length, 1);
  assert.match(f.exits[0].error.message, /dsh exited/);
  assert.equal(f.transport.running, false);
});
