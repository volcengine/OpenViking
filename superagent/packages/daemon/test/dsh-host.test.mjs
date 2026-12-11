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
import { CONTINUATION_TEXT, interruptedTurn, resumedSteer } from '../src/dsh-host/resume.mjs';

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

// ---- resuming a session that was left inside a turn -------------------------

// What the session-query service answers for one resumed session: the turns that
// ended, the turns that started, and the user messages the log holds.
function query({ ends = [], starts = [], messages = {}, reason = null, only = null } = {}) {
  const calls = [];
  return {
    calls,
    async filterEvents(sessionId, filters) {
      calls.push(['filterEvents', sessionId, filters]);
      const type = filters[0].values[0];
      assert.equal(filters.length, 1);
      if (only && type !== only) throw new Error(`cannot filter ${type}`);
      const seqs = type === 'turn/end' ? ends : type === 'turn/start' ? starts : Object.keys(messages).map(Number);
      return seqs.map((seq) => ({ sessionId, seq, type, time: 0, surface: 'current' }));
    },
    async readEvent({ sessionId, seq }) {
      calls.push(['readEvent', { sessionId, seq }]);
      if (ends.includes(seq)) return { target: { type: 'turn/end', seq, data: { turn: 1, reason } } };
      return { target: { type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text: messages[seq] }] } } };
    },
  };
}

test('a session whose log stops inside a turn reads as repaired, with what that turn was given', async () => {
  // DSH prepends its own context to a step, so a turn holds more than the prompt.
  const service = query({ ends: [4, 9], starts: [5], messages: { 2: 'earlier', 6: 'time context', 7: 'the brief', 11: 'after it' },
    reason: { kind: 'interrupted' } });
  assert.deepEqual(await interruptedTurn(service, 'ses-1'), { interrupted: true, prompts: ['time context', 'the brief'] });
  // The last turn/end and its own turn/start bound the messages that count.
  assert.deepEqual(service.calls, [
    ['filterEvents', 'ses-1', [{ kind: 'type', values: ['turn/end'] }]],
    ['readEvent', { sessionId: 'ses-1', seq: 9 }],
    ['filterEvents', 'ses-1', [{ kind: 'type', values: ['turn/start'] }]],
    ['filterEvents', 'ses-1', [{ kind: 'type', values: ['user/message'] }]],
    ['readEvent', { sessionId: 'ses-1', seq: 6 }],
    ['readEvent', { sessionId: 'ses-1', seq: 7 }],
  ]);
});

test('every other ending is not repaired, and an unreadable service claims nothing either way', async () => {
  for (const reason of [{ kind: 'completed' }, { kind: 'error', error: { message: 'x', code: 'UNKNOWN' } },
    { kind: 'blocked' }, { kind: 'aborted', reason: { kind: 'disposed' } }, { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'forked' }]) {
    assert.deepEqual(await interruptedTurn(query({ ends: [3], starts: [1], messages: { 2: 'x' }, reason }), 'ses-1'),
      { interrupted: false, prompts: [] }, JSON.stringify(reason));
  }
  // A session with no turn of its own.
  assert.deepEqual(await interruptedTurn(query(), 'ses-1'), { interrupted: false, prompts: [] });
  // No service, or one that cannot read events, is "no claim".
  for (const service of [null, undefined, { filterEvents: () => [] }]) {
    assert.deepEqual(await interruptedTurn(service, 'ses-1'), { interrupted: false, prompts: [] });
  }
  // A log that cannot be read is the caller's to fall back from, not a claim.
  await assert.rejects(interruptedTurn(query({ ends: [3], reason: { kind: 'interrupted' }, only: 'turn/end' }), 'ses-1'),
    /cannot filter turn\/start/);
  // A repaired turn the log has no message for: repaired, nothing to compare.
  assert.deepEqual(await interruptedTurn(query({ ends: [3], reason: { kind: 'interrupted' } }), 'ses-1'),
    { interrupted: true, prompts: [] });
});

test('a prompt the repaired turn already has is answered with the continuation, any other prompt as itself', () => {
  // The turn read this very text, and the run that gave it is gone.
  assert.equal(resumedSteer({ prompt: 'the brief', interruptedPrompts: ['time context', 'the brief'] }), CONTINUATION_TEXT);
  assert.match(CONTINUATION_TEXT, /interrupted before it finished/);
  // Input the daemon answered but the log never took, e.g. a `task_check` whose
  // result died with the process: the turn never read it, so it is sent.
  assert.equal(resumedSteer({ prompt: 'the brief\n\nnew correction', interruptedPrompts: ['the brief'] }),
    'the brief\n\nnew correction');
  // A turn that read nothing of the sort, and a log that could not be read.
  assert.equal(resumedSteer({ prompt: 'the brief', interruptedPrompts: [] }), 'the brief');
  assert.equal(resumedSteer({ prompt: '', interruptedPrompts: [] }), '');
});
