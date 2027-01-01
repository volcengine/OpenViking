// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DshHost } from '../src/dsh-host/manager.mjs';

test('host capabilities are single use, role-bound, and release only their own channel', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-host-'));
  const packets = [], children = [], clients = [];
  const config = { dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [] };
  const host = new DshHost(config, { spawnHost(_bin, _args, options) {
    assert.equal(options.env.PERSONAL_AGENT_AUTHORITY, undefined);
    assert.equal(options.env.PERSONAL_AGENT_SOCKET, undefined);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const packet = JSON.parse(line); packets.push(packet);
        if (packet.method === 'bind') child.stdout.write(`${JSON.stringify({ channel: packet.channel,
          frame: { method: 'host/bound' } })}\n`);
      }
    });
    children.push(child); return child;
  } });
  await host.prepare();
  t.after(async () => { clients.forEach(socket => socket.destroy()); await host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const connect = async frame => {
    const socket = net.connect({ host: '127.0.0.1', port: host.server.address().port });
    clients.push(socket); socket.on('error', () => {});
    await once(socket, 'connect'); socket.write(`${JSON.stringify(frame)}\n`); return socket;
  };
  const issue = role => {
    const launch = host.issue({ role, policy: role, authority: `${role}-secret`, cwd: dir }, dir);
    const descriptor = JSON.parse(fs.readFileSync(launch.args[1]));
    assert.ok(!fs.readFileSync(launch.args[1], 'utf8').includes('secret'));
    return descriptor;
  };
  const bad = await connect({ ticket: 'unknown' }); await once(bad, 'close');
  assert.equal(children.length, 0);
  const first = issue('worker');
  const worker = await connect({ ticket: first.ticket, role: 'router', authority: 'forged' });
  await once(worker, 'data');
  const replay = await connect({ ticket: first.ticket }); await once(replay, 'close');
  assert.equal(packets[0].params.role, 'worker');
  assert.equal(packets[0].params.authority, 'worker-secret');
  const router = await connect({ ticket: issue('router').ticket }); await once(router, 'data');
  assert.equal(children.length, 1);
  const released = once(worker, 'close'); worker.destroy(); await released;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(packets.filter(x => x.method === 'release').length, 1);
  assert.equal(host.clients.size, 1);
  assert.equal(router.destroyed, false);
  const closed = once(router, 'close'); children[0].emit('exit', 1); await closed;
  assert.equal(host.clients.size, 0);
  assert.equal(host.child, null);
});

test('a host whose OVSA plugin did not load fails waiting channels at once with DSH\'s reason', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-host-'));
  const children = [], clients = [];
  let bindReplies = false;
  const config = { dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [] };
  const host = new DshHost(config, { spawnHost() {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const packet = JSON.parse(line);
        if (packet.method === 'bind' && bindReplies) child.stdout.write(`${JSON.stringify({ channel: packet.channel, frame: { method: 'host/bound' } })}\n`);
      }
    });
    children.push(child); return child;
  } });
  await host.prepare();
  t.after(async () => { clients.forEach(socket => socket.destroy()); await host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const connect = async () => {
    const launch = host.issue({ role: 'router', policy: 'p', authority: 'router-secret', cwd: dir }, dir);
    const { ticket } = JSON.parse(fs.readFileSync(launch.args[1]));
    const socket = net.connect({ host: '127.0.0.1', port: host.server.address().port });
    clients.push(socket); socket.on('error', () => {});
    let received = '';
    socket.on('data', chunk => { received += chunk; });
    const closed = once(socket, 'close').then(() => received);
    await once(socket, 'connect'); socket.write(`${JSON.stringify({ ticket })}\n`);
    return { socket, closed };
  };
  const first = await connect();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(children.length, 1);
  // Other entries that did not activate are DSH's business, and a line split
  // across writes is still read whole.
  children[0].stderr.write('dsh: warning: 2 entries did not activate\nskill-office (@deepseek-ai/dsh-skill-office): failed to import: Error: x\novsa-host (/opt/ovsa/plugin.mjs): failed to im');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(host.child, 'an unrelated entry does not fail the host');
  children[0].stderr.write("port: Error: Cannot find module '@deepseek-ai/dsh-skill-filesystem'\n    at secret-stack-frame (caller.mjs:1:1)\n");
  const frame = JSON.parse((await first.closed).trim());
  assert.match(frame.error.message, /^DSH did not load the OVSA host plugin: ovsa-host \(\/opt\/ovsa\/plugin\.mjs\): failed to import: Error: Cannot find module '@deepseek-ai\/dsh-skill-filesystem' \(tested DSH releases: 0\.2\.2-rc\.5, /);
  assert.doesNotMatch(frame.error.message, /secret-stack-frame/);
  assert.equal(host.child, null);
  assert.equal(host.clients.size, 0);

  // After a channel has bound, stderr is never read: the same line changes nothing.
  bindReplies = true;
  const second = await connect();
  await once(second.socket, 'data');
  assert.equal(children.length, 2);
  children[1].stderr.write('ovsa-host (/opt/ovsa/plugin.mjs): failed to import: Error: late\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(host.child, children[1]);
  assert.equal(second.socket.destroyed, false);
});
