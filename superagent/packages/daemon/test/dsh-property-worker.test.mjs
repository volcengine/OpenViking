// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the DSH worker pool's admission (SPEC §5.3, D5): the
// scheduler's own slots gate concurrency, a positive OV_SUPERAGENT_DSH_WORKER_
// CONCURRENCY is only an optional cap bounded at 16, no turn is lost or run
// twice, and a turn queued behind the cap starts as soon as one frees.

import assert from 'node:assert/strict';
import test from 'node:test';
import { DSH_WORKER_MAX_CONCURRENCY, DshWorkerPool, dshWorkerConcurrency } from '../src/dsh-worker.mjs';
import { checkProperty } from './fixtures/dsh-property-gen.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

const config = { workspace: '/tmp/w', dataDir: '/tmp/prop-data', actionSocketPath: '/tmp/prop-data/a.sock' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A client whose turns stay open until the test resolves them, so concurrency
// can be observed while it is held.
function gatedClient() {
  let next = 0;
  const gates = [];
  const client = {
    running: true,
    stateName: 'running',
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    leases: [],
    lostHandlers: new Set(),
    gates,
    prompts: 0,
    lease(spec) {
      next += 1;
      const id = `session-${next}`;
      const lease = {
        spec, sessionId: id, attempt: `attempt-${next}`, authority: spec.authority,
        state: 'new', releases: 0, notifications: new Set(), ovsaSeq: 0,
        async open() { lease.state = 'open'; return { sessionId: id, cwd: spec.cwd }; },
        async resume(sessionId) { lease.sessionId = sessionId; lease.state = 'open'; return { sessionId }; },
        async setAuthority(authority) { lease.authority = authority; return { authority }; },
        request(method, params) {
          if (method === 'session/prompt') {
            client.prompts += 1;
            const gate = {};
            gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
            gates.push(gate);
            return gate.promise.then(() => {
              lease.emit({ type: 'user/message', data: { id: `m-${gates.length}` } });
              lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
              lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
              return { messageId: `m-${gates.length}` };
            });
          }
          return Promise.resolve({});
        },
        onNotification(fn) { lease.notifications.add(fn); return () => lease.notifications.delete(fn); },
        emit(event) {
          const type = event.type;
          const seq = ++lease.ovsaSeq;
          const params = {
            sessionId: lease.sessionId, seq, sourceSeq: seq,
            turnId: type === 'user/message' ? null : 1,
            type, payload: ovsaPayload(type, event.data ?? event.payload ?? {}),
          };
          if (!lease.eventStream.observeEvent(params)) return;
          for (const fn of lease.notifications) fn({ method: DSH_OVSA_NOTIFICATIONS.event, params });
        },
        async release() { lease.releases += 1; lease.state = 'sealed'; },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      client.leases.push(lease);
      return lease;
    },
    onConnectionLost(fn) { client.lostHandlers.add(fn); return () => client.lostHandlers.delete(fn); },
  };
  return client;
}

async function drain(client, handles) {
  let settled = null;
  Promise.all(handles.map((handle) => handle.done)).then((results) => { settled = results; });
  for (let round = 0; round < 500; round += 1) {
    await tick();
    if (settled) return settled;
    if (client.gates.length > 0) client.gates.shift().resolve();
  }
  throw new Error('worker turns did not settle');
}

test('property: the pool cap is optional and bounded, and no turn is lost or run twice', async () => {
  await checkProperty({
    name: 'worker concurrency and queue',
    seed: 0xc0c0c000,
    runs: 30,
    gen: (rng) => ({
      configured: rng.pick([undefined, 0, -1, 1.5, 1, 2, 3, 6, 16, 17, 99, 'x']),
      tasks: rng.int(1, 9),
    }),
    shrink: (input) => [
      { ...input, tasks: 1 },
      { ...input, configured: 0 },
      { ...input, configured: 1 },
    ],
    async check({ configured, tasks }) {
      // The cap contract: absent/0/negative/non-integer means no cap, a
      // positive integer is capped at 16.
      const effective = dshWorkerConcurrency(configured === undefined ? {} : { dshWorkerConcurrency: configured });
      if (typeof configured !== 'number' || !Number.isInteger(configured) || configured <= 0) {
        assert.equal(effective, Number.POSITIVE_INFINITY, `${String(configured)} leaves concurrency to the scheduler`);
      } else {
        assert.equal(effective, Math.min(configured, DSH_WORKER_MAX_CONCURRENCY), `${configured} is capped at 16`);
      }
      assert.equal(DSH_WORKER_MAX_CONCURRENCY, 16);

      const client = gatedClient();
      const pool = new DshWorkerPool({
        client, config,
        limit: configured === undefined ? undefined : configured,
      });
      try {
        const tasksList = Array.from({ length: tasks }, (_value, index) => ({
          id: `t${index}`, runtime: 'dsh', native_session: null,
          workdir: `/tmp/w/tasks/t${index}`, turns: 1,
        }));
        const handles = tasksList.map((task) => pool.start({
          task, prompt: `work-${task.id}`, authority: `tok-${task.id}`, policy: 'P',
        }));
        // While turns are held: never more running than the effective cap, and
        // every admitted turn is either running or queued.
        await tick();
        await tick();
        const cap = Number.isFinite(effective) ? effective : tasks;
        assert.ok(pool.running <= cap, `running ${pool.running} never exceeds the cap ${cap}`);
        assert.equal(pool.running + pool.queued, tasks, 'every turn is running or queued');
        if (!Number.isFinite(effective)) {
          assert.equal(pool.running, tasks, 'no cap runs every turn at once');
          assert.equal(pool.queued, 0);
        }
        if (Number.isFinite(effective)) {
          assert.equal(pool.running, Math.min(effective, tasks), 'the pool fills up to its cap');
          assert.equal(pool.queued, Math.max(0, tasks - effective));
        }

        const results = await drain(client, handles);
        for (const result of results) {
          assert.equal(result.error, null, 'every turn completes');
        }
        assert.equal(client.prompts, tasks, 'each prompt was sent exactly once');
        const ids = results.map((result) => result.nativeSession);
        assert.equal(new Set(ids).size, tasks, 'no two tasks share a session');
        assert.equal(pool.running, 0);
        assert.equal(pool.queued, 0);
        assert.equal(client.leases.length, tasks, 'one lease per task, reused across turns');
        for (const lease of client.leases) assert.equal(lease.releases, 0, 'a successful turn never seals');
      } finally {
        await pool.close();
      }
    },
  });
});

test('property: a stopped turn frees its slot and leaves no leaked waiter', async () => {
  await checkProperty({
    name: 'worker stop releases admission',
    seed: 0x57070000,
    runs: 16,
    gen: (rng) => ({ limit: rng.int(1, 3), tasks: rng.int(1, 6), stopFirst: rng.bool(0.7) }),
    shrink: (input) => [{ ...input, tasks: 2, stopFirst: true }],
    async check({ limit, tasks, stopFirst }) {
      const client = gatedClient();
      const pool = new DshWorkerPool({ client, config, limit });
      try {
        const handles = Array.from({ length: tasks }, (_value, index) => pool.start({
          task: { id: `t${index}`, runtime: 'dsh', native_session: null, workdir: `/tmp/w/tasks/t${index}`, turns: 1 },
          prompt: `p${index}`, authority: `tok-${index}`, policy: 'P',
        }));
        await tick();
        if (stopFirst) {
          handles[0].stop();
          await tick();
        }
        // Let every gate go as it appears; a stopped turn never sends a prompt.
        const results = await drain(client, handles);
        if (stopFirst) {
          assert.equal(results[0].error, 'stopped', 'the stopped turn reports stopped');
          assert.ok(client.prompts <= tasks, 'a stopped turn sends at most its own prompt');
        } else {
          for (const result of results) assert.equal(result.error, null);
          assert.equal(client.prompts, tasks);
        }
        assert.equal(pool.running, 0, 'no slot is leaked');
        assert.equal(pool.queued, 0, 'no waiter is leaked');
      } finally {
        await pool.close();
      }
    },
  });
});
