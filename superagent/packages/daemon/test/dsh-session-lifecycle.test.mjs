// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The failure path of a session lease and the lifetime of the settings
// endpoint beside it: a bind that led to no session must be rolled back, and a
// crashed DSH must not take the daemon's control endpoint with it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { DSH_BRIDGE_VERSION, DSH_METHODS } from '../src/dsh-contract.mjs';
import { DshConnectionLostError, SessionLease } from '../src/dsh-client.mjs';
import { DshSettingsClient, readDshSettingsEndpoint, startDshSettingsApi } from '../src/dsh-settings-api.mjs';
import { createDshClientFixture as fixture } from './dsh-client-fixture.mjs';

const delay = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function waitFor(predicate, { timeoutMs = 5_000, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(check, 20).unref?.();
    };
    check();
  });
}

const methods = requests => requests()
  .filter(entry => entry.event === 'request')
  .map(entry => entry.method);

test('a create that fails rolls the bind back, and the next attempt works', async t => {
  const { client, spec, requests } = fixture(t, { env: { FAKE_DSH_FAIL_CREATE_ONCE: '1' } });
  await client.start();
  const failed = client.lease(spec);
  await assert.rejects(failed.open(), /could not be created/);
  assert.equal(failed.state, 'failed');
  assert.equal(client.sessionCount, 0);

  const calls = methods(requests);
  const bindAt = calls.indexOf(DSH_METHODS.bind);
  const createAt = calls.indexOf(DSH_METHODS.workingDirectoryGet);
  const abandonAt = calls.indexOf(DSH_METHODS.abandon);
  assert.ok(bindAt >= 0 && createAt > bindAt, 'the bind precedes the create that failed');
  assert.ok(abandonAt > createAt, 'the failed create is rolled back after it fails');

  // A released failed lease retries the rollback; the second call is harmless
  // because the plugin answers "nothing to abandon".
  const before = methods(requests).filter(method => method === DSH_METHODS.abandon).length;
  await failed.release();
  assert.equal(failed.state, 'sealed');
  assert.equal(methods(requests).filter(method => method === DSH_METHODS.abandon).length, before + 1,
    'release retries the rollback where the first best-effort call was lost');

  const opened = client.lease(spec);
  await opened.open();
  assert.equal(opened.state, 'open');
  assert.equal(client.sessionCount, 1);
  await client.stop();
});

test('a resume that fails rolls the bind back, and the same id resumes later', async t => {
  const { client, spec, requests } = fixture(t, { env: { FAKE_DSH_FAIL_RESUME_ONCE: '1' } });
  await client.start();
  const failed = client.lease(spec);
  await assert.rejects(failed.resume('session-persisted-1'), /could not be resumed/);
  assert.equal(failed.state, 'failed');

  const calls = methods(requests);
  const bindAt = calls.indexOf(DSH_METHODS.bind);
  const resumeAt = calls.indexOf(DSH_METHODS.resume);
  const abandonAt = calls.indexOf(DSH_METHODS.abandon);
  assert.ok(bindAt >= 0 && resumeAt > bindAt, 'the bind precedes the resume that failed');
  assert.ok(abandonAt > resumeAt, 'the failed resume is rolled back after it fails');

  // The task record still names this id; the next turn must be able to bind it
  // again instead of answering "already bound" forever.
  const retried = client.lease(spec);
  assert.deepEqual(await retried.resume('session-persisted-1'), { sessionId: 'session-persisted-1' });
  assert.equal(retried.state, 'open');
  await client.stop();
});

test('a connection loss takes the bind table with it and needs no rollback request', async t => {
  const { client, spec, requests } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  client.child.kill('SIGKILL');
  await waitFor(() => client.stateName === 'stopped', { label: 'the lost connection' });
  assert.equal(lease.state, 'lost');
  const calls = methods(requests);
  assert.equal(calls.filter(method => method === DSH_METHODS.abandon).length, 0,
    'a dead process has no bind table left to roll back');
  await client.stop();
});

test('the settings endpoint survives a DSH crash and the restarted client', async t => {
  const { client, dataDir } = fixture(t);
  await client.start();
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());
  const before = await DshSettingsClient.connect({ dataDir });
  assert.ok(before, 'the endpoint answers while DSH runs');
  const hello = await before.hello();
  assert.equal(hello.bridge, 'superagent-dsh-bridge');
  assert.equal(hello.version, DSH_BRIDGE_VERSION);

  // The production failure: DSH exits once, the daemon restarts the same client,
  // and the CLI must still find this daemon instead of starting its own DSH.
  client.child.kill('SIGKILL');
  await waitFor(() => client.stateName === 'stopped', { label: 'the DSH exit' });
  assert.equal(fs.existsSync(api.endpointPath), true, 'the endpoint stays published while the client is down');
  assert.equal(api.closed, false);

  await client.start();
  await delay(50);
  const after = await DshSettingsClient.connect({ dataDir });
  assert.ok(after, 'the endpoint answers again on the restarted client');
  assert.equal(readDshSettingsEndpoint({ dataDir })?.port, api.port, 'the endpoint stays discoverable');
  assert.equal((await after.hello()).bridge, 'superagent-dsh-bridge');
  await client.stop();
});

// A lease unit: the failure classification after bind, without a process.
function leaseWith({ bind, create }) {
  const calls = [];
  const requests = [];
  const client = {
    running: true,
    leases: new Map(),
    logger: { warn() {} },
    timeouts: { startTimeoutMs: 10, controlTimeoutMs: 10, releaseTimeoutMs: 10 },
    async _call(method, params) {
      calls.push(method);
      requests.push({ method, params });
      if (method === DSH_METHODS.bind) return bind(params);
      return create();
    },
    async request(method, params) {
      calls.push(method);
      requests.push({ method, params });
      return { sessionId: 'session-1', abandoned: true };
    },
    _sealed() {},
  };
  const lease = new SessionLease(client, { cwd: '/workspace', authority: 'token' }, 'session-1');
  client.leases.set('session-1', lease);
  return { client, lease, calls, requests };
}

test('a create lost with the connection is classified lost and is not abandoned', async () => {
  const { client, lease, calls } = leaseWith({
    bind: async () => ({}),
    create: async () => { throw new DshConnectionLostError('dsh exited (code 1, signal null)'); },
  });
  await assert.rejects(lease.open(), /dsh exited/);
  assert.equal(lease.state, 'lost');
  assert.equal(client.leases.has('session-1'), false);
  assert.equal(calls.includes(DSH_METHODS.abandon), false,
    'a dead process took the bind table with it');
});

test('a bind timeout is rolled back even though the answer never arrived', async () => {
  const { lease, calls } = leaseWith({
    bind: async () => { throw Object.assign(new Error('bind timed out'), { rpcTimeout: true }); },
    create: async () => ({}),
  });
  await assert.rejects(lease.open(), /timed out/);
  assert.equal(lease.state, 'failed');
  assert.equal(calls.filter(method => method === DSH_METHODS.abandon).length, 1,
    'a bind that may have landed is abandoned best-effort');
});

test('a refused bind is never abandoned: it may be another retry’s record', async () => {
  const { client, lease, calls } = leaseWith({
    bind: async () => { throw Object.assign(new Error('session is already bound'), { code: -32602 }); },
    create: async () => ({}),
  });
  await assert.rejects(lease.open(), /already bound/);
  assert.equal(lease.state, 'failed');
  assert.equal(client.leases.has('session-1'), false);
  assert.equal(calls.includes(DSH_METHODS.abandon), false);
});

test('a bind whose answer was lost is retried with the same attempt', async () => {
  let attempts = 0;
  const { lease, requests } = leaseWith({
    bind: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('bind timed out'), { rpcTimeout: true });
      return { sessionId: 'session-1', role: 'router', reused: true };
    },
    create: async () => ({ cwd: '/workspace' }),
  });
  await lease.open();
  assert.equal(lease.state, 'open');
  const binds = requests.filter(entry => entry.method === DSH_METHODS.bind);
  assert.equal(binds.length, 2);
  assert.equal(binds[0].params.attempt, binds[1].params.attempt,
    'the retry is the same attempt, so the plugin answers its record instead of reserving a second one');
  assert.match(binds[0].params.attempt, /^[0-9a-f-]{36}$/);
  assert.deepEqual(binds[0].params.spec, binds[1].params.spec);
});

test('a retried bind with the same attempt but another spec is refused', async t => {
  const { client, spec } = fixture(t);
  await client.start();
  const lease = client.lease(spec);
  await lease.open();
  await assert.rejects(
    client.request(DSH_METHODS.bind, {
      sessionId: lease.sessionId, attempt: lease.attempt, spec: { ...spec, policy: 'another policy' },
    }),
    /conflicts with its bound spec/,
    'the fake DSH mirrors the plugin: one attempt means one spec',
  );
  await client.stop();
});

test('a rollback carries the attempt of the bind it undoes', async () => {
  const { lease, requests } = leaseWith({
    bind: async () => ({}),
    create: async () => { throw new Error('could not be created'); },
  });
  await assert.rejects(lease.open(), /could not be created/);
  const bind = requests.find(entry => entry.method === DSH_METHODS.bind);
  const abandon = requests.find(entry => entry.method === DSH_METHODS.abandon);
  assert.ok(bind && abandon);
  assert.equal(abandon.params.attempt, bind.params.attempt);
});

test('a refused bind is not retried as if its answer had been lost', async () => {
  let attempts = 0;
  const { lease } = leaseWith({
    bind: async () => {
      attempts += 1;
      throw Object.assign(new Error('session is already bound'), { code: -32602 });
    },
    create: async () => ({}),
  });
  await assert.rejects(lease.open(), /already bound/);
  assert.equal(attempts, 1);
});

test('the failed-release compensation also carries the bind attempt', async () => {
  const { lease, requests } = leaseWith({
    bind: async () => ({}),
    create: async () => { throw new Error('could not be created'); },
  });
  await assert.rejects(lease.open(), /could not be created/);
  await lease.release();
  const bind = requests.find(entry => entry.method === DSH_METHODS.bind);
  const abandons = requests.filter(entry => entry.method === DSH_METHODS.abandon);
  assert.equal(abandons.length, 2, 'the best-effort rollback and the release compensation both ran');
  for (const abandon of abandons) {
    assert.equal(abandon.params.attempt, bind.params.attempt);
  }
});
