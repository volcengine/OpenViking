// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JsonRpcPeer } from '../src/runtime/jsonrpc-peer.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

// A peer writing into an array, as a process's stdin would receive it. Each
// write keeps the deadline the request asked for, which a transport reissuing
// the frame (a shared client) has to honour.
function newPeer(options = {}) {
  const writes = [];
  const deadlines = [];
  const peer = new JsonRpcPeer({
    write: (text, timeoutMs) => { writes.push(text); deadlines.push(timeoutMs); },
    label: 'thing', logger: quietLogger, ...options,
  });
  return { peer, writes, deadlines };
}

const framed = (message) => {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

describe('JsonRpcPeer', () => {
  it('pairs replies with requests on nd-JSON, across split chunks, and routes the process\'s own messages', async () => {
    const inbound = [];
    const { peer, writes } = newPeer({ idPrefix: 't', onMessage: (message) => inbound.push(message) });
    const first = peer.request('alpha', { n: 1 });
    const second = peer.request('beta');
    assert.deepEqual(writes.map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', id: 't-1', method: 'alpha', params: { n: 1 } },
      { jsonrpc: '2.0', id: 't-2', method: 'beta' },
    ]);
    assert.ok(writes.every((line) => line.endsWith('\n')));

    peer.read('{"jsonrpc":"2.0","id":"t-2","res');
    peer.read('ult":{"ok":2}}\n{"jsonrpc":"2.0","method":"note","params":{"x":1}}\nnot json\n\n');
    peer.read('{"jsonrpc":"2.0","id":9,"method":"ask","params":{}}\n{"jsonrpc":"2.0","id":"t-1","error":{"code":-32602,"message":"bad","data":{"why":"x"}}}\n');
    assert.deepEqual(await second, { ok: 2 });
    await assert.rejects(first, (error) => error.message === 'bad' && error.code === -32602 && error.data.why === 'x');
    assert.deepEqual(inbound.map((message) => message.method), ['note', 'ask']);

    peer.respond(9, { result: { fine: true } });
    peer.notify('bye', { n: 2 });
    assert.deepEqual(writes.slice(2).map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', id: 9, result: { fine: true } },
      { jsonrpc: '2.0', method: 'bye', params: { n: 2 } },
    ]);
  });

  it('hands every write the deadline its caller asked for, so a transport can keep it', async () => {
    const { peer, deadlines } = newPeer({ idPrefix: 't' });
    // A prompt answers when its turn ends: no deadline at all.
    void peer.request('slow', {}, Infinity).catch(() => {});
    // A control request keeps its own bound; a notification and an answer have none.
    void peer.request('control', {}, 25).catch(() => {});
    peer.notify('note', {});
    peer.respond('t-9', { result: {} });
    assert.deepEqual(deadlines, [Infinity, 25, undefined, undefined]);
    assert.equal(peer.pending.size, 2);
  });

  it('reads and writes Content-Length frames, whatever the chunking and with multi-byte text', async () => {
    const inbound = [];
    const { peer, writes } = newPeer({ framing: 'content-length', idPrefix: 'c', onMessage: (message) => inbound.push(message) });
    const pending = peer.request('ping', { message: '你好' });
    const [header, body] = writes[0].split('\r\n\r\n');
    assert.equal(header, `Content-Length: ${Buffer.byteLength(body)}`);
    assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 'c-1', method: 'ping', params: { message: '你好' } });

    const stream = Buffer.from([
      framed({ jsonrpc: '2.0', method: 'session.event', params: { text: '第一' } }),
      framed({ jsonrpc: '2.0', id: 'c-1', result: { message: 'pong: 你好' } }),
      framed({ jsonrpc: '2.0', method: 'session.event', params: { text: 'last' } }),
    ].join(''), 'utf8');
    // One byte at a time splits headers, bodies and multi-byte characters.
    for (const byte of stream) peer.read(Buffer.from([byte]));
    assert.deepEqual(await pending, { message: 'pong: 你好' });
    assert.deepEqual(inbound.map((message) => message.params.text), ['第一', 'last']);

    // A string chunk (stdout with an encoding set) holding several frames.
    peer.read(`banner line\r\n\r\n${framed({ jsonrpc: '2.0', method: 'a' })}${framed({ jsonrpc: '2.0', method: 'b' })}`);
    assert.deepEqual(inbound.slice(2).map((message) => message.method), ['a', 'b']);
  });

  it('shows every frame to onFrame before it settles the request it answers', async () => {
    const order = [];
    const { peer } = newPeer({
      onFrame: (message) => order.push(message.id ?? message.method),
      onMessage: (message) => order.push(`message:${message.method}`),
    });
    const pending = peer.request('send').then(() => order.push('settled'));
    peer.read('{"id":"rpc-1","result":{}}\n{"method":"idle"}\n');
    assert.deepEqual(order, ['rpc-1', 'idle', 'message:idle'], 'both frames are read before the promise runs');
    await pending;
    assert.equal(order.at(-1), 'settled');
  });

  it('takes an explicit request id and adds a protocol\'s own envelope by frame kind', async () => {
    const { peer, writes } = newPeer({
      idPrefix: 'dr',
      envelope: ({ jsonrpc, ...frame }, kind) => ({ jsonrpc, type: kind, ...frame }),
    });
    const id = peer.nextId();
    const pending = peer.request('droid.add_user_message', { text: 'x' }, 1_000, id);
    const other = peer.request('droid.list_models');
    peer.respond('ask-1', { error: { code: -32000, message: 'no' } });
    peer.notify('note');
    assert.deepEqual(writes.map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', type: 'request', id: 'dr-1', method: 'droid.add_user_message', params: { text: 'x' } },
      { jsonrpc: '2.0', type: 'request', id: 'dr-2', method: 'droid.list_models' },
      { jsonrpc: '2.0', type: 'response', id: 'ask-1', error: { code: -32000, message: 'no' } },
      { jsonrpc: '2.0', type: 'notification', method: 'note' },
    ]);
    peer.read(`${JSON.stringify({ id, result: {} })}\n`);
    assert.deepEqual(await pending, {});
    peer.close(new Error('done'));
    await assert.rejects(other, /done/);
  });

  it('fails a request by its timeout, by the close of its process, and when the frame cannot be written', async () => {
    const { peer } = newPeer({ defaultTimeoutMs: 5 });
    // The timer is unref'd, as in the daemon; something else has to keep the loop alive.
    const keepAlive = setTimeout(() => {}, 1_000);
    await assert.rejects(peer.request('slow'), /thing rpc timed out: slow/);
    clearTimeout(keepAlive);
    // The answer to a request that timed out is no longer anyone's.
    peer.read('{"id":"rpc-1","result":{}}\n');

    const forever = peer.request('turn', {}, Infinity);
    peer.close(new Error('thing connection lost'));
    await assert.rejects(forever, /connection lost/);
    await assert.rejects(peer.request('x'), /thing is disconnected/);

    const broken = new JsonRpcPeer({
      write() { throw new Error('write EPIPE'); }, label: 'thing', logger: quietLogger,
    });
    await assert.rejects(broken.request('x'), /write EPIPE/);
    broken.notify('y');
    broken.respond(1, { result: {} });
  });

  it('reports a frame that outgrows the limit instead of buffering it, and reads on after it', () => {
    const overflows = [];
    const inbound = [];
    const { peer: lines } = newPeer({
      maxFrameBytes: 64,
      onOverflow: (error) => overflows.push(error.message),
      onMessage: (message) => inbound.push(message.method),
    });
    lines.read(`${'{"method":"small"}\n'.repeat(8)}`);
    assert.deepEqual(overflows, [], 'the bound is on one frame, not on a chunk of whole ones');
    lines.read('x'.repeat(40));
    lines.read('y'.repeat(40));
    assert.deepEqual(overflows, ['thing stdout line exceeded local limit']);
    lines.read('{"method":"next"}\n');
    assert.equal(inbound.at(-1), 'next', 'the oversized line was dropped, not kept in front of the next one');

    lines.read(JSON.stringify({ method: 'oversized', text: '界'.repeat(30) }) + '\n');
    assert.equal(overflows.length, 2, 'a complete oversized UTF-8 line is bounded too');
    assert.ok(!inbound.includes('oversized'));

    const { peer: frames } = newPeer({
      framing: 'content-length', maxFrameBytes: 64, onOverflow: (error) => overflows.push(error.message),
    });
    frames.read('Content-Length: 65\r\n\r\n');
    assert.equal(overflows.length, 3);
    frames.read('z'.repeat(9_000));
    assert.equal(overflows.length, 4, 'a stream that never frames is cut off too');
  });
});
