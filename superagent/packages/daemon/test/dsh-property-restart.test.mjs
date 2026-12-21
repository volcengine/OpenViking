// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the daemon's shared DSH client lifecycle (SPEC §5.3): an
// unexpected process loss restarts the client once, a second loss stays down
// instead of looping, a deliberate shutdown restarts nothing, and the settings
// endpoint keeps answering across the restart.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { createLogger } from '../src/logger.mjs';
import { DshSessionBook, routerScope } from '../src/dsh-session-book.mjs';
import { readDshSettingsEndpoint } from '../src/dsh-settings-api.mjs';
import { checkProperty, dropOne } from './fixtures/dsh-property-gen.mjs';

const logger = createLogger('error', { test: 'dsh-property-restart' });
const CONNECTOR_FIXTURE = fileURLToPath(new URL('./external-connector-fixture.mjs', import.meta.url));
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Wait until the client has been started once more (or the window closes).
async function waitForRestart(client, before, windowMs = 120) {
  const deadline = Date.now() + windowMs;
  while (client.starts === before && Date.now() < deadline) await delay(4);
  return client.starts - before;
}

// Wait for an in-flight ensureDshClient to finish, so the next case starts
// from a settled client rather than sharing its promise.
async function settleRestart(daemon, windowMs = 300) {
  const deadline = Date.now() + windowMs;
  while (daemon.dshStart && Date.now() < deadline) await delay(4);
}

// The shared client as the daemon uses it: the daemon starts it, registers a
// connection-lost handler, and reads its `running` flag. A lease lets the boot
// runtime open its router session.
function fakeDshClient() {
  let next = 0;
  const lost = new Set();
  const waits = [];
  const client = {
    running: false,
    stateName: 'stopped',
    starts: 0,
    stops: 0,
    leases: [],
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    onServerRequest() { return () => {}; },
    onConnectionLost(fn) { lost.add(fn); return () => lost.delete(fn); },
    async start() {
      client.starts += 1;
      client.running = true;
      client.stateName = 'running';
      return client;
    },
    async stop() {
      client.stops += 1;
      client.running = false;
      client.stateName = 'stopped';
      // A stopped process leaves no wait outstanding.
      for (const resolve of waits.splice(0)) resolve({});
    },
    request() { return Promise.resolve({}); },
    lease(spec) {
      next += 1;
      const id = `fake-session-${next}`;
      const lease = {
        spec, sessionId: id, attempt: `attempt-${next}`, authority: spec.authority,
        state: 'new', notifications: new Set(), releases: 0,
        async open() { lease.state = 'open'; return { sessionId: id, cwd: spec.cwd }; },
        async resume(sessionId) { lease.sessionId = sessionId; lease.state = 'open'; return { sessionId }; },
        async setAuthority(authority) { lease.authority = authority; return { authority }; },
        request(method, params) {
          if (method === 'session/steer') return Promise.resolve({ messageId: `m${next}` });
          if (method === 'session/wait') return new Promise((resolve) => { waits.push(resolve); });
          if (method === 'superagent/llm/models') return Promise.resolve({ providers: [] });
          if (method === 'superagent/llm/model/info') return Promise.resolve({ reasoning: { efforts: [{ id: 'high' }] } });
          if (method === 'superagent/session/model/select') return Promise.resolve(params);
          return Promise.resolve({});
        },
        onNotification(fn) { lease.notifications.add(fn); return () => lease.notifications.delete(fn); },
        async release() { lease.releases += 1; lease.state = 'sealed'; },
      };
      client.leases.push(lease);
      return lease;
    },
    // Emulate the process dying: every lease fails, then the handler runs once.
    lose() {
      client.running = false;
      client.stateName = 'stopped';
      const error = Object.assign(new Error('dsh exited (code 1, signal null)'), { code: 'DSH_CONNECTION_LOST' });
      for (const fn of [...lost]) fn(error);
    },
    lostCount: () => lost.size,
  };
  return client;
}

async function bootDaemon(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-restart-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  // A one-shot dsh that only answers the version probe: nothing of DSH itself
  // runs in this property.
  const fakeDsh = path.join(root, 'fake-dsh.sh');
  fs.writeFileSync(fakeDsh, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.3.0-rc.1"; exit 0; fi\nexit 1\n');
  fs.chmodSync(fakeDsh, 0o700);
  const config = {
    dataDir, workspace,
    databasePath: path.join(dataDir, 'state.sqlite3'),
    lockPath: path.join(dataDir, 'daemon.lock'),
    actionSocketPath: path.join(dataDir, 'actions.sock'),
    tempDir: path.join(dataDir, 'tmp'),
    connectors: ['mattermost'],
    externalConnectors: [{ id: 'mattermost', command: process.execPath, args: [CONNECTOR_FIXTURE] }],
    profile: 'test-profile', initialModel: 'dsh:deepseek-official/deepseek-flash', timerStorage: 'sqlite',
    port: 0, httpEnabled: false, dryRun: false, logLevel: 'error', shutdownTimeoutMs: 500,
    scheduler: 'legacy', workerSlots: 3, workerReservedSlots: 1,
    listenFile: path.join(dataDir, 'listen.json'),
    agentName: 'Property', projectDir: root,
    dshBin: fakeDsh, dshHomeMode: 'isolated', dshSkillRoots: [],
  };
  const client = fakeDshClient();
  const daemon = new PersonalAgentDaemon(config, logger, {
    ovClient: {
      check: async () => {}, namespace: 'mock', messages: new Map(),
      async create(id) { return { session_id: id }; },
      async append() {}, async context() { return { latest_archive_overview: '', messages: [], stats: { totalArchives: 0 } }; },
      async request() { return {}; },
    },
  });
  daemon.createDshClient = () => client;
  await daemon.start();
  t.after(async () => {
    await daemon.shutdown('property-stop', 0).catch(() => {});
    // The external connector fixture is a child process the daemon stops with
    // SIGTERM; its stdio pipes would otherwise hold the test process open for
    // the signal grace period. Release only those fixture handles.
    const fixtureChildren = process._getActiveHandles().filter((handle) =>
      handle.constructor?.name === 'ChildProcess'
      && handle.spawnargs?.some?.((arg) => String(arg).includes('external-connector-fixture')));
    for (const handle of fixtureChildren) {
      handle.kill('SIGKILL');
      await new Promise((resolve) => {
        if (handle.exitCode !== null || handle.signalCode !== null) return resolve();
        handle.once('exit', resolve);
        setTimeout(resolve, 500);
      });
      handle.stdin?.destroy();
      handle.stdout?.destroy();
      handle.stderr?.destroy();
      handle.unref?.();
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { daemon, client, dataDir };
}

test('property: an unexpected DSH loss restarts the client exactly once', async (t) => {
  const { daemon, client, dataDir } = await bootDaemon(t);
  const initialStarts = client.starts;
  assert.equal(initialStarts, 1, 'the boot runtime starts the shared client once');
  assert.ok(client.lostCount() >= 1, 'the daemon registered its connection-lost handler');

  await checkProperty({
    name: 'connection lost restart once',
    seed: 0x2e570000,
    runs: 5,
    gen: (rng) => ({ losses: rng.int(1, 3), shutdownAt: rng.bool(0.3) ? rng.int(0, 2) : null }),
    shrink: (input) => [{ ...input, losses: 1, shutdownAt: null }, { ...input, losses: 2, shutdownAt: null }],
    async check({ losses, shutdownAt }) {
      // Reset the daemon's restart budget for each case; the client is shared
      // state, so the counters are restored afterwards.
      const savedRestarts = daemon.dshRestarts;
      const savedStarts = client.starts;
      const savedShuttingDown = daemon.shuttingDown;
      await settleRestart(daemon);
      daemon.dshRestarts = 0;
      daemon.shuttingDown = false;
      try {
        let restarts = 0;
        for (let index = 0; index < losses; index += 1) {
          if (shutdownAt === index) daemon.shuttingDown = true;
          const before = client.starts;
          client.lose();
          const started = await waitForRestart(client, before, restarts === 0 ? 60 : 30);
          await settleRestart(daemon);
          if (shutdownAt === index || daemon.shuttingDown) {
            assert.equal(started, 0, 'a deliberate shutdown restarts nothing');
            daemon.shuttingDown = false;
            continue;
          }
          restarts += 1;
          if (restarts === 1) {
            assert.equal(started, 1, 'the first unexpected loss restarts the client once');
            assert.equal(daemon.dshRestarts, 1);
            // The endpoint stays published across the restart.
            const endpoint = readDshSettingsEndpoint({ dataDir });
            assert.ok(endpoint, 'the settings endpoint survives the DSH restart');
          } else {
            assert.equal(started, 0, 'a second loss stays down instead of looping');
            assert.equal(daemon.dshRestarts, 1, 'the restart budget is spent once');
          }
        }
        // A second loss leaves the client down (it is not restarted again);
        // after a single loss it is running again, ready for the next lease.
        if (restarts === 1 && losses === 1) assert.equal(client.running, true);
        if (restarts >= 2) assert.equal(client.running, false, 'a spent restart budget leaves the client down');
      } finally {
        daemon.dshRestarts = savedRestarts;
        daemon.shuttingDown = savedShuttingDown;
        client.starts = savedStarts;
        client.running = true;
        client.stateName = 'running';
      }
    },
  });

  // Shutdown must not restart a client it is stopping.
  const before = client.starts;
  daemon.shuttingDown = true;
  client.lose();
  await waitForRestart(client, before, 40);
  await settleRestart(daemon);
  assert.equal(client.starts - before, 0, 'a loss during shutdown restarts nothing');
});

test('property: a lost connection drops the router registry entry without releasing it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { Store } = await import('../src/store.mjs');
  const store = new Store(path.join(dir, 'state.sqlite3'), createLogger('error', { test: 'registry' }));
  t.after(() => store.close());
  const client = fakeDshClient();
  const book = new DshSessionBook({ client, store });
  await checkProperty({
    name: 'router registry on loss',
    seed: 0x70550000,
    runs: 12,
    gen: (rng) => ({ entries: rng.int(1, 3), lose: rng.bool(0.7) }),
    shrink: (input) => [{ ...input, entries: 1, lose: true }],
    async check({ entries, lose }) {
      const owners = Array.from({ length: entries }, (_value, index) => `router:${index}`);
      const created = owners.map((owner) => book.createLease(routerScope(), owner, {
        role: 'router', owner, policy: 'P', cwd: '/tmp/w', skillDirs: [], socketPath: '/tmp/a.sock', authority: 'tok',
      }));
      assert.equal(book.entriesOf(routerScope()).length, entries);
      const releases = created.map((entry) => entry.lease.releases);
      if (lose) {
        book.lost();
        assert.equal(book.entriesOf(routerScope()).length, 0, 'a lost process drops every router entry');
        assert.deepEqual(created.map((entry) => entry.lease.releases), releases,
          'a lost process took the leases with it: no release is sent');
      } else {
        for (const entry of created) await book.close(entry);
        assert.equal(book.entriesOf(routerScope()).length, 0, 'closed entries leave the registry');
        assert.deepEqual(created.map((entry) => entry.lease.releases), releases.map((count) => count + 1),
          'a closed entry releases its lease once');
      }
    },
  });
});
