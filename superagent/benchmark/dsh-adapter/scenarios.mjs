// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH adapter micro-workloads. Each scenario isolates one pure-JS hot path
// of our own adapter (not DSH's model or tool time, and not a real process):
//
//   peer/*       the JSON-RPC framing every request and notification crosses
//   client/*     DshSessionClient: handshake, request path, dispatch, leases
//   transport/*  DshLeaseTransport.write: the engine/driver frame seam
//   driver/*     the DSH driver's per-turn frame path over a lease
//   worker/*     DshWorkerPool's per-turn admission, session reuse and result
//   turn/*       the turn reducer alone (attribution: not our code to optimize)
//   engine/*     SessionRuntime's per-turn queue/turn bookkeeping
//
// The fixture `test/fixtures/dsh-0.3.0-rc.1-turn.json` is a real captured turn;
// replaying it keeps the frame sizes and event mix honest.

import { readFileSync } from 'node:fs';
import { DshSessionClient } from '../../packages/daemon/src/dsh-client.mjs';
import { DSH_METHODS } from '../../packages/daemon/src/dsh-contract.mjs';
import { DshSessionBook } from '../../packages/daemon/src/dsh-session-book.mjs';
import { applyDshTurnEvent, dshTurnOutcome, dshTurnState } from '../../packages/daemon/src/dsh-turn.mjs';
import { DshWorkerPool } from '../../packages/daemon/src/dsh-worker.mjs';
import { createDshDriver, DshLeaseTransport } from '../../packages/daemon/src/runtime/drivers/dsh.mjs';
import { SessionRuntime } from '../../packages/daemon/src/runtime/engine.mjs';
import { JsonRpcPeer } from '../../packages/daemon/src/runtime/jsonrpc-peer.mjs';
import {
  createFakeLeaseClient, createFakeStore, createScriptedChild, quietLogger,
} from './fakes.mjs';

const FIXTURE_URL = new URL('../../packages/daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json', import.meta.url);
const BENCH_CONFIG = Object.freeze({
  dataDir: '/bench/data',
  workspace: '/bench/workspace',
  profile: 'bench',
  connectors: [],
  actionSocketPath: '/bench/actions.sock',
  dshHomeMode: 'isolated',
  dshSkillRoots: [],
  scheduler: 'legacy',
  sendTimeoutMs: 5_000,
  maxReplyChars: 1_000,
});
const ROUTER_SPEC = Object.freeze({
  role: 'router',
  owner: 'router',
  policy: 'bench policy',
  cwd: BENCH_CONFIG.workspace,
  skillDirs: [],
  socketPath: BENCH_CONFIG.actionSocketPath,
  authority: 'token-1',
});

// The events of the captured turn, as the driver and worker see them, and the
// session/event notifications as the reducer sees them.
function loadFixture() {
  const data = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));
  const toDaemon = data.frames.filter((entry) => entry.dir === 'dsh->daemon');
  const sessionEvents = toDaemon.filter((entry) => entry.method === 'session.event').map((entry) => entry.frame);
  const notifications = toDaemon
    .filter((entry) => typeof entry.frame?.method === 'string' && entry.frame.id === undefined)
    .map((entry) => entry.frame);
  // The prompt's message id is whatever the fake child answered; the captured
  // transcript names its own, so the fixture is rewritten once to name ours.
  const scoped = (sessionId, messageId) => sessionEvents.map((frame) => {
    const params = structuredClone(frame.params);
    params.sessionId = sessionId;
    if (params.event?.type === 'user/message') params.event.data.id = messageId;
    return { jsonrpc: '2.0', method: 'session.event', params };
  });
  return { data, sessionEvents, notifications, scoped };
}

const FIXTURE = loadFixture();

const scenarioList = [];
const scenario = (definition) => { scenarioList.push(definition); return definition; };

// ---------------------------------------------------------------- framing --

scenario({
  name: 'peer/request-roundtrip',
  unit: 'request',
  description: 'JsonRpcPeer encode + write + parse + settle, one request at a time',
  defaultBatch: 2_000,
  setup() {
    let peer;
    // The write callback is the process on the other end of the pipe: one
    // request per call, so its id is the next one the peer issued. No harness
    // parse is measured; what is measured is the peer's own encode, the
    // answer's parse and the request's settle.
    let seq = 0;
    const write = () => {
      seq += 1;
      peer.read(`{"jsonrpc":"2.0","id":"bench-${seq}","result":{"ok":true}}\n`);
    };
    peer = new JsonRpcPeer({ write, label: 'bench', idPrefix: 'bench' });
    return { peer };
  },
  async run({ peer }, ops) {
    for (let index = 0; index < ops; index += 1) {
      await peer.request('session/wait', { sessionId: 'bench-session' }, 60_000);
    }
    return ops;
  },
});

scenario({
  name: 'peer/inbound-burst',
  unit: 'frame',
  description: 'one stdout chunk carrying 128 notification frames: line split + parse + route',
  defaultBatch: 128 * 64,
  setup() {
    const line = `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId: 'bench-session', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'chunk' }] } } } },
    })}\n`;
    const chunk = line.repeat(128);
    let seen = 0;
    const peer = new JsonRpcPeer({ write: () => { throw new Error('read-only peer'); }, label: 'bench', onMessage: () => { seen += 1; } });
    return { peer, chunk, seen: () => seen };
  },
  run({ peer, chunk, seen }, ops) {
    let processed = 0;
    while (processed < ops) {
      peer.read(chunk);
      processed += 128;
    }
    return seen();
  },
});

// One legal *big* frame (DSH's own frame limit is 16,000,000 bytes) arriving in
// pipe-sized chunks. The line splitter must stay O(bytes); the earlier
// per-chunk append + re-encode made this O(bytes x chunks). 12 MiB keeps the
// baseline's quadratic cost measurable within a bounded run.
scenario({
  name: 'peer/large-frame-chunked',
  unit: 'frame',
  description: 'one 12 MiB NDJSON frame in 16 KiB chunks: line split + parse (DSH frame limit is 16 MB)',
  defaultBatch: 1,
  fixedBatch: true,
  warmup: 1,
  defaultSamples: 5,
  setup() {
    const payload = 'x'.repeat(12 * 1024 * 1024);
    const line = `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId: 'bench-session', event: { type: 'request/header', data: { blob: payload } } },
    })}\n`;
    const chunkBytes = 16 * 1024;
    const chunks = [];
    for (let offset = 0; offset < line.length; offset += chunkBytes) chunks.push(line.slice(offset, offset + chunkBytes));
    let seen = 0;
    const peer = new JsonRpcPeer({
      write: () => { throw new Error('read-only peer'); }, label: 'bench',
      maxFrameBytes: 16_000_000, onMessage: () => { seen += 1; },
    });
    return { peer, chunks, seen: () => seen };
  },
  run({ peer, chunks, seen }, ops) {
    for (let index = 0; index < ops; index += 1) {
      for (const chunk of chunks) peer.read(chunk);
    }
    return seen();
  },
});

// ----------------------------------------------------------------- client --

function newSessionClient({ answer = {}, log = null } = {}) {
  // A stop() drains the child and waits for its exit; the scripted child has no
  // process of its own, so `shutdown` is the one request that makes it exit.
  let child;
  const answers = {
    shutdown: () => {
      queueMicrotask(() => child?.exit(0));
      return { result: {} };
    },
    ...answer,
  };
  child = createScriptedChild({ answer: answers, log });
  const client = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: BENCH_CONFIG.workspace, env: {} },
    handshake: {},
    logger: quietLogger,
    timeouts: { startTimeoutMs: 10_000, controlTimeoutMs: 10_000, releaseTimeoutMs: 10_000, recycleGraceMs: 100 },
    recycleSealedSessions: 1_000_000,
    spawnChild: () => child,
  });
  // A fake pid of its own would make terminateProcessTree signal a real process
  // group; the handshake and lease code never reads it.
  child.pid = null;
  child.kill = () => child.exit(137, 'SIGKILL');
  return { client, child };
}

scenario({
  name: 'client/handshake',
  unit: 'handshake',
  description: 'DshSessionClient start (spawn seam, hello, initialize) + stop (shutdown, drain)',
  defaultBatch: 60,
  async setup() {
    return {};
  },
  async run(_context, ops) {
    for (let index = 0; index < ops; index += 1) {
      const { client } = newSessionClient();
      await client.start();
      await client.stop();
    }
    return ops;
  },
});

scenario({
  name: 'client/request-roundtrip',
  unit: 'request',
  description: 'DshSessionClient.request: retry wrapper, peer roundtrip, fake child parse/answer',
  defaultBatch: 2_000,
  async setup() {
    const { client } = newSessionClient();
    await client.start();
    return { client };
  },
  async teardown({ client }) { await client.stop().catch(() => {}); },
  async run({ client }, ops) {
    for (let index = 0; index < ops; index += 1) {
      await client.request(DSH_METHODS.modelInfo, { provider: 'bench', model: 'model' }, 60_000);
    }
    return ops;
  },
});

scenario({
  name: 'client/inbound-dispatch',
  unit: 'frame',
  description: 'one stdout chunk of session events routed to 4 open leases (splitter + dispatch table)',
  defaultBatch: 128 * 32,
  async setup() {
    const { client } = newSessionClient();
    await client.start();
    const leases = [];
    let seen = 0;
    for (let index = 0; index < 4; index += 1) {
      const lease = client.lease({ ...ROUTER_SPEC });
      await lease.open();
      lease.onNotification(() => { seen += 1; });
      leases.push(lease);
    }
    const lines = leases.map((lease) => `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        sessionId: lease.sessionId,
        event: {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'streamed text' }] }, usage: { inputTokens: 12, outputTokens: 3 } },
        },
      },
    })}\n`);
    const chunk = lines.join('').repeat(32);
    return { client, child: client.child, chunk, leases, seen: () => seen };
  },
  async teardown({ client }) { await client.stop().catch(() => {}); },
  run({ child, chunk, seen }, ops) {
    let processed = 0;
    while (processed < ops) {
      child.sendRaw(chunk);
      processed += 128;
    }
    return seen();
  },
});

scenario({
  name: 'client/lease-cycle',
  unit: 'lease',
  description: 'lease() + bind + open + release: the per-session bookkeeping the client owns',
  defaultBatch: 400,
  async setup() {
    const { client } = newSessionClient();
    await client.start();
    return { client };
  },
  async teardown({ client }) {
    client.sealed.clear();
    await client.stop().catch(() => {});
  },
  reset({ client }) { client.sealed.clear(); },
  async run({ client }, ops) {
    for (let index = 0; index < ops; index += 1) {
      // Bound the sealed set this benchmark would otherwise grow: the recycle
      // threshold is set out of reach so a sample never pays stop()/start().
      if (client.sealed.size > 4_096) client.sealed.clear();
      const lease = client.lease({ ...ROUTER_SPEC });
      await lease.open();
      await lease.release();
    }
    return ops;
  },
});

// -------------------------------------------------------------- transport --

scenario({
  name: 'transport/write-roundtrip',
  unit: 'frame',
  description: 'DshLeaseTransport.write: parse a driver frame, lease.request, re-encode the answer',
  defaultBatch: 2_000,
  async setup() {
    const fake = createFakeLeaseClient();
    const transport = new DshLeaseTransport(fake.client, null, null);
    await transport.start(
      () => ({ lease: { spec: { ...ROUTER_SPEC }, resumeSessionId: null } }),
      async () => {},
    );
    // A batch of frames, encoded once: the engine's `write` hands the transport
    // both the text and the frame value (the driver's peer has both).
    const frames = [];
    for (let index = 0; index < 2_048; index += 1) {
      const frame = { jsonrpc: '2.0', id: `bench-${index}`, method: 'session/wait', params: { sessionId: 'lease-1' } };
      frames.push({ text: `${JSON.stringify(frame)}\n`, frame });
    }
    const context = { transport, fake, frames, resolve: null };
    transport.onStdout = () => {
      const resolve = context.resolve;
      context.resolve = null;
      resolve?.();
    };
    transport.onExit = () => {};
    return context;
  },
  async teardown({ transport }) { await transport.stop().catch(() => {}); },
  async run(context, ops) {
    for (let index = 0; index < ops; index += 1) {
      const { text, frame } = context.frames[index % context.frames.length];
      await new Promise((resolve) => {
        // Set before write so a synchronous answer cannot race the assignment.
        context.resolve = resolve;
        context.transport.write(text, 60_000, frame);
      });
    }
    return ops;
  },
});

// ----------------------------------------------------------------- driver --

function newDriverOverFakeClient({ holdWait = true } = {}) {
  const fake = createFakeLeaseClient({
    answer: (method) => (holdWait && method === DSH_METHODS.wait ? { pending: true } : null),
  });
  const hostCalls = { note: 0, thinking: 0, usage: 0, toolCalled: 0, toolEnded: 0, modelWorking: 0 };
  const host = {
    modelWorking() { hostCalls.modelWorking += 1; },
    text() {},
    note() { hostCalls.note += 1; },
    thinking() { hostCalls.thinking += 1; },
    usage() { hostCalls.usage += 1; },
    toolCalled() { hostCalls.toolCalled += 1; },
    toolEnded() { hostCalls.toolEnded += 1; },
    settingsChanged() {},
    contextCompacted() {},
    openVikingLoaded() {},
    interactionDeclined() {},
    fatal(error) { throw error; },
    agentUsage: null,
  };
  const driver = createDshDriver({
    config: BENCH_CONFIG,
    logger: quietLogger,
    host,
    timeouts: { startTimeoutMs: 10_000, controlTimeoutMs: 10_000 },
    probe: async () => ({ stdout: '0.3.0-rc.1' }),
  });
  const transport = new DshLeaseTransport(fake.client, null, null);
  // The engine's wiring for a driver that declares `structuredFrames`: the
  // parsed frame is offered beside the text, and the transport may skip the
  // encode. On the baseline the extra arguments are inert (the driver parses
  // the text), so the same scenario measures the production path in both.
  transport.onStdout = (chunk, frame) => driver.receive(chunk, frame);
  transport.onExit = () => {};
  transport.structured = true;
  return { fake, host, hostCalls, driver, transport };
}

scenario({
  name: 'driver/turn-replay',
  unit: 'turn',
  description: 'one full driver turn over a lease: model/select, steer, 27 captured session events, wait, settle',
  defaultBatch: 200,
  async setup() {
    const harness = newDriverOverFakeClient();
    const { fake, driver, transport } = harness;
    // No trace callback: the peer's default no-op, as an untraced daemon. The
    // engine's structured seam: the peer writes frame values, not text.
    driver.attach({ write: (text, timeoutMs, frame) => transport.write(text, timeoutMs, frame), structured: process.env.BENCH_STRUCTURED_WRITE !== '0' });
    transport.structured = true;
    await transport.start(
      () => driver.launch({
        dir: '/bench/turn', resume: null, systemPrompt: 'bench policy', authorityToken: 'token-1',
        model: 'bench/model', effort: 'high',
      }),
      async () => {
        await driver.connect();
        await driver.open();
      },
    );
    const sessionId = fake.leases.at(-1)?.sessionId ?? 'lease-1';
    const events = FIXTURE.scoped(sessionId, 'm-bench');
    // Each frame as the transport seam hands it over: its encoded text and the
    // value a shared client already parsed. The baseline driver parses the
    // text; this one routes the value and never parses it a second time.
    const pairs = events.map((frame) => [`${JSON.stringify(frame)}\n`, frame]);
    return { ...harness, sessionId, events, pairs };
  },
  async teardown({ transport }) { await transport.stop().catch(() => {}); },
  async run({ fake, driver, pairs }, ops) {
    for (let index = 0; index < ops; index += 1) {
      const ended = new Promise((resolve, reject) => {
        driver.prompt('bench prompt', {
          acknowledged() {},
          ended: (outcome) => (outcome?.error ? reject(outcome.error) : resolve(outcome)),
        });
      });
      await fake.client.whenHeld();
      for (const [text, frame] of pairs) driver.receive(text, frame);
      fake.client.settle(0, {});
      await ended;
    }
    return ops;
  },
});

// The true production path per router turn: the client's peer parses each
// frame from the child's stdout, the lease notifies the transport, the engine
// hands the driver the frame, and the driver reduces it. The baseline encodes
// every notification to text and parses it again in the driver's peer.
scenario({
  name: 'stack/turn-replay',
  unit: 'turn',
  description: 'client peer + lease + transport + driver over one captured turn (no engine)',
  defaultBatch: 200,
  async setup() {
    const events = FIXTURE.scoped('SESSION', 'm-bench');
    const scripted = createScriptedChild({
      answer: {
        'session/steer': () => ({ result: { messageId: 'm-bench' } }),
        'session/wait': () => undefined,
      },
    });
    scripted.pid = null;
    const client = new DshSessionClient({
      launch: { bin: 'dsh', args: [], cwd: BENCH_CONFIG.workspace, env: {} },
      handshake: {},
      logger: quietLogger,
      timeouts: { startTimeoutMs: 10_000, controlTimeoutMs: 10_000, releaseTimeoutMs: 10_000, recycleGraceMs: 100 },
      recycleSealedSessions: 1_000_000,
      spawnChild: () => scripted,
    });
    await client.start();
    const host = { modelWorking() {}, text() {}, note() {}, thinking() {}, usage() {}, toolCalled() {}, toolEnded() {},
      settingsChanged() {}, contextCompacted() {}, openVikingLoaded() {}, interactionDeclined() {}, fatal(error) { throw error; }, agentUsage: null };
    const driver = createDshDriver({
      config: BENCH_CONFIG, logger: quietLogger, host,
      timeouts: { startTimeoutMs: 10_000, controlTimeoutMs: 10_000 },
      probe: async () => ({ stdout: '0.3.0-rc.1' }),
    });
    const transport = new DshLeaseTransport(client, null, null);
    transport.onStdout = (chunk, frame) => driver.receive(chunk, frame);
    transport.onExit = () => {};
    transport.structured = true;
    driver.attach({ write: (text, timeoutMs, frame) => transport.write(text, timeoutMs, frame), structured: process.env.BENCH_STRUCTURED_WRITE !== '0' });
    await transport.start(
      () => driver.launch({ dir: '/bench/turn', resume: null, systemPrompt: 'bench policy', authorityToken: 'token-1',
        model: 'bench/model', effort: 'high' }),
      async () => { await driver.connect(); await driver.open(); },
    );
    const sessionId = transport.sessionId;
    const wire = FIXTURE.scoped(sessionId, 'm-bench').map((frame) => `${JSON.stringify(frame)}\n`).join('');
    return { scripted, transport, driver, wire };
  },
  async teardown({ transport }) { await transport.stop().catch(() => {}); },
  async run({ scripted, transport, driver, wire }, ops) {
    for (let index = 0; index < ops; index += 1) {
      // Registered first: the prompt's steer ack and its wait request are both
      // written synchronously before `prompt` returns.
      const waitFrame = scripted.whenRequest('session/wait');
      const ended = new Promise((resolve, reject) => {
        driver.prompt('bench prompt', {
          acknowledged() {},
          ended: (outcome) => (outcome?.error ? reject(outcome.error) : resolve(outcome)),
        });
      });
      scripted.sendRaw(wire);
      scripted.send({ jsonrpc: '2.0', id: (await waitFrame).id, result: {} });
      await ended;
      transport.structured = true;
    }
    return ops;
  },
});

// ----------------------------------------------------------------- worker --

scenario({
  name: 'worker/turn-replay',
  unit: 'turn',
  description: 'DshWorkerPool turn on a reused session: admission, ledger claim, prompt, events, publish',
  defaultBatch: 200,
  async setup() {
    const fake = createFakeLeaseClient({
      answer: (method) => (method === DSH_METHODS.wait ? { pending: true } : null),
    });
    const store = createFakeStore();
    const book = new DshSessionBook({ client: fake.client, store, logger: quietLogger });
    const pool = new DshWorkerPool({ client: fake.client, config: BENCH_CONFIG, book, logger: quietLogger });
    const task = { id: 'bench-task', workdir: BENCH_CONFIG.workspace, native_session: null };
    const startTurn = () => pool.start({
      task, prompt: 'bench prompt', authority: 'token-1', policy: 'bench policy', model: '', effort: '',
    });
    // A warm-up turn opens the session the captured event frames name, so each
    // measured turn is the steady-state one: reuse, claim, prompt, settle.
    let events = [];
    const first = startTurn();
    await fake.client.whenHeld();
    const sessionId = fake.leases.at(-1).sessionId;
    events = FIXTURE.scoped(sessionId, 'm-bench').map((frame) => ({ method: 'session.event', params: frame.params }));
    for (const frame of events) fake.leases.at(-1).notify(frame);
    fake.client.settle(0, {});
    const firstResult = await first.done;
    if (firstResult.error) throw new Error(`worker benchmark warm-up failed: ${firstResult.error}`);
    return { fake, pool, startTurn, events };
  },
  async teardown({ pool }) { await pool.close().catch(() => {}); },
  async run({ fake, startTurn, events }, ops) {
    for (let index = 0; index < ops; index += 1) {
      const turn = startTurn();
      await fake.client.whenHeld();
      for (const frame of events) fake.leases.at(-1).notify(frame);
      fake.client.settle(0, {});
      await turn.done;
    }
    return ops;
  },
});

// ------------------------------------------------------------------ turn --

scenario({
  name: 'turn/reducer',
  unit: 'turn',
  description: 'the captured turn reduced alone: 27 session events into text/usage/terminal verdict',
  defaultBatch: 4_000,
  setup() {
    const events = FIXTURE.sessionEvents;
    return { events };
  },
  run({ events }, ops) {
    for (let index = 0; index < ops; index += 1) {
      const state = dshTurnState({ sessionId: 'bench-session' });
      for (const frame of events) applyDshTurnEvent(state, frame.params);
      dshTurnOutcome(state);
    }
    return ops;
  },
});

// ----------------------------------------------------------------- engine --

scenario({
  name: 'engine/turn',
  unit: 'turn',
  description: 'SessionRuntime submit -> session-ledger prompt -> driver turn -> acceptance, no timers',
  defaultBatch: 4_000,
  async setup() {
    const store = createEngineStore();
    const driver = createSyncDriver();
    const transports = [];
    const runtime = new SessionRuntime(BENCH_CONFIG, store, quietLogger, {
      authorityToken: 'token-1',
      cognitionEpoch: 1,
      onTurnSucceeded() {},
      onTurnFailed() {},
      onTurnAbandoned() {},
      onAvailable() {},
      createTransport: () => {
        const transport = createFakeTransport();
        transports.push(transport);
        return transport;
      },
      startStabilityMs: 1,
    }, () => driver);
    await runtime.start();
    // The first turn carries the catch-up; the steady state after it is what a
    // long-lived session pays per prompt.
    runtime.submit([{ text: 'warm up', seq: 1 }]);
    return { runtime, store, driver, transports, seq: 1 };
  },
  async teardown({ runtime }) { await runtime.stop().catch(() => {}); },
  run({ runtime, store, seq }, ops) {
    let next = seq;
    for (let index = 0; index < ops; index += 1) {
      next += 1;
      runtime.submit([{ text: 'bench prompt', seq: next }]);
    }
    store.activities.length = 0;
    return ops;
  },
});

function createEngineStore() {
  const activities = [];
  const session = { sessionId: null, policyHash: null, runtime: null, epoch: 0, syncedThroughSeq: 0, sessionReady: false };
  return {
    activities,
    cognition: { runtime: 'dsh', epoch: 1, authorityToken: 'token-1' },
    getGlobalSession: () => session,
    publishOwnedSession(owner) {
      session.sessionId = owner.sessionId;
      session.policyHash = owner.policyHash;
      session.runtime = owner.runtime;
      session.epoch = owner.epoch;
      session.syncedThroughSeq = owner.acceptedThroughSeq;
      session.sessionReady = owner.sessionReady;
      return true;
    },
    advanceOwnedSessionAcceptance({ acceptedThroughSeq }) {
      session.syncedThroughSeq = Math.max(session.syncedThroughSeq, acceptedThroughSeq);
      return true;
    },
    markOwnedSessionUnresumable() { return true; },
    getSetting: () => null,
    recordActivity: (activity) => { activities.push(activity); },
    cognitionJournalBeforeInbound: (seq) => (seq === null ? 0 : seq - 1),
    cognitionJournalSeqForInbound: (seq) => seq,
    recentCognitionJournal: () => [],
  };
}

// A driver that finishes a turn synchronously: the engine's bookkeeping is
// what this scenario measures, not a protocol.
function createSyncDriver() {
  return {
    id: 'dsh',
    policyVersion: 'bench-v1',
    launch: () => ({ command: 'bench-cli', args: [], env: {} }),
    attach(io) { this.io = io; },
    receive() {},
    detach() {},
    async connect() { return { version: '0.3.0-rc.1', steer: true }; },
    async open() { return { sessionId: 'bench-session', model: '', effort: '', models: [] }; },
    async resume(sessionId) { return { sessionId, model: '', effort: '', models: [], empty: false }; },
    async applySettings(settings) { return settings; },
    async listModels() { return []; },
    prompt(_body, handle) {
      handle.acknowledged();
      handle.ended({});
    },
    steer() {},
    canSteer: () => true,
    async cancel() {},
  };
}

function createFakeTransport() {
  const transport = {
    onStdout: () => {},
    onExit: () => {},
    running: false,
    starting: false,
    writes: 0,
    async start(_launch, handshake) {
      transport.starting = true;
      try { await handshake(); } finally { transport.starting = false; }
      transport.running = true;
    },
    write() { transport.writes += 1; },
    async stop() { transport.running = false; },
    kill(error) {
      transport.running = false;
      transport.onExit({ code: null, signal: null, error: error ?? null });
    },
  };
  return transport;
}

export const scenarios = scenarioList;
export const scenarioByName = new Map(scenarioList.map((entry) => [entry.name, entry]));
