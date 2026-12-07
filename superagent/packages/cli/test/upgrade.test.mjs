// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Restart and upgrade leave notices for the instances they restart; keep them out of the real home.
process.env.OV_SUPERAGENT_RESTART_NOTICE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-notices-'));

process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = JSON.stringify({
  beta: { app: 'superagent-beta', readyUrl: 'http://127.0.0.1:3740/ready', upgradeSharedWeb: false },
});
const { setLanguage } = await import('../src/i18n.mjs');
setLanguage('en');
const { capabilities } = await import('../../daemon/src/capabilities.mjs');
const { createUpdaterServer } = await import('../../updater/src/server.mjs');
const { upgradeCommand } = await import('../src/upgrade.mjs');
const { prepareUpdater } = await import('../src/updater-client.mjs');
const { updaterRestartCommand } = await import('../src/control.mjs');

const posix = process.platform !== 'win32';

function sink() {
  const chunks = [];
  return { write: (chunk) => { chunks.push(String(chunk)); return true; }, get text() { return chunks.join(''); } };
}

// A short directory: macOS limits a Unix socket path to about 100 bytes.
function socketDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function updater(t, options) {
  const dir = socketDir(t);
  const server = await createUpdaterServer({
    socketPath: path.join(dir, 'u.sock'),
    selfRelease: dir,
    // Already on the release: the blocking step publishes and returns.
    updateSelf: async () => ({ release: dir, version: '0.6.0', published: true }),
    restartSelf: () => assert.fail('the updater is already on the release'),
    ...options,
  });
  t.after(() => server.close());
  return server;
}

const run = (server, args) => {
  const stdout = sink();
  const stderr = sink();
  const env = { ...process.env, OV_SUPERAGENT_UPDATER_SOCKET: server.socketPath };
  const restartDirect = () => assert.fail('a reachable updater is never restarted directly');
  return upgradeCommand(args, { stdout, stderr, env, restartDirect, pollIntervalMs: 5 })
    .then((code) => ({ code, stdout: stdout.text, stderr: stderr.text }));
};

test('upgrade --wait updates the updater first, then follows the job to its end', { skip: !posix || !capabilities.updater }, async (t) => {
  const jobs = [];
  const server = await updater(t, {
    upgrade: async (target, options) => {
      jobs.push([target, options]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { apps: ['superagent-beta'], skipped: [], release: '/r/0.6.0' };
    },
  });
  const result = await run(server, ['beta', '--wait']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(jobs, [['beta', { published: true }]]);
  assert.match(result.stdout, /^Published 0\.6\.0; the updater now runs it/);
  assert.match(result.stdout, /Job \S+ succeeded: superagent-beta ready \(\/r\/0\.6\.0\)\n$/);
});

test('without --wait upgrade returns once the job is accepted; --wait exits 1 on a failed job', { skip: !posix || !capabilities.updater }, async (t) => {
  let finish;
  let fail = false;
  const server = await updater(t, {
    upgrade: async () => {
      if (fail) throw new Error('superagent-beta is not online');
      await new Promise((resolve) => { finish = resolve; });
      return {};
    },
  });
  const accepted = await run(server, []);
  assert.equal(accepted.code, 0);
  assert.match(accepted.stdout, /Job \S+ accepted by the updater; add --wait to follow it\n$/);
  finish();
  await server.idle();

  fail = true;
  const failed = await run(server, ['--wait']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^Job \S+ failed: superagent-beta is not online\n$/);
});

test('restart --wait hands the restart to the updater as a job; a bare restart targets all', { skip: !posix || !capabilities.updater }, async (t) => {
  const restarts = [];
  const server = await updater(t, {
    updateSelf: async () => ({ release: path.dirname(server.socketPath) }),
    restart: async (target) => { restarts.push(target); return { apps: ['superagent-beta'], release: '/r' }; },
  });
  const stdout = sink();
  const options = { socketPath: server.socketPath, stdout, stderr: sink(), pollIntervalMs: 5 };
  assert.equal(await updaterRestartCommand('beta', { ...options, wait: true }), 0);
  assert.match(stdout.text, /Job \S+ succeeded: superagent-beta ready \(\/r\)\n$/);
  await server.idle();
  assert.equal(await updaterRestartCommand(undefined, options), 0);
  await server.idle();
  assert.deepEqual(restarts, ['beta', 'all']);
});

test('the blocking step waits for the restarted updater and starts one that does not answer', { skip: !posix }, async (t) => {
  const dir = socketDir(t);
  const socketPath = path.join(dir, 'u.sock');
  let pid = 100;
  let readyPolls = 0;
  const fake = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.url === '/ready') {
      readyPolls += 1;
      // The old process still answers for a moment, then the new one.
      if (readyPolls > 2) pid = 200;
      send(200, { status: 'ready', pid, release: '/r/0.6.0' });
    } else if (request.url === '/v1/updater') {
      send(200, { release: '/r/0.6.0', pid, restarting: true, published: true });
    } else send(404, { error: 'not found' });
  });
  await new Promise((resolve) => fake.listen(socketPath, resolve));
  t.after(() => fake.close());

  const state = await prepareUpdater({
    socketPath, upgrade: true, restartDirect: () => assert.fail('it answers'), readyOptions: { attempts: 10, intervalMs: 1 },
  });
  assert.equal(state.release, '/r/0.6.0');
  assert.equal(readyPolls, 3);

  // Nothing listens: start the updater directly, then ask again.
  const started = [];
  const missing = path.join(dir, 'none.sock');
  await assert.rejects(prepareUpdater({ socketPath: missing, restartDirect: async () => started.push('updater') }), /not reachable/);
  assert.deepEqual(started, ['updater']);
});

test('upgrade is refused where there is no updater', { skip: capabilities.updater }, async () => {
  const stderr = sink();
  assert.equal(await upgradeCommand(['beta'], { stdout: sink(), stderr }), 1);
  assert.match(stderr.text, /not available on this platform/);
});
