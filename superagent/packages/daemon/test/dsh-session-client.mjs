// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { JsonRpcPeer } from '../src/runtime/jsonrpc-peer.mjs';

// A bound session connection to a host, as a bare client: what a test needs to
// call the host plugin without the driver or the worker around it.
export async function bindDshSession(socket, token) {
  const events = [];
  const decoder = new StringDecoder('utf8');
  const peer = new JsonRpcPeer({
    label: 'test-session', maxFrameBytes: 16_000_000, defaultTimeoutMs: 30_000,
    write: text => socket.write(text), onMessage: frame => events.push(frame.params),
  });
  socket.on('data', chunk => peer.read(decoder.write(chunk)));
  socket.on('error', () => {});
  const closed = new Promise(resolve => socket.once('close', () => { peer.close(new Error('disconnected')); resolve(); }));
  const hello = await peer.request('session/bind', { token });
  return {
    socket, token, hello, events, closed,
    request: (method, params, timeoutMs) => peer.request(method, params, timeoutMs),
    close() { socket.end(); return closed; },
  };
}

export async function connectDshSession(host, spec) {
  const { socket, token } = await host.connect(spec);
  return bindDshSession(socket, token);
}

export async function connectDshSocket(socketPath, token) {
  const socket = net.connect(socketPath);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return bindDshSession(socket, token);
}
