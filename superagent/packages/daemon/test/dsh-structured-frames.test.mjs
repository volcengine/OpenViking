// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The two ways a frame reaches the adapter: as the text a pipe carried (the
// peer parses it) and as the value a shared client already parsed (the peer
// routes it). Both routes must behave exactly alike, including across chunk
// boundaries, multi-byte characters, the frame-size bound, timeouts and close.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JsonRpcPeer, NO_TRACE } from '../src/runtime/jsonrpc-peer.mjs';
import { DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const ndjson = (frame) => `${JSON.stringify(frame)}\n`;

function collector() {
  const frames = [];
  const messages = [];
  return {
    frames, messages,
    onFrame: frame => frames.push(frame),
    onMessage: frame => messages.push(frame),
  };
}

function makePeer(options = {}) {
  const seen = collector();
  const writes = [];
  const peer = new JsonRpcPeer({
    write: (text, timeoutMs, frame) => writes.push({ text, timeoutMs, frame }),
    label: 'test',
    logger: quiet,
    defaultTimeoutMs: 2_000,
    onFrame: seen.onFrame,
    onMessage: seen.onMessage,
    ...options,
  });
  return { peer, writes, ...seen };
}

// ------------------------------------------------------------------ routing --

test('a structured frame routes exactly like its text: onFrame, reply settle, notification', async () => {
  const text = makePeer();
  const value = makePeer();
  const request = { jsonrpc: '2.0', id: 'rpc-1', method: 'question', params: { q: 1 } };
  const notification = { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's-1', n: 1 } };
  const pendingText = text.peer.request('question', { q: 1 });
  const pendingValue = value.peer.request('question', { q: 1 });
  const reply = { jsonrpc: '2.0', id: 'rpc-1', result: { ok: true } };

  text.peer.read(ndjson(reply));
  value.peer.accept(reply);
  assert.deepEqual(await pendingText, { ok: true });
  assert.deepEqual(await pendingValue, { ok: true });
  assert.deepEqual(text.frames, value.frames);
  assert.deepEqual(text.messages, value.messages);

  text.peer.read(ndjson(notification));
  value.peer.accept(notification);
  assert.deepEqual(text.frames, value.frames);
  assert.deepEqual(text.messages, value.messages);
});

test('a structured frame is traced with the same JSON text the text path records', async () => {
  const traced = [];
  const text = makePeer({ trace: (dir, frame) => traced.push([dir, frame]) });
  const value = makePeer({ trace: (dir, frame) => traced.push([dir, frame]) });
  const notification = { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's-1', text: 'héllo' } };

  text.peer.read(ndjson(notification));
  value.peer.accept(notification);
  assert.deepEqual(traced[0], ['in', JSON.stringify(notification)]);
  assert.deepEqual(traced[1], ['in', JSON.stringify(notification)]);
  // The trace is text, never the value: the file it writes is line-oriented.
  assert.equal(typeof traced[0][1], 'string');
});

test('no trace callback means a structured frame is not serialized for tracing', async () => {
  const { peer, messages } = makePeer();
  assert.equal(peer.traces, false);
  const explicit = makePeer({ trace: NO_TRACE });
  assert.equal(explicit.peer.traces, false);
  // Routing still works without a trace.
  const notification = { jsonrpc: '2.0', method: 'session.event', params: {} };
  peer.accept(notification);
  explicit.peer.accept(notification);
  assert.deepEqual(messages, [notification]);
  assert.deepEqual(explicit.messages, [notification]);
});

test('a structured frame carries its producer size bound; read() still enforces its own', () => {
  // The documented contract: `accept()` takes a value the shared client's peer
  // already bounded against the same maxFrameBytes, so it does not re-encode
  // the value to measure it. A text chunk is still bounded by this peer.
  const frame = { jsonrpc: '2.0', method: 'session.event', params: { blob: 'x'.repeat(200) } };
  const structured = makePeer({ maxFrameBytes: 64 });
  structured.peer.accept(frame);
  assert.deepEqual(structured.messages, [frame]);

  const overflow = [];
  const text = makePeer({ maxFrameBytes: 64, onOverflow: error => overflow.push(error) });
  text.peer.read(ndjson(frame));
  assert.equal(text.messages.length, 0);
  assert.equal(overflow.length, 1);
});

// -------------------------------------------------------------- text path ---

test('text path: a line split across chunks, mid multi-byte character, is one frame', () => {
  const { peer, messages } = makePeer();
  const frame = { jsonrpc: '2.0', method: 'session.event', params: { text: '第一界héllo' } };
  const line = ndjson(frame);
  const bytes = Buffer.from(line, 'utf8');
  // One byte per chunk: every UTF-8 character is split somewhere.
  for (const byte of bytes) peer.read(Buffer.from([byte]));
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], frame);
});

test('text path: a string chunk cut inside a surrogate pair is not charged 3+3 bytes', () => {
  // A caller slicing a decoded string can split a 4-byte character in half.
  // Each lone half encodes to 3 bytes, so counting them as they arrive would
  // report an overflow for a frame that is exactly at the bound.
  const frame = { jsonrpc: '2.0', method: 'session.event', params: { text: '😀' } };
  const line = ndjson(frame);
  // The bound is on the frame's bytes, without the newline that ends it.
  const bytes = Buffer.byteLength(line, 'utf8') - 1;
  const cut = line.indexOf('😀') + 1; // between the high and the low surrogate
  const chunks = [line.slice(0, cut), line.slice(cut)];

  const overflow = [];
  const exact = makePeer({ maxFrameBytes: bytes, onOverflow: error => overflow.push(error) });
  for (const chunk of chunks) exact.peer.read(chunk);
  assert.equal(overflow.length, 0);
  assert.deepEqual(exact.messages, [frame]);

  // One byte under the true size is a genuine overflow, so the bound still bites.
  const tight = [];
  const tightPeer = makePeer({ maxFrameBytes: bytes - 1, onOverflow: error => tight.push(error) });
  for (const chunk of chunks) tightPeer.peer.read(chunk);
  assert.equal(tightPeer.messages.length, 0);
  assert.equal(tight.length, 1);
});

test('text path: an empty LF line is skipped, CRLF keeps the frame readable', () => {
  const { peer, messages } = makePeer();
  peer.read('\n{"jsonrpc":"2.0","method":"a","params":{}}\n');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'a');
  peer.read('\r\n');
  assert.equal(messages.length, 1);
  peer.read('{"jsonrpc":"2.0","method":"b","params":{}}\r\n');
  assert.equal(messages.length, 2);
  assert.equal(messages[1].method, 'b');
});

test('text path: a frame that outgrows the bound is reported once, then reading goes on', () => {
  const overflow = [];
  const { peer, messages } = makePeer({ maxFrameBytes: 64, onOverflow: error => overflow.push(error) });
  peer.read(`{"jsonrpc":"2.0","method":"big","params":{"x":"${'x'.repeat(80)}"}}\n`);
  assert.equal(overflow.length, 1);
  assert.match(overflow[0].message, /exceeded local limit/);
  assert.equal(messages.length, 0);
  peer.read('{"jsonrpc":"2.0","method":"small","params":{}}\n');
  assert.equal(messages.length, 1);
});

test('text path: exactly the byte bound is accepted, one byte over is not', () => {
  const limit = 128;
  const accepted = makePeer({ maxFrameBytes: limit });
  // Pad to exactly the bound with an ASCII frame.
  const frame = { jsonrpc: '2.0', method: 'm', params: { x: '' } };
  frame.params.x = 'x'.repeat(limit - JSON.stringify(frame).length);
  assert.equal(JSON.stringify(frame).length, limit);
  accepted.peer.read(ndjson(frame));
  assert.equal(accepted.messages.length, 1);

  const rejected = makePeer({ maxFrameBytes: limit });
  frame.params.x += 'x';
  rejected.peer.read(ndjson(frame));
  assert.equal(rejected.messages.length, 0);
});

test('text path: a multi-byte frame inside the bound stays readable across chunks', () => {
  const { peer, messages } = makePeer();
  const frame = { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', text: '界'.repeat(10_000) } };
  const line = ndjson(frame);
  for (let offset = 0; offset < line.length; offset += 997) peer.read(line.slice(offset, offset + 997));
  assert.deepEqual(messages, [frame]);
});

// --------------------------------------------------------- timeouts/close ---

test('a structured frame settles a request; a timeout and a close still fail it', async () => {
  const { peer } = makePeer({ defaultTimeoutMs: 20 });
  await assert.rejects(peer.request('never', {}), (error) => error.rpcTimeout === true);

  const pending = peer.request('never-again', {});
  const error = Object.assign(new Error('process gone'), { code: 'DSH_CONNECTION_LOST' });
  peer.close(error);
  await assert.rejects(pending, (rejected) => rejected === error);
  // A late structured frame for the closed peer settles nothing and throws nothing.
  peer.accept({ jsonrpc: '2.0', id: 'rpc-1', result: {} });
});

test('a structured commit of a reply is delivered before the frames behind it in the chunk', async () => {
  const order = [];
  const peer = new JsonRpcPeer({
    write: () => {}, label: 'test', logger: quiet,
    onFrame: (frame) => order.push(frame.method ?? `reply:${frame.id}`),
    onMessage: () => {},
  });
  const pending = peer.request('question', {});
  peer.accept({ jsonrpc: '2.0', id: 'rpc-1', result: { ok: true } });
  peer.accept({ jsonrpc: '2.0', method: 'behind', params: {} });
  // onFrame runs synchronously; the reply's settle is a microtask behind it.
  assert.deepEqual(order, ['reply:rpc-1', 'behind']);
  await pending;
});

// -------------------------------------------------------------- write seam ---

test('write receives the frame value beside its text, for requests and notifications', () => {
  const { peer, writes } = makePeer();
  peer.notify('note', { n: 1 });
  assert.equal(writes.length, 1);
  const { text, frame: notification } = writes[0];
  assert.deepEqual(JSON.parse(text), notification);
  peer.request('question', { q: 2 });
  const { frame: request } = writes[1];
  assert.equal(request.method, 'question');
  assert.deepEqual(request.params, { q: 2 });
});

test('structured write skips the text encode and hands the value over', () => {
  const structured = makePeer({ structuredWrite: true });
  structured.peer.notify('note', { n: 1 });
  structured.peer.request('question', { q: 2 });
  for (const { text, frame } of structured.writes) {
    assert.equal(text, '');
    assert.equal(typeof frame, 'object');
  }
  assert.equal(structured.writes[0].frame.method, 'note');
  assert.equal(structured.writes[1].frame.method, 'question');
});

// --------------------------------------------------- lease transport seam ---

function fakeLeaseClient() {
  const calls = [];
  const notifications = new Set();
  const client = {
    logger: quiet,
    running: true,
    starting: false,
    stateName: 'running',
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100, recycleGraceMs: 10 },
    onConnectionLost() { return () => {}; },
    lease(spec) {
      return {
        spec,
        sessionId: 'lease-1',
        state: 'new',
        request(method, params = {}, timeoutMs) {
          calls.push({ method, params, timeoutMs });
          if (method === 'session/wait') return Promise.resolve({ waited: true });
          if (method === 'session/fail') {
            return Promise.reject(Object.assign(new Error('the lease refused it'), { code: -32001, data: { why: 'refused' } }));
          }
          return Promise.resolve({ method });
        },
        onNotification(fn) { notifications.add(fn); return () => notifications.delete(fn); },
        async open() { return { sessionId: 'lease-1' }; },
        async resume() { return { sessionId: 'lease-1' }; },
        async release() {},
        setAuthority() { return Promise.resolve(); },
      };
    },
  };
  return { client, calls, notify: frame => { for (const fn of notifications) fn(frame); } };
}

async function transportFixture(options = {}) {
  const fake = fakeLeaseClient();
  const transport = new DshLeaseTransport(fake.client, null, null);
  const out = [];
  transport.onStdout = (text, frame) => out.push({ text, frame });
  transport.onExit = () => {};
  if (options.structured) transport.structured = true;
  await transport.start(
    () => ({ lease: { spec: { cwd: '/tmp', policy: 'bench', authorityToken: 'token' }, resumeSessionId: null } }),
    async () => {},
  );
  return { fake, transport, out };
}

test('transport write: a structured frame skips parsing the text, a text frame still parses', async () => {
  const { fake, transport } = await transportFixture();
  const frame = { jsonrpc: '2.0', id: 'rpc-9', method: 'session/wait', params: { sessionId: 'lease-1' } };
  transport.write('not json at all', 1_000, frame);
  assert.deepEqual(fake.calls.at(-1), { method: 'session/wait', params: { sessionId: 'lease-1' }, timeoutMs: 1_000 });
  await new Promise(resolve => setImmediate(resolve));
  const blank = await transportFixture();
  assert.throws(() => blank.transport.write('not json at all', 1_000), /malformed frame/);
  assert.throws(() => transport.write('not json at all', 1_000), /malformed frame/);
  await transport.stop();
  await blank.transport.stop();
});

test('transport emits a structured frame with empty text, and text beside it otherwise', async () => {
  const structured = await transportFixture({ structured: true });
  structured.fake.notify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 'lease-1', n: 1 } });
  assert.equal(structured.out.length, 1);
  assert.equal(structured.out[0].text, '');
  assert.equal(structured.out[0].frame.method, 'session.event');

  const text = await transportFixture();
  text.fake.notify({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 'lease-1', n: 1 } });
  assert.equal(text.out.length, 1);
  assert.equal(typeof text.out[0].text, 'string');
  assert.deepEqual(JSON.parse(text.out[0].text), text.out[0].frame);

  await structured.transport.stop();
  await text.transport.stop();
});

test('transport replies reach the seam as structured frames too', async () => {
  const { fake, transport, out } = await transportFixture({ structured: true });
  const frame = { jsonrpc: '2.0', id: 'rpc-3', method: 'session/wait', params: { sessionId: 'lease-1' } };
  transport.write('', 1_000, frame);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(out.length, 1);
  assert.equal(out[0].frame.id, 'rpc-3');
  assert.deepEqual(out[0].frame.result, { waited: true });
  assert.equal(fake.calls.at(-1).method, 'session/wait');
  await transport.stop();
});

test('transport failures reach the seam as structured frames too', async () => {
  const { transport, out } = await transportFixture({ structured: true });
  const frame = { jsonrpc: '2.0', id: 'rpc-4', method: 'session/fail', params: { sessionId: 'lease-1' } };
  transport.write('', 1_000, frame);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(out.length, 1);
  // The structured seam carries the failure as a frame, not as encoded text.
  assert.equal(out[0].text, '');
  assert.deepEqual(out[0].frame, {
    jsonrpc: '2.0',
    id: 'rpc-4',
    error: { code: -32001, message: 'the lease refused it', data: { why: 'refused' } },
  });
  await transport.stop();
});

// ------------------------------------------------------------ large frames ---

// Read one frame of `sizeBytes` in 4 KiB chunks, exactly as a pipe delivers it,
// and time the whole splitter. The frame must still be delivered exactly once.
function timedFrame(sizeBytes) {
  const { peer, messages } = makePeer({ maxFrameBytes: 16_000_000 });
  const payload = 'x'.repeat(sizeBytes);
  const line = ndjson({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', data: { blob: payload } } });
  const started = process.hrtime.bigint();
  for (let offset = 0; offset < line.length; offset += 4 * 1024) {
    peer.read(line.slice(offset, offset + 4 * 1024));
  }
  const ns = Number(process.hrtime.bigint() - started);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].params.data.blob.length, payload.length);
  return { ns, bytes: Buffer.byteLength(line, 'utf8') };
}

function bestOf(rounds, run) {
  let best = null;
  for (let round = 0; round < rounds; round += 1) {
    const result = run();
    if (!best || result.ns < best.ns) best = result;
  }
  return best;
}

test('one large frame arriving in many chunks is delivered once, at linear cost', () => {
  // Regression guard for the splitter this replaced: it re-encoded the growing
  // line on every chunk, so 2 MiB in 4 KiB chunks took ~0.6 s (and 4 MiB
  // ~2.4 s). Asserting a wall-clock bound alone would depend on the machine, so
  // the guard is the time per byte at twice the size: a linear splitter keeps
  // it flat (measured ~1.0x), the quadratic one roughly doubles it (~2.2x).
  const small = bestOf(2, () => timedFrame(2 * 1024 * 1024));
  const large = bestOf(2, () => timedFrame(4 * 1024 * 1024));
  const ratio = (large.ns / large.bytes) / (small.ns / small.bytes);
  assert.ok(ratio < 1.6,
    `ns/byte grew ${ratio.toFixed(2)}x when the frame doubled `
    + `(${(small.ns / 1e6).toFixed(1)}ms for ${small.bytes}B -> ${(large.ns / 1e6).toFixed(1)}ms for ${large.bytes}B)`);
  // A constant-factor catastrophe stays visible even when it is linear enough
  // not to move the ratio: 4 MiB is tens of milliseconds when linear, seconds
  // when each chunk pays for every earlier one.
  assert.ok(large.ns < 1_500_000_000, `4 MiB frame took ${(large.ns / 1e6).toFixed(1)}ms`);
});
