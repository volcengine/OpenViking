// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JsonRpcStdioPeer } from '../src/jsonrpc-stdio.mjs';

function fakeChild() {
  const writes = [];
  return { writes, stdin: { writable: true, write: (text) => { writes.push(text); return true; } } };
}

const framed = (message) => {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

describe('JsonRpcStdioPeer', () => {
  it('pairs replies with requests on nd-JSON, across split chunks, and routes the child\'s own messages', async () => {
    const child = fakeChild();
    const inbound = [];
    const peer = new JsonRpcStdioPeer({ idPrefix: 't', onMessage: (message) => inbound.push(message) });
    const first = peer.request(child, 'alpha', { n: 1 });
    const second = peer.request(child, 'beta');
    assert.deepEqual(child.writes.map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', id: 't-1', method: 'alpha', params: { n: 1 } },
      { jsonrpc: '2.0', id: 't-2', method: 'beta' },
    ]);
    assert.ok(child.writes.every((line) => line.endsWith('\n')));

    peer.read('{"jsonrpc":"2.0","id":"t-2","res', child);
    peer.read('ult":{"ok":2}}\n{"jsonrpc":"2.0","method":"note","params":{"x":1}}\nnot json\n\n', child);
    peer.read('{"jsonrpc":"2.0","id":9,"method":"ask","params":{}}\n{"jsonrpc":"2.0","id":"t-1","error":{"code":-32602,"message":"bad","data":{"why":"x"}}}\n', child);
    assert.deepEqual(await second, { ok: 2 });
    await assert.rejects(first, (error) => error.message === 'bad' && error.code === -32602 && error.data.why === 'x');
    assert.deepEqual(inbound.map((message) => message.method), ['note', 'ask']);
    assert.equal(peer.pending.size, 0);

    peer.respond(child, 9, { result: { fine: true } });
    peer.notify(child, 'bye', { n: 2 });
    assert.deepEqual(child.writes.slice(2).map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', id: 9, result: { fine: true } },
      { jsonrpc: '2.0', method: 'bye', params: { n: 2 } },
    ]);
  });

  it('reads and writes Content-Length frames, whatever the chunking and with multi-byte text', async () => {
    const child = fakeChild();
    const inbound = [];
    const peer = new JsonRpcStdioPeer({ framing: 'content-length', idPrefix: 'c', onMessage: (message) => inbound.push(message) });
    const pending = peer.request(child, 'ping', { message: '你好' });
    const [header, body] = child.writes[0].split('\r\n\r\n');
    assert.equal(header, `Content-Length: ${Buffer.byteLength(body)}`);
    assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 'c-1', method: 'ping', params: { message: '你好' } });

    const stream = Buffer.from([
      framed({ jsonrpc: '2.0', method: 'session.event', params: { text: '第一' } }),
      framed({ jsonrpc: '2.0', id: 'c-1', result: { message: 'pong: 你好' } }),
      framed({ jsonrpc: '2.0', method: 'session.event', params: { text: 'last' } }),
    ].join(''), 'utf8');
    // One byte at a time splits headers, bodies and multi-byte characters.
    for (const byte of stream) peer.read(Buffer.from([byte]), child);
    assert.deepEqual(await pending, { message: 'pong: 你好' });
    assert.deepEqual(inbound.map((message) => message.params.text), ['第一', 'last']);

    // A string chunk (stdout with an encoding set) holding several frames.
    peer.read(`banner line\r\n\r\n${framed({ jsonrpc: '2.0', method: 'a' })}${framed({ jsonrpc: '2.0', method: 'b' })}`, child);
    assert.deepEqual(inbound.slice(2).map((message) => message.method), ['a', 'b']);
  });

  it('shows every frame to onFrame before it settles the request it answers', async () => {
    const child = fakeChild();
    const order = [];
    const peer = new JsonRpcStdioPeer({
      onFrame: (message) => order.push(message.id ?? message.method),
      onMessage: (message) => order.push(`message:${message.method}`),
    });
    const pending = peer.request(child, 'send').then(() => order.push('settled'));
    peer.read('{"id":"rpc-1","result":{}}\n{"method":"idle"}\n', child);
    assert.deepEqual(order, ['rpc-1', 'idle', 'message:idle'], 'both frames are read before the promise runs');
    await pending;
    assert.equal(order.at(-1), 'settled');
  });

  it('takes an explicit request id and adds a protocol\'s own envelope by frame kind', async () => {
    const child = fakeChild();
    const peer = new JsonRpcStdioPeer({
      idPrefix: 'dr',
      envelope: ({ jsonrpc, ...frame }, kind) => ({ jsonrpc, type: kind, ...frame }),
    });
    const id = peer.nextId();
    const pending = peer.request(child, 'droid.add_user_message', { text: 'x' }, 1_000, id);
    peer.request(child, 'droid.list_models').catch(() => {});
    peer.respond(child, 'ask-1', { error: { code: -32000, message: 'no' } });
    peer.notify(child, 'note');
    assert.deepEqual(child.writes.map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', type: 'request', id: 'dr-1', method: 'droid.add_user_message', params: { text: 'x' } },
      { jsonrpc: '2.0', type: 'request', id: 'dr-2', method: 'droid.list_models' },
      { jsonrpc: '2.0', type: 'response', id: 'ask-1', error: { code: -32000, message: 'no' } },
      { jsonrpc: '2.0', type: 'notification', method: 'note' },
    ]);
    peer.read(`${JSON.stringify({ id, result: {} })}\n`, child);
    assert.deepEqual(await pending, {});
    peer.rejectAll(new Error('done'));
  });

  it('fails requests by timeout, by child, and all at once, and refuses a child it cannot write to', async () => {
    const one = fakeChild();
    const two = fakeChild();
    const peer = new JsonRpcStdioPeer({ label: 'thing', defaultTimeoutMs: 5 });
    // The timer is unref'd, as in the daemon; something else has to keep the loop alive.
    const keepAlive = setTimeout(() => {}, 1_000);
    await assert.rejects(peer.request(one, 'slow'), /thing rpc timed out: slow/);
    clearTimeout(keepAlive);
    assert.equal(peer.pending.size, 0);

    const forever = peer.request(one, 'turn', {}, Infinity);
    const other = peer.request(two, 'turn', {}, Infinity);
    peer.rejectFor(one, new Error('thing connection lost'));
    await assert.rejects(forever, /connection lost/);
    assert.equal(peer.pending.size, 1);
    peer.rejectAll(new Error('thing process replaced'));
    await assert.rejects(other, /process replaced/);

    await assert.rejects(peer.request({ stdin: { writable: false } }, 'x'), /thing is disconnected/);
    await assert.rejects(peer.request(null, 'x'), /thing is disconnected/);
    assert.throws(() => new JsonRpcStdioPeer({ framing: 'websocket' }), /unsupported JSON-RPC framing/);
  });

  it('reports a frame that outgrows the limit instead of buffering it', () => {
    const overflows = [];
    const child = fakeChild();
    const lines = new JsonRpcStdioPeer({ label: 'thing', maxFrameBytes: 64, onOverflow: (error, from) => overflows.push([error.message, from]) });
    lines.read('x'.repeat(40), child);
    lines.read('y'.repeat(40), child);
    assert.deepEqual(overflows, [['thing stdout line exceeded local limit', child]]);
    assert.equal(lines.text, '');

    const frames = new JsonRpcStdioPeer({ framing: 'content-length', maxFrameBytes: 64, onOverflow: (error) => overflows.push(error.message) });
    frames.read('Content-Length: 65\r\n\r\n', child);
    assert.equal(overflows.length, 2);
    frames.read('z'.repeat(9_000), child);
    assert.equal(overflows.length, 3, 'a stream that never frames is cut off too');
  });
});
