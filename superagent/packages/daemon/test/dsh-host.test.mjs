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

test("starts a managed DSH entry with OVSA's Node on every platform", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-host-launch-'));
  // A managed install is a JavaScript entry; executing it directly fails on
  // Windows and needs the executable bit elsewhere, so the host must run it
  // with the Node OVSA already ships.
  const managed = path.join(dir, 'runtimes', 'dsh', '0.2.2-rc.5', 'lib', 'bin.js');
  let launch;
  let release;
  const launched = new Promise((resolve) => { release = resolve; });
  const host = new DshHost({ dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [], dshBin: managed }, {
    spawnHost(bin, args) {
      launch = { bin, args };
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      release();
      return child;
    },
  });
  await host.prepare();
  const socket = net.connect({ host: '127.0.0.1', port: host.server.address().port });
  socket.on('error', () => {});
  t.after(async () => { socket.destroy(); await host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const launchFile = host.issue({ role: 'router', owner: 'router', policy: 'router-policy', authority: 'router-only', cwd: dir }, dir);
  const { ticket } = JSON.parse(fs.readFileSync(launchFile.args[1], 'utf8'));
  await once(socket, 'connect');
  socket.write(`${JSON.stringify({ ticket })}\n`);
  await launched;
  assert.equal(launch.bin, process.execPath);
  assert.equal(launch.args[0], managed);
  assert.deepEqual(launch.args.slice(1), ['--profile', 'sdk', '--patch', path.join(dir, 'dsh', 'host', 'patch.json')]);
});

