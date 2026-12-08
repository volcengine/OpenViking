// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

async function channel(t, startupMs, delay) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-channel-'));
  const sockets = new Set(), timers = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        const send = data => { if (!socket.destroyed) socket.write(JSON.stringify(data) + '\n'); };
        if (frame.ticket) { send({ method: 'host/bound' }); continue; }
        const reply = () => {
          if (frame.method === 'session/wait') send({ method: 'session.event', params: {
            sessionId: 'test-session', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
          } });
          send({ jsonrpc: '2.0', id: frame.id, result: {} });
        };
        if (frame.method === 'initialize') timers.add(setTimeout(reply, delay)); else reply();
      }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const file = path.join(root, 'channel.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, ticket: 'test', startupMs,
    worker: { sessionId: 'test-session', prompt: 'hello' } }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/dsh-host/channel.mjs', import.meta.url)), file]);
  t.after(() => { child.kill(); for (const timer of timers) clearTimeout(timer); for (const socket of sockets) socket.destroy(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  return { code, frames: output.trim().split('\n').map(line => JSON.parse(line)) };
}

test('worker startup deadline continues after host binding', { timeout: 5000 }, async t => {
  const result = await channel(t, 100, 1000);
  assert.equal(result.code, 1);
  assert.equal(result.frames.at(-1).reason.kind, 'error');
  assert.match(result.frames.at(-1).reason.error.message, /timed out|timeout/i);
  assert.equal(result.frames.some(frame => frame.type === 'session'), false);
});

test('worker initialization can exceed the control timeout within startup budget', { timeout: 25000 }, async t => {
  const result = await channel(t, 22000, 15500);
  assert.equal(result.code, 0);
  assert.equal(result.frames.at(-1).reason.kind, 'completed');
});

