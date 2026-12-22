// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the DSH driver (SPEC §5.1): only the attached session's
// frames reach the turn (sessionId filter), a request's deadline survives the
// lease transport, and a non-root session's output never leaks into the root
// turn. No DSH process: the client is a scripted fake with the surface the
// lease transport calls.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createDshDriver, DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { checkProperty } from './fixtures/dsh-property-gen.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeClient() {
  const calls = [];
  const leases = [];
  const waits = [];
  let steers = 0;
  const client = {
    logger: quiet,
    running: true,
    starting: false,
    stateName: 'running',
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100, recycleGraceMs: 10 },
    lostHandlers: new Set(),
    onConnectionLost(fn) { client.lostHandlers.add(fn); return () => client.lostHandlers.delete(fn); },
    lease(spec) {
      const lease = {
        spec,
        sessionId: `lease-${leases.length + 1}`,
        attempt: `attempt-${leases.length + 1}`,
        state: 'new',
        notifications: new Set(),
        ovsaSeq: 0,
        async open() {
          lease.state = 'open';
          return { sessionId: lease.sessionId, cwd: spec.cwd };
        },
        async resume(sessionId) {
          lease.sessionId = sessionId;
          lease.state = 'open';
          return { sessionId };
        },
        onNotification(fn) { lease.notifications.add(fn); return () => lease.notifications.delete(fn); },
        notify(frame) {
          const method = frame?.method;
          if (method === DSH_OVSA_NOTIFICATIONS.event && frame.params?.sessionId === lease.sessionId) {
            if (!lease.eventStream.observeEvent(frame.params)) return;
          } else if (method === DSH_OVSA_NOTIFICATIONS.gap && frame.params?.sessionId === lease.sessionId) {
            lease.eventStream.observeGap(frame.params);
            return;
          }
          for (const fn of lease.notifications) fn(frame);
        },
        async release() { lease.state = 'sealed'; },
        request(method, params, timeoutMs) {
          return client.answer(method, params, timeoutMs);
        },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      leases.push(lease);
      return lease;
    },
    answer(method, params, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (method === 'session/wait') {
        return new Promise((resolve) => { waits.push(() => resolve({})); });
      }
      if (method === 'session/steer') {
        client.lastMessageId = `m${steers++}`;
        return Promise.resolve({ messageId: client.lastMessageId });
      }
      if (method === 'session/working-directory/get') return Promise.resolve({ cwd: params.cwd ?? '/tmp/w' });
      if (method === 'superagent/session/model/select') return Promise.resolve(params);
      if (method === 'superagent/llm/models') return Promise.resolve({ providers: [] });
      if (method === 'superagent/llm/model/info') return Promise.resolve({ reasoning: { efforts: [{ id: 'high' }] } });
      if (method === 'session/resume' || method === 'session/cancel') return Promise.resolve({});
      return Promise.resolve({});
    },
    lose(error) {
      client.running = false;
      for (const fn of client.lostHandlers) fn(error);
    },
  };
  return { client, calls, leases, waits };
}

async function createDriverHarness({ resume = null } = {}) {
  const seen = [];
  const host = Object.fromEntries(['modelWorking', 'note', 'thinking', 'toolCalled', 'toolEnded',
    'usage', 'interactionDeclined', 'settingsChanged', 'fatal'].map((name) => [name, (value) => seen.push([name, value])]));
  const config = {
    dataDir: '/tmp/prop-driver-data', workspace: '/tmp/prop-driver-ws', connectors: [],
    actionMcpPath: '/fake/mcp.mjs', actionSocketPath: '/tmp/prop-driver-data/actions.sock',
    dshSkillRoots: [], dshBin: '/fake/dsh',
  };
  const driver = createDshDriver({
    config, logger: quiet, host,
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 },
    probe: async () => ({ stdout: '0.3.0-rc.1' }),
  });
  const fake = fakeClient();
  const transport = new DshLeaseTransport(fake.client, null, null);
  const exits = [];
  transport.onStdout = (chunk) => driver.receive(chunk);
  transport.onExit = (exit) => exits.push(exit);
  const params = { model: 'test/model', effort: 'high', systemPrompt: 'POLICY', authorityToken: 'token' };
  await driver.preflight();
  driver.attach({ write: (text, timeoutMs) => transport.write(text, timeoutMs), trace: () => {}, transport });
  const requests = [];
  await transport.start(
    () => driver.launch({ dir: null, resume, ...params }),
    async () => {
      requests.push(await driver.connect());
      requests.push(resume ? await driver.resume(resume, params) : await driver.open());
    },
  );
  const lease = fake.leases.at(-1);
  const sessionId = requests.at(-1).sessionId;
  const f = {
    driver, transport, fake, seen, exits, lease, sessionId,
    turn: () => ({ acknowledged: () => seen.push(['ack']), ended: (value) => seen.push(['end', value]) }),
    event(type, data, id = sessionId) {
      const seq = id === lease.sessionId ? ++lease.ovsaSeq : 1;
      lease.notify({
        method: DSH_OVSA_NOTIFICATIONS.event,
        params: {
          sessionId: id, seq, sourceSeq: seq, turnId: type === 'user/message' ? null : 1,
          type, payload: ovsaPayload(type, data),
        },
      });
    },
    status(status, id = sessionId) {
      lease.notify({
        method: DSH_OVSA_NOTIFICATIONS.status,
        params: { sessionId: id, status },
      });
    },
    async idle(n = 1) {
      for (let i = 0; i < n; i += 1) {
        await flush();
        for (const resolve of fake.waits.splice(0)) resolve();
        await flush();
      }
    },
    calls: (method) => fake.calls.filter((call) => call.method === method),
    ack() { f.event('user/message', { id: fake.client.lastMessageId }); },
    async close() { await transport.stop(); },
  };
  return f;
}

test('property: only the attached session reaches the root turn', async () => {
  await checkProperty({
    name: 'sessionId filter',
    seed: 0x5e551d00,
    runs: 30,
    gen: (rng) => {
      const frames = [];
      const length = rng.int(1, 8);
      for (let i = 0; i < length; i += 1) {
        const kind = rng.pick(['note', 'usage', 'tool-call', 'tool-result', 'turn-end', 'status', 'error', 'user']);
        frames.push({
          kind,
          foreign: rng.bool(0.45),
          text: rng.string('abc', 1, 3),
          session: rng.pick(['foreign-1', 'foreign-2']),
        });
      }
      return { frames };
    },
    shrink: (input) => {
      const candidates = [];
      for (let i = input.frames.length - 1; i >= 0; i -= 1) {
        candidates.push({ frames: [...input.frames.slice(0, i), ...input.frames.slice(i + 1)] });
      }
      candidates.push({ frames: input.frames.map((frame) => ({ ...frame, foreign: true })) });
      return candidates;
    },
    async check({ frames }) {
      const f = await createDriverHarness();
      try {
        const turn = f.turn();
        f.driver.prompt('input', turn);
        await flush();
        const steer = f.calls('session/steer').at(-1);
        assert.ok(steer, 'the prompt was sent');
        // Acknowledge the accepted input so the wait can settle.
        f.ack();
        await flush();

        let rootText = '';
        let rootEnded = false;
        let rootError = null;
        let rootToolCalls = 0;
        let rootUsage = 0;
        for (const frame of frames) {
          const id = frame.foreign ? frame.session : f.sessionId;
          if (frame.kind === 'note') {
            f.event('assistant/message', { message: { content: [{ type: 'text', text: frame.text }] } }, id);
            if (!frame.foreign) rootText = frame.text;
          } else if (frame.kind === 'usage') {
            f.event('assistant/message', { message: { content: [{ type: 'text', text: frame.text }] }, usage: { inputTokens: 1, cacheReadTokens: 1, outputTokens: 1 } }, id);
            if (!frame.foreign) { rootUsage += 1; rootText = frame.text; }
          } else if (frame.kind === 'tool-call') {
            f.event('tool/call', { callId: `c-${frame.text}`, name: 'mcp__core__read', arguments: '{}' }, id);
            if (!frame.foreign) rootToolCalls += 1;
          } else if (frame.kind === 'tool-result') {
            f.event('tool/result', { message: { toolCallId: `c-${frame.text}`, isError: false, content: [{ type: 'text', text: 'out' }] } }, id);
          } else if (frame.kind === 'turn-end') {
            f.event('turn/end', { reason: { kind: 'completed' } }, id);
            if (!frame.foreign) rootEnded = true;
          } else if (frame.kind === 'status') {
            f.status('running', id);
          } else if (frame.kind === 'error') {
            f.event('error', { message: `stream failed ${frame.text}` }, id);
            if (!frame.foreign) rootError = `stream failed ${frame.text}`;
          } else {
            f.event('user/message', { id: `u-${frame.text}` }, id);
          }
          await flush();
        }
        await f.idle(5);

        // The root turn ends exactly once, and its verdict is decided by the
        // root's own terminal event: a foreign turn/end never completes it.
        const ends = f.seen.filter(([name]) => name === 'end');
        assert.equal(ends.length, 1, 'the root turn ends exactly once');
        if (rootEnded) {
          assert.equal(ends[0][1].error, undefined, 'the root terminal verdict completed the turn');
        } else if (rootError) {
          assert.equal(ends[0][1].error?.message, rootError,
            'a root error event is the fallback verdict for a missing turn/end');
        } else {
          assert.match(ends[0][1].error?.message ?? '', /missing terminal event/,
            'without a root terminal event the turn ends as an error, not a foreign success');
        }
        // Only root text reaches the host; a foreign text never does.
        const notes = f.seen.filter(([name]) => name === 'note').map(([, value]) => value);
        if (rootText) assert.ok(notes.includes(rootText), 'the root text reached the host');
        for (const frame of frames) {
          if (frame.foreign && frame.text !== rootText) {
            assert.equal(notes.includes(frame.text), false,
              `foreign frame text ${JSON.stringify(frame.text)} must not reach the root turn`);
          }
        }
        // Root usage and tool calls only.
        const usages = f.seen.filter(([name]) => name === 'usage');
        if (rootUsage === 0) assert.equal(usages.length, 0, 'a foreign usage frame never reaches the root turn');
        else assert.ok(usages.length >= 1, 'root usage reached the host');
        const toolCalls = f.seen.filter(([name]) => name === 'toolCalled');
        assert.equal(toolCalls.length, rootToolCalls, 'only root tool calls reach the host');
        assert.equal(f.seen.some(([name]) => name === 'fatal'), false, 'foreign frames never kill the turn');
      } finally {
        await f.close();
      }
    },
  });
});

function leaseNotifyStatus(f, sessionId, status) {
  // `ovsa/session/status` arrives on the same notification stream, not as an
  // event and without an OVSA seq.
  f.status(status, sessionId);
}

test('property: a request deadline survives the lease transport', async () => {
  await checkProperty({
    name: 'deadline through the lease transport',
    seed: 0xdead0000,
    runs: 20,
    gen: (rng) => ({ timeout: rng.pick([Infinity, 0, 1, 250, 30_000, 1_000_000]) }),
    shrink: (input) => [{ ...input, timeout: Infinity }],
    async check({ timeout }) {
      const f = await createDriverHarness();
      try {
        f.fake.calls.length = 0;
        f.transport.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'x-1', method: 'session/steer', params: { sessionId: f.sessionId, contentBlocks: [{ type: 'text', text: 'hi' }] } })}\n`, timeout);
        await flush();
        const steer = f.fake.calls.find((call) => call.method === 'session/steer');
        assert.ok(steer, 'the frame reached the lease');
        assert.equal(steer.timeoutMs, timeout, 'the caller deadline reaches lease.request unchanged');
        // A notification frame (no id) also keeps the deadline.
        f.fake.calls.length = 0;
        f.transport.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/steer', params: { sessionId: f.sessionId, contentBlocks: [{ type: 'text', text: 'note' }] } })}\n`, timeout);
        await flush();
        const notification = f.fake.calls.find((call) => call.method === 'session/steer');
        assert.equal(notification.timeoutMs, timeout);
        // A malformed frame is refused before any request is made.
        f.fake.calls.length = 0;
        assert.throws(() => f.transport.write('not json', timeout), /malformed frame/);
        assert.equal(f.fake.calls.length, 0);
      } finally {
        await f.close();
      }
    },
  });

  // The engine passes the driver's own deadlines: the wait uses Infinity and
  // the model select uses the control timeout, and both reach the lease.
  const f = await createDriverHarness();
  try {
    const select = f.calls('superagent/session/model/select').at(-1);
    assert.equal(select.timeoutMs, 100, 'a model select keeps the control timeout');
    const turn = f.turn();
    f.driver.prompt('input', turn);
    await flush();
    const steer = f.calls('session/steer').at(-1);
    assert.equal(steer.timeoutMs, 100, 'a steer keeps the engine control timeout');
    f.ack();
    await flush();
    await f.idle(4);
    const wait = f.calls('session/wait').at(-1);
    assert.ok(wait, 'the turn waited for its session');
    assert.equal(wait.timeoutMs, Infinity, 'session/wait carries an unbounded deadline');
  } finally {
    await f.close();
  }
});
