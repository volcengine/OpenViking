// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// S1 daemon side: OVSA event stream continuity. Covers the lease-level tracker
// (strict baseline, gaps, unannounced jumps, duplicates, pending losses across
// turns), the SessionLease routing/tracker integration, the client's hello
// subscription and OVSA dispatch, the reducer's OVSA payload contract against
// the captured rc.1 turn (and the rc.3 tool-turn shape), and an end-to-end
// fake-dsh round trip where a gap/jump reaches the worker as an `eventsLost`
// failure. No real DSH process is started here.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DshSessionClient, SessionLease } from '../src/dsh-client.mjs';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_DAEMON_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_VERSION,
  DSH_ERROR_CODES, DSH_METHODS, DSH_PROTOCOL,
} from '../src/dsh-contract.mjs';
import {
  DshEventStream, DSH_OVSA_EVENT_TYPES, DSH_OVSA_NOTIFICATIONS, dshEventsLostError,
} from '../src/dsh-event-stream.mjs';
import { applyDshTurnEvent, dshTurnOutcome, dshTurnState } from '../src/dsh-turn.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { classifyRuntimeFailure, isEventStreamLossText } from '../src/notices.mjs';
import { classifyWorkerFailure, refusedSetting } from '../src/worker-settings.mjs';
import { classifyModelError } from '../src/runtime-catalog.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { createDshClientFixture } from './dsh-client-fixture.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures', 'dsh-0.3.0-rc.1-turn.json');

const gapEvent = (fromSeq, toSeq, reason = 'oversized') => ({ kind: 'gap', fromSeq, toSeq, reason });

// ---------------------------------------------------------------------------
// Tracker: strict baseline, continuity, gap and turn attribution
// ---------------------------------------------------------------------------

test('tracker: strict baseline treats a first event above seq 1 as a missing prefix', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  assert.equal(stream.expectedSeq, 1, 'a new lease expects seq 1');
  assert.equal(stream.observeEvent({ seq: 3 }), true, 'the event itself is forwarded for diagnostics');
  assert.equal(stream.expectedSeq, 4);
  assert.deepEqual(stream.pendingLost, [gapEvent(1, 2, 'unannounced')]);
  const error = dshEventsLostError(stream.takeEventsLost());
  assert.equal(error.message, 'dsh event stream gap: seq 1..2');
  assert.deepEqual(error.eventsLost, [gapEvent(1, 2, 'unannounced')]);
  assert.equal(stream.expectedSeq, 4, 'taking the losses does not rewind the stream');
});

test('tracker: a leading gap explains its range and advances the expected seq', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  stream.observeGap({ fromSeq: 1, toSeq: 1, reason: 'translate_failed' });
  assert.equal(stream.expectedSeq, 2);
  assert.equal(stream.observeEvent({ seq: 2 }), true);
  assert.equal(stream.expectedSeq, 3);
  const error = dshEventsLostError(stream.takeEventsLost());
  assert.equal(error.message, 'dsh event stream gap: seq 1..1');
  assert.equal(error.eventsLost[0].reason, 'translate_failed');

  // A leading gap that starts above 1 leaves the prefix unannounced too.
  const second = new DshEventStream({ sessionId: 's2' });
  second.observeGap({ fromSeq: 2, toSeq: 3, reason: 'serialize_failed' });
  assert.equal(second.expectedSeq, 4);
  assert.deepEqual(second.pendingLost, [
    gapEvent(1, 1, 'unannounced'), gapEvent(2, 3, 'serialize_failed'),
  ]);
  assert.equal(dshEventsLostError(second.takeEventsLost()).message,
    'dsh event stream gap: seq 1..3', 'adjacent ranges merge in the message');
});

test('tracker: continuity accepts dense events, records jumps and advances on gaps', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  assert.equal(stream.observeEvent({ seq: 1 }), true);
  assert.equal(stream.observeEvent({ seq: 2 }), true);
  assert.equal(stream.expectedSeq, 3);
  assert.deepEqual(stream.pendingLost, []);

  // Jump: 3..4 are missing; the event itself still reaches the reducer.
  assert.equal(stream.observeEvent({ seq: 5 }), true);
  assert.equal(stream.expectedSeq, 6);
  assert.deepEqual(stream.pendingLost, [gapEvent(3, 4, 'unannounced')]);

  // Regular gap 6..7; next event is 8.
  stream.observeGap({ fromSeq: 6, toSeq: 7, reason: 'oversized' });
  assert.equal(stream.expectedSeq, 8);
  assert.equal(stream.observeEvent({ seq: 8 }), true);
  assert.equal(stream.expectedSeq, 9);
  assert.deepEqual(stream.takeEventsLost(), [
    gapEvent(3, 4, 'unannounced'), gapEvent(6, 7, 'oversized'),
  ]);
  assert.deepEqual(stream.takeEventsLost(), [], 'taking clears the accumulated losses');
});

test('tracker: a gap that starts after expected also covers the unannounced hole before it', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  stream.observeEvent({ seq: 1 }); // expected 2
  stream.observeGap({ fromSeq: 4, toSeq: 5, reason: 'serialize_failed' });
  assert.equal(stream.expectedSeq, 6);
  assert.deepEqual(stream.takeEventsLost(), [
    gapEvent(2, 3, 'unannounced'), gapEvent(4, 5, 'serialize_failed'),
  ]);
  assert.equal(dshEventsLostError([...stream.takeEventsLost()]), null);

  // Overlap: a gap covering already consumed seqs only loses the uncovered tail.
  const overlap = new DshEventStream({ sessionId: 's2' });
  overlap.observeEvent({ seq: 1 });
  overlap.observeEvent({ seq: 2 });
  overlap.observeEvent({ seq: 3 }); // expected 4
  overlap.observeGap({ fromSeq: 2, toSeq: 5, reason: 'oversized' });
  assert.equal(overlap.expectedSeq, 6);
  assert.deepEqual(overlap.takeEventsLost(), [gapEvent(4, 5, 'oversized')]);
});

test('tracker: duplicate and out-of-order events are recorded and withheld from the reducer', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  assert.equal(stream.observeEvent({ seq: 1 }), true);
  assert.equal(stream.observeEvent({ seq: 2 }), true);
  assert.equal(stream.expectedSeq, 3);
  assert.equal(stream.observeEvent({ seq: 2 }), false, 'duplicate withheld');
  assert.equal(stream.observeEvent({ seq: 1 }), false, 'out-of-order withheld');
  assert.equal(stream.observeEvent({ seq: 4 }), true, 'a jump still forwards, expected stays monotone');
  assert.equal(stream.expectedSeq, 5);
  const lost = stream.takeEventsLost();
  assert.deepEqual(lost, [
    { kind: 'out-of-order', seq: 2, expected: 3 },
    { kind: 'out-of-order', seq: 1, expected: 3 },
    gapEvent(3, 3, 'unannounced'),
  ]);
  const error = dshEventsLostError(lost);
  assert.match(error.message, /^dsh event stream gap: seq 3\.\.3; out of order: seq 2 \(expected 3\)$/);

  const onlyDisorder = new DshEventStream({ sessionId: 's2' });
  onlyDisorder.observeEvent({ seq: 3 }); // strict baseline: [1,2] lost, then 3
  onlyDisorder.takeEventsLost();
  onlyDisorder.observeEvent({ seq: 4 });
  assert.equal(onlyDisorder.observeEvent({ seq: 2 }), false);
  assert.equal(dshEventsLostError(onlyDisorder.takeEventsLost()).message,
    'dsh event stream out of order: seq 2 (expected 5)');
});

test('tracker: a late gap is an inconsistency but never moves the stream backwards', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  for (const seq of [1, 2, 3, 4]) stream.observeEvent({ seq });
  assert.equal(stream.expectedSeq, 5);
  stream.observeGap({ fromSeq: 2, toSeq: 3, reason: 'oversized' });
  assert.equal(stream.expectedSeq, 5, 'a stale gap cannot rewind expected');
  assert.deepEqual(stream.takeEventsLost(), [
    { kind: 'out-of-order', seq: 2, expected: 5, reason: 'stale_gap' },
  ]);
  assert.equal(dshEventsLostError([{ kind: 'out-of-order', seq: 2, expected: 5 }]).message,
    'dsh event stream out of order: seq 2 (expected 5)');
});

test('tracker: malformed gaps/events are protocol losses, not crashes', () => {
  for (const bad of [
    { fromSeq: 0, toSeq: 2, reason: 'oversized' },
    { fromSeq: 3, toSeq: 2, reason: 'oversized' },
    { fromSeq: 1.5, toSeq: 2, reason: 'oversized' },
    { fromSeq: '1', toSeq: 2, reason: 'oversized' },
    { reason: 'oversized' },
  ]) {
    const stream = new DshEventStream({ sessionId: 's1' });
    stream.observeGap(bad);
    assert.equal(stream.expectedSeq, 1, 'a malformed gap cannot advance the stream');
    assert.deepEqual(stream.takeEventsLost(), [{ kind: 'gap', fromSeq: 1, toSeq: 1, reason: 'invalid_gap' }]);
    // The next valid event is still accepted against the unchanged expectation.
    assert.equal(stream.observeEvent({ seq: 1 }), true);
  }
  const stream = new DshEventStream({ sessionId: 's1' });
  assert.equal(stream.observeEvent({ seq: null }), false, 'an event without a usable seq is withheld');
  assert.deepEqual(stream.takeEventsLost(), [{ kind: 'gap', fromSeq: 1, toSeq: 1, reason: 'invalid_event' }]);

  // A gap with an unknown reason is still lost data, never a protocol failure.
  const unknown = new DshEventStream({ sessionId: 's1' });
  unknown.observeGap({ fromSeq: 1, toSeq: 1, reason: 'future_reason' });
  assert.equal(unknown.takeEventsLost()[0].reason, 'future_reason');
});

test('tracker: pending losses between turns are adopted by the next turn and fail it once', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  // Nothing is open: a declared gap becomes pending.
  stream.observeGap({ fromSeq: 1, toSeq: 1, reason: 'oversized' });
  assert.equal(stream.inTurn, false);
  assert.deepEqual(stream.eventsLost, [], 'no active turn yet');
  assert.deepEqual(stream.pendingLost, [gapEvent(1, 1, 'oversized')]);

  // The next turn opens: pending losses move into the turn's set.
  assert.deepEqual(stream.noteTurnStart(), [gapEvent(1, 1, 'oversized')]);
  assert.equal(stream.inTurn, true);
  assert.deepEqual(stream.pendingLost, []);
  assert.deepEqual(stream.takeEventsLost(), [gapEvent(1, 1, 'oversized')]);
  assert.equal(stream.inTurn, false, 'taking settles the turn window');

  // A loss after the take is pending for the following turn, not lost.
  stream.observeEvent({ seq: 3 }); // expected was 2 -> [2,2] unannounced, pending
  assert.deepEqual(stream.pendingLost, [gapEvent(2, 2, 'unannounced')]);
  assert.deepEqual(stream.takeEventsLost(), [gapEvent(2, 2, 'unannounced')]);
  assert.deepEqual(stream.takeEventsLost(), [], 'reported once, then cleared');
});

test('tracker: losses during a turn stay with that turn; noteTurnEnd only closes the window', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  stream.noteTurnStart();
  stream.observeGap({ fromSeq: 1, toSeq: 1, reason: 'translate_failed' });
  assert.deepEqual(stream.noteTurnEnd(), [gapEvent(1, 1, 'translate_failed')]);
  assert.equal(stream.inTurn, false);
  stream.observeGap({ fromSeq: 2, toSeq: 2, reason: 'serialize_failed' });
  assert.deepEqual(stream.pendingLost, [gapEvent(2, 2, 'serialize_failed')]);
  assert.deepEqual(stream.takeEventsLost(), [
    gapEvent(1, 1, 'translate_failed'), gapEvent(2, 2, 'serialize_failed'),
  ]);
});

test('tracker: error wording merges ranges ascending and reports duplicates beside missing data', () => {
  const error = dshEventsLostError([
    { kind: 'gap', fromSeq: 9, toSeq: 9, reason: 'oversized' },
    { kind: 'gap', fromSeq: 3, toSeq: 4, reason: 'oversized' },
    { kind: 'gap', fromSeq: 5, toSeq: 5, reason: 'serialize_failed' },
    { kind: 'gap', fromSeq: 4, toSeq: 6, reason: 'translate_failed' },
    { kind: 'out-of-order', seq: 2, expected: 8 },
  ]);
  assert.equal(error.message, 'dsh event stream gap: seq 3..6, 9..9; out of order: seq 2 (expected 8)');
  assert.equal(error.eventsLost.length, 5, 'the raw entries stay available on the error');
  assert.equal(dshEventsLostError([]), null);
  assert.equal(dshEventsLostError([{ kind: 'unknown' }]), null, 'an unrecognized entry alone reports nothing');
});

test('tracker: a listener processing failure marks its seq lost so the turn fails', () => {
  const stream = new DshEventStream({ sessionId: 's1' });
  stream.observeEvent({ seq: 1 });
  stream.recordProcessingFailure(1);
  const error = dshEventsLostError(stream.takeEventsLost());
  assert.equal(error.message, 'dsh event stream gap: seq 1..1');
  assert.equal(error.eventsLost[0].reason, 'processing_failed');
});

// ---------------------------------------------------------------------------
// SessionLease: routing, tracker integration, turn windows
// ---------------------------------------------------------------------------

function fakeLeaseClient() {
  return { logger: quiet };
}

const bindSpec = {
  role: 'router', owner: 'router', policy: 'P', cwd: '/tmp', skillDirs: [], socketPath: '/tmp/a.sock', authority: 't',
};

test('lease: native notifications are ignored; OVSA event/status are routed; gaps are tracker-only', () => {
  const lease = new SessionLease(fakeLeaseClient(), bindSpec, 'sess-1');
  assert.equal(lease.eventStream.expectedSeq, 1, 'the tracker exists at lease construction, before bind/open');
  const seen = [];
  lease.onNotification(frame => seen.push(frame));

  // Native stream: ignored, never advances the tracker and never reaches a reducer.
  lease._notify({ method: 'session.event', params: { sessionId: 'sess-1', event: { type: 'user/message' } } });
  lease._notify({ method: 'session.status', params: { sessionId: 'sess-1', status: 'running' } });
  lease._notify({ method: 'subagent.started', params: { parentSessionId: 'sess-1', childSessionId: 'c' } });
  assert.deepEqual(seen, []);
  assert.equal(lease.eventStream.expectedSeq, 1);

  const event = (seq, type, payload = {}) => ({
    method: DSH_OVSA_NOTIFICATIONS.event,
    params: { sessionId: 'sess-1', seq, sourceSeq: seq, turnId: type === 'user/message' ? null : 1, type, payload },
  });
  // Foreign sessionId is ignored outright.
  lease._notify({
    method: DSH_OVSA_NOTIFICATIONS.event,
    params: { sessionId: 'other', seq: 1, type: 'user/message', payload: { id: 'x' } },
  });
  assert.deepEqual(seen, []);
  // Status is routed but does not take a seq.
  lease._notify({ method: DSH_OVSA_NOTIFICATIONS.status, params: { sessionId: 'sess-1', status: 'running' } });
  assert.equal(seen.at(-1).method, DSH_OVSA_NOTIFICATIONS.status);
  assert.equal(lease.eventStream.expectedSeq, 1);
  // Event 1, a declared gap for 2, then event 3.
  lease._notify(event(1, 'user/message', { id: 'm1' }));
  lease._notify({ method: DSH_OVSA_NOTIFICATIONS.gap, params: { sessionId: 'sess-1', fromSeq: 2, toSeq: 2, reason: 'oversized' } });
  lease._notify(event(3, 'turn/end', { reason: { kind: 'completed' } }));
  assert.deepEqual(seen.map(frame => frame.method), [
    DSH_OVSA_NOTIFICATIONS.status, DSH_OVSA_NOTIFICATIONS.event, DSH_OVSA_NOTIFICATIONS.event,
  ], 'the gap is tracker input and is not delivered to listeners');
  assert.equal(lease.eventStream.expectedSeq, 4);
  // The gap arrived while no turn was open (the lease has no turn state): pending.
  assert.deepEqual(lease.eventStream.pendingLost, [gapEvent(2, 2, 'oversized')]);
  assert.deepEqual(lease.noteTurnStart(), [gapEvent(2, 2, 'oversized')]);
  assert.deepEqual(lease.takeEventsLost(), [gapEvent(2, 2, 'oversized')]);
});

test('lease: duplicate seq is withheld, and a throwing listener marks the event lost', () => {
  const lease = new SessionLease(fakeLeaseClient(), bindSpec, 'sess-1');
  const seen = [];
  lease.onNotification(frame => seen.push(frame.params.seq));
  const frame = (seq) => ({
    method: DSH_OVSA_NOTIFICATIONS.event,
    params: { sessionId: 'sess-1', seq, sourceSeq: seq, turnId: 1, type: 'assistant/message', payload: { text: 'x' } },
  });
  lease.noteTurnStart();
  lease._notify(frame(1));
  lease._notify(frame(1)); // duplicate
  lease._notify(frame(3)); // jump over 2
  assert.deepEqual(seen, [1, 3], 'the duplicate never reached the reducer');
  const lost = lease.takeEventsLost();
  assert.deepEqual(lost, [
    { kind: 'out-of-order', seq: 1, expected: 2 },
    gapEvent(2, 2, 'unannounced'),
  ]);

  // A throwing reducer handler must not silently drop the event's effects.
  const throwing = new SessionLease(fakeLeaseClient(), bindSpec, 'sess-2');
  const received = [];
  throwing.onNotification(() => { throw new Error('reducer failed'); });
  throwing.onNotification(frame => received.push(frame.params.seq));
  throwing.noteTurnStart();
  throwing._notify({
    method: DSH_OVSA_NOTIFICATIONS.event,
    params: { sessionId: 'sess-2', seq: 1, sourceSeq: 1, turnId: 1, type: 'assistant/message', payload: { text: 'x' } },
  });
  assert.deepEqual(received, [1], 'other listeners still receive the event');
  assert.deepEqual(throwing.takeEventsLost(), [gapEvent(1, 1, 'processing_failed')]);
});

// ---------------------------------------------------------------------------
// Client: hello subscription, capability gate, OVSA dispatch
// ---------------------------------------------------------------------------

function scriptedChild(hello) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  let buffer = '';
  child.stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      child.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id: frame.id,
        result: frame.method === DSH_METHODS.hello ? hello : {},
      })}\n`);
      if (frame.method === DSH_METHODS.shutdown) queueMicrotask(() => child.kill());
    }
  });
  return child;
}

function hello(over = {}) {
  return {
    bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION, protocol: DSH_PROTOCOL,
    methods: [...DSH_BRIDGE_DAEMON_METHODS],
    capabilities: { events: [...DSH_OVSA_EVENT_TYPES], rawEvents: false },
    ...over,
  };
}

test('client: a subscribed hello must advertise all five OVSA events, fail-fast otherwise', async () => {
  const requests = [];
  const clientFor = (helloValue) => {
    const child = scriptedChild(helloValue);
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        try { requests.push(JSON.parse(line)); } catch { /* partial */ }
      }
    });
    return new DshSessionClient({
      launch: { bin: 'dsh', args: [], cwd: process.cwd(), env: {} },
      spawnChild: () => child,
      timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 500 },
    });
  };

  // Missing capability object, empty list, and a partial list all fail before
  // initialize: the daemon must not run blind on a bridge that cannot emit.
  for (const missing of [
    { capabilities: undefined },
    { capabilities: { events: [] } },
    { capabilities: { events: ['user/message', 'assistant/message'] } },
  ]) {
    const client = clientFor(hello(missing));
    await assert.rejects(() => client.start(), (error) => {
      assert.equal(error.code, DSH_ERROR_CODES.protocolUnsupported);
      assert.match(error.message, /required OVSA events/);
      assert.match(error.message, /capabilities\.events|got:/);
      return true;
    });
    await client.stop().catch(() => {});
  }

  // The daemon client's hello carries the subscription bit.
  const ok = clientFor(hello());
  await ok.start();
  assert.deepEqual(ok.eventCapabilities, [...DSH_OVSA_EVENT_TYPES]);
  const helloRequest = requests.find(frame => frame.method === DSH_METHODS.hello);
  assert.deepEqual(helloRequest.params, { capabilities: { events: true } });
  await ok.stop();

  // The control client does not subscribe: `{}` hello and an empty capability
  // list are accepted, because control only validates/selects models.
  const control = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: process.cwd(), env: {} },
    initialize: false,
    helloMethods: DSH_BRIDGE_CLI_METHODS,
    spawnChild: () => scriptedChild(hello({
      methods: [...DSH_BRIDGE_CLI_METHODS], capabilities: { events: [], rawEvents: false },
    })),
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 500 },
  });
  await control.start();
  assert.deepEqual(control.eventCapabilities, []);
  await control.stop();
});

test('client: _dispatch routes only OVSA notifications, never native ones', () => {
  const client = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: '/tmp', env: {} },
    initialize: false,
  });
  const seen = [];
  client.leases.set('sess-1', { _notify: frame => seen.push(frame) });
  const dispatch = frame => client._dispatch(frame);

  dispatch({ jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.event, params: { sessionId: 'sess-1', seq: 1 } });
  dispatch({ jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.status, params: { sessionId: 'sess-1', status: 'running' } });
  dispatch({ jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.gap, params: { sessionId: 'sess-1', fromSeq: 2, toSeq: 2 } });
  // S1 ignores the native stream and anything unknown; no lease lookup/notify.
  dispatch({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 'sess-1', event: {} } });
  dispatch({ jsonrpc: '2.0', method: 'session.status', params: { sessionId: 'sess-1', status: 'running' } });
  dispatch({ jsonrpc: '2.0', method: 'subagent.started', params: { parentSessionId: 'sess-1' } });
  dispatch({ jsonrpc: '2.0', method: DSH_OVSA_NOTIFICATIONS.event, params: { sessionId: 'missing', seq: 1 } });
  assert.deepEqual(seen.map(frame => frame.method), [
    DSH_OVSA_NOTIFICATIONS.event, DSH_OVSA_NOTIFICATIONS.status, DSH_OVSA_NOTIFICATIONS.gap,
  ]);
});

test('client: a resumed lease carries the tracker under the resumed session id', () => {
  const client = new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: '/tmp', env: {} },
    initialize: false,
  });
  client.state = 'running';
  const lease = new SessionLease(client, bindSpec, 'temporary');
  client.leases.set('temporary', lease);
  client._rekey(lease, 'persisted');
  assert.equal(lease.sessionId, 'persisted');
  assert.equal(lease.eventStream.sessionId, 'persisted');
  assert.equal(client.leases.get('persisted'), lease);
  assert.equal(client.leases.has('temporary'), false);
});

// ---------------------------------------------------------------------------
// Reducer against OVSA payloads derived from the captured turns
// ---------------------------------------------------------------------------

const TRANSLATE = new Set(DSH_OVSA_EVENT_TYPES);

// Map the captured native events to the OVSA frames the wire layer sends. The
// helper is test-only; dsh-session-wire.test.mjs owns the real mapping.
function ovsaFromCaptured(turn, { sessionId, startSeq }) {
  let seq = startSeq;
  const out = [];
  for (const entry of turn) {
    if (entry.dir !== 'dsh->daemon' || entry.method !== 'session.event') continue;
    const event = entry.frame.params.event;
    if (!TRANSLATE.has(event.type)) continue;
    out.push({
      sessionId,
      seq: seq++,
      sourceSeq: event.seq,
      turnId: event.type === 'user/message' ? null : (event.data?.turn ?? null),
      type: event.type,
      payload: ovsaPayload(event.type, event.data ?? {}),
    });
  }
  return out;
}

test('reducer: rc.1 captured turns, consumed as dense OVSA events, keep the proven outcome', () => {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const sessionId = 'captured-session';
  const prompt = ovsaFromCaptured(fixture.turns.prompt, { sessionId, startSeq: 1 });
  const steer = ovsaFromCaptured(fixture.turns.steer, { sessionId, startSeq: 1 + prompt.length });
  assert.deepEqual(prompt.map(event => event.sourceSeq), [9, 10, 11, 12, 16, 18]);
  assert.deepEqual(steer.map(event => event.sourceSeq), [23, 24, 26]);
  assert.deepEqual([...prompt, ...steer].map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(prompt[0].turnId, null, 'user/message carries no turnId');
  assert.equal(prompt.at(-1).turnId, 1);

  // The lease tracker accepts the whole dense stream and cross-turn continuity.
  const stream = new DshEventStream({ sessionId });
  for (const event of prompt) assert.equal(stream.observeEvent(event), true);
  assert.equal(stream.expectedSeq, 7);
  for (const event of steer) assert.equal(stream.observeEvent(event), true);
  assert.equal(stream.expectedSeq, 10);
  assert.deepEqual(stream.takeEventsLost(), []);

  const promptState = dshTurnState({ sessionId });
  for (const event of prompt) applyDshTurnEvent(promptState, event);
  const promptOutcome = dshTurnOutcome(promptState);
  assert.equal(promptOutcome.text, 'Hello! Nice to meet you.');
  assert.deepEqual(promptOutcome.usage, { inputTokens: 128, outputTokens: 9, reasoningTokens: 0 });
  assert.equal(Object.hasOwn(promptOutcome.usage, 'cachedInputTokens'), false);
  assert.equal(promptOutcome.error, null);
  assert.equal(promptOutcome.terminal.kind, 'completed');
  assert.equal(promptState.seen.has('ad45f9c3-6c83-4d72-9cde-f282aca626b8'), true,
    'the user message id is the accepted-input consumption proof');

  const steerState = dshTurnState({ sessionId });
  for (const event of steer) applyDshTurnEvent(steerState, event);
  const steerOutcome = dshTurnOutcome(steerState);
  assert.equal(steerOutcome.text, 'Goodbye! See you next time.');
  assert.deepEqual(steerOutcome.usage, { inputTokens: 128, outputTokens: 9, reasoningTokens: 0 });
  assert.equal(steerOutcome.error, null);
  assert.equal(steerOutcome.terminal.kind, 'completed');
});

test('reducer: the rc.3 tool-turn OVSA shape carries mcp tool calls, results and summed usage', () => {
  const sessionId = 'captured-tool-session';
  const sourceSeqs = [11, 12, 13, 14, 15, 19, 20, 21, 24, 26];
  const events = [
    ...['u11', 'u12', 'u13', 'u14', 'u15'].map((id, index) => ({
      sessionId, seq: index + 1, sourceSeq: sourceSeqs[index], turnId: null,
      type: 'user/message', payload: { id },
    })),
    {
      sessionId, seq: 6, sourceSeq: 19, turnId: 1, type: 'assistant/message',
      payload: { text: '', reasoning: '', usage: { inputTokens: 7, outputTokens: 5 } },
    },
    {
      sessionId, seq: 7, sourceSeq: 20, turnId: 1, type: 'tool/call',
      payload: { id: 'call-1', name: 'mcp__personal_agent__task_report', input: {} },
    },
    {
      sessionId, seq: 8, sourceSeq: 21, turnId: 1, type: 'tool/result',
      payload: { id: 'call-1', failed: false, output: 'tool task_report ok (authority=capture-authority-1)' },
    },
    {
      sessionId, seq: 9, sourceSeq: 24, turnId: 1, type: 'assistant/message',
      payload: { text: 'done', reasoning: '', usage: { inputTokens: 7, outputTokens: 5 } },
    },
    {
      sessionId, seq: 10, sourceSeq: 26, turnId: 1, type: 'turn/end',
      payload: { reason: { kind: 'completed' } },
    },
  ];
  assert.deepEqual(events.map(event => event.sourceSeq), sourceSeqs);

  const stream = new DshEventStream({ sessionId });
  for (const event of events) assert.equal(stream.observeEvent(event), true);
  assert.equal(stream.expectedSeq, 11);
  assert.deepEqual(stream.takeEventsLost(), []);

  const state = dshTurnState({ sessionId });
  const effects = events.flatMap(event => applyDshTurnEvent(state, event));
  const usage1 = effects.filter(effect => effect.type === 'usage')[0];
  assert.equal(usage1.usage.inputTokens, 7);
  const call = effects.find(effect => effect.type === 'tool-call');
  assert.deepEqual(call, {
    type: 'tool-call', id: 'call-1', name: 'task_report', server: 'personal_agent', input: {},
  });
  const result = effects.find(effect => effect.type === 'tool-result');
  assert.deepEqual(result, {
    type: 'tool-result', id: 'call-1', failed: false,
    output: 'tool task_report ok (authority=capture-authority-1)',
  });
  const outcome = dshTurnOutcome(state);
  assert.equal(outcome.text, 'done');
  assert.deepEqual(outcome.usage, { inputTokens: 14, outputTokens: 10, reasoningTokens: 0 });
  assert.equal(outcome.error, null);
  assert.equal(outcome.terminal.kind, 'completed');
});

// ---------------------------------------------------------------------------
// End-to-end over fake-dsh: gap and unannounced jump reach the worker as errors
// ---------------------------------------------------------------------------

async function runFakeWorkerGap(t, env) {
  const fixture = createDshClientFixture(t, { env });
  await fixture.client.start();
  const config = {
    dataDir: fixture.dataDir,
    workspace: fixture.workspace,
    actionSocketPath: localSocketPath(path.join(fixture.dataDir, 'actions')),
    actionMcpPath: '/fake/mcp.mjs',
    agentName: 'Vika',
    profile: 'test-profile',
    dshSkillRoots: [],
  };
  const executor = new WorkerExecutor({ config, dshClient: fixture.client });
  t.after(() => executor.close());
  const task = {
    id: 't1', runtime: 'dsh', session_id: '6d0f2a51-0000-4000-8000-000000000001',
    native_session: null, workdir: path.join(fixture.workspace, 'tasks', 't1'), turns: 1,
  };
  return executor.start({ task, prompt: 'do the work', authority: 'tok' }).done;
}

test('gap wording is neither recoverable nor a model failure (no fallback/retry)', () => {
  // Every seq that collides with a number a failure classifier reads as an
  // HTTP status, quota code or provider code (402 quota, 429/5xx transient,
  // 3003/3083 gateway). The raw seq is embedded in the gap text by contract,
  // so classification must key on the gap prefix, never on those digits.
  const messages = [
    'dsh event stream gap: seq 2..2',
    'dsh event stream out of order: seq 2 (expected 3)',
    'dsh event stream gap: seq 2..402',
    'dsh event stream gap: seq 402..402',
    'dsh event stream gap: seq 2..429',
    'dsh event stream gap: seq 429..429',
    'dsh event stream gap: seq 2..500',
    'dsh event stream gap: seq 500..500',
    'dsh event stream gap: seq 498..503',
    'dsh event stream gap: seq 2..599',
    'dsh event stream gap: seq 599..599',
    'dsh event stream gap: seq 2..3003',
    'dsh event stream gap: seq 3003..3003',
    'dsh event stream gap: seq 2..3083',
    'dsh event stream gap: seq 3083..3083',
    'dsh event stream out of order: seq 402 (expected 403)',
    'dsh event stream out of order: seq 429 (expected 430)',
    'dsh event stream out of order: seq 500 (expected 499)',
    'dsh event stream out of order: seq 599 (expected 598)',
    'dsh event stream out of order: seq 3003 (expected 3004)',
    'dsh event stream out of order: seq 3083 (expected 3084)',
    'dsh event stream gap: seq 2..402; out of order: seq 429 (expected 403)',
  ];
  for (const message of messages) {
    assert.equal(isEventStreamLossText(message), true, message);
    assert.equal(isEventStreamLossText(new Error(message)), true, `Error object: ${message}`);
    const failure = classifyRuntimeFailure(new Error(message));
    assert.equal(failure.blocked, false, message);
    assert.equal(failure.recoverable, false, `${message} must not trigger a model fallback`);
    assert.deepEqual(classifyRuntimeFailure(message), { blocked: false, recoverable: false }, message);
    assert.deepEqual(classifyWorkerFailure(message), { exhausted: false, recoverable: false }, message);
    assert.deepEqual(classifyWorkerFailure(new Error(message)), { exhausted: false, recoverable: false }, `Error: ${message}`);
    const modelError = classifyModelError(new Error(message));
    assert.equal(modelError.kind, null, message);
    assert.equal(modelError.retryable, false, message);
    assert.equal(refusedSetting(message, { model: 'dsh', effort: 'seq' }), null, message);
    assert.equal(refusedSetting(new Error(message), { model: 'dsh', effort: 'seq' }), null, `Error: ${message}`);
  }
});

test('the gap-prefix predicate and classification exemptions leave ordinary failures alone', () => {
  // Not a gap message: the predicate must not match (and the classifier must
  // keep reading status/quota digits for real provider failures).
  for (const message of [
    'HTTP 429 rate limited',
    'exit 1: 402 Insufficient Balance',
    'upstream returned 3003',
    'upstream returned 3083',
    'rate limited, retry after 429',
    'a dsh event stream gap: seq 2..402 is quoted inside another error',
  ]) {
    assert.equal(isEventStreamLossText(message), false, message);
  }
  assert.deepEqual(classifyRuntimeFailure(new Error('HTTP 429 rate limited')),
    { blocked: false, recoverable: true });
  assert.deepEqual(classifyRuntimeFailure(new Error('upstream returned 3003')),
    { blocked: false, recoverable: true });
  assert.deepEqual(classifyRuntimeFailure(new Error('upstream returned 3083')),
    { blocked: false, recoverable: true });
  assert.deepEqual(classifyWorkerFailure('exit 1: 402 Insufficient Balance'),
    { exhausted: true, recoverable: true });
  assert.deepEqual(classifyWorkerFailure('HTTP 429 rate limited'),
    { exhausted: false, recoverable: true });
  assert.deepEqual(classifyWorkerFailure('upstream returned 3003'),
    { exhausted: false, recoverable: true });
  // A normal model refusal is still a model refusal.
  assert.equal(refusedSetting(
    "There's an issue with the selected model (claude-opus-9). It may not exist or you may not have access to it.",
    { model: 'claude-opus-9' },
  ), 'model');
});

test('fake-dsh: a declared gap fails the worker turn as a non-transient eventsLost error', async (t) => {
  const result = await runFakeWorkerGap(t, { FAKE_DSH_GAP_ONCE: 'translate_failed' });
  assert.equal(result.error, 'dsh event stream gap: seq 2..2');
  assert.equal(result.eventsLost, true);
  assert.equal(result.transient, false, 'a gap is not retried automatically');
  assert.equal(result.failure, undefined, 'a gap is not a model failure');
  assert.equal(result.truncated, false);
  assert.deepEqual(result.eventsLostRanges, [
    { kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'translate_failed' },
  ]);
});

test('fake-dsh: an unannounced jump is detected without a gap notification', async (t) => {
  const result = await runFakeWorkerGap(t, { FAKE_DSH_SKIP_ASSISTANT_ONCE: '1' });
  assert.equal(result.error, 'dsh event stream gap: seq 2..2');
  assert.equal(result.eventsLost, true);
  assert.equal(result.transient, false);
  assert.deepEqual(result.eventsLostRanges, [
    { kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'unannounced' },
  ]);
});
