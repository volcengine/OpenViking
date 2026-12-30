// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON = JSON.stringify({
  beta: { app: 'superagent-beta', readyUrl: 'http://127.0.0.1:3740/ready' },
});
const { setLanguage } = await import('../src/i18n.mjs');
setLanguage('en');
const { capabilities } = await import('../../daemon/src/capabilities.mjs');
const { createUpgradeServer } = await import('../../console/src/server.mjs');
const { upgradeAnnouncement, upgradeCommand } = await import('../src/upgrade.mjs');
const { prepareConsole } = await import('../src/console-client.mjs');
const { jobCommand, consoleRestartCommand } = await import('../src/control.mjs');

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

async function fakeConsole(t, options) {
  const dir = socketDir(t);
  const server = await createUpgradeServer({
    socketPath: path.join(dir, 'u.sock'),
    selfRelease: dir,
    // Already on the release: the blocking step publishes and returns.
    updateSelf: async () => ({ release: dir, version: '0.6.0', published: true }),
    restartSelf: () => assert.fail('the console is already on the release'),
    notifyOwners: async () => [],
    ...options,
  });
  t.after(() => server.close());
  return server;
}

const run = (server, args, extraEnv = {}) => {
  const stdout = sink();
  const stderr = sink();
  const env = { ...process.env, OV_SUPERAGENT_CONSOLE_SOCKET: server.socketPath, ...extraEnv };
  const restartDirect = () => assert.fail('a reachable console is never restarted directly');
  return upgradeCommand(args, { stdout, stderr, env, restartDirect, pollIntervalMs: 5 })
    .then((code) => ({ code, stdout: stdout.text, stderr: stderr.text }));
};

test('the announcement names an older published preview instead of an upgrade', () => {
  const stale = upgradeAnnouncement({ skippedOlder: true, staleVersion: '0.5.0', version: '0.6.0', release: '/r/0.6.0' });
  assert.match(stale, /0\.5\.0/);
  assert.match(stale, /older than the installed 0\.6\.0/);
  assert.match(upgradeAnnouncement({ published: true, version: '0.6.0', release: '/r/0.6.0' }), /Published 0\.6\.0/);
  assert.match(upgradeAnnouncement({ published: false, version: '0.6.0', release: '/r/0.6.0' }), /Already on the latest release/);
});

test('upgrade --wait updates the console first, then follows the job to its end', { skip: !posix || !capabilities.upgrade }, async (t) => {
  const jobs = [];
  const selfUpdates = [];
  const server = await fakeConsole(t, {
    updateSelf: async (options) => { selfUpdates.push(options); return { release: path.dirname(server.socketPath), version: '0.6.0', published: true }; },
    upgrade: async (target, options) => {
      jobs.push([target, options]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { apps: ['superagent-beta'], skipped: [], upgraded: ['superagent-beta'], release: '/r/0.6.0' };
    },
    notifyOwners: async () => ['beta'],
  });
  // A key added to secrets.env, or exported here, since the console started.
  const result = await run(server, ['beta', '--wait'], { ARK_API_KEY: 'sk-exported-here' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(selfUpdates, [{ upgrade: true }]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0][0], 'beta');
  // The job restarts the apps in this command's environment, and no word of
  // what was published is needed from here: the console remembers it.
  assert.equal(jobs[0][1].pm2Env.ARK_API_KEY, 'sk-exported-here');
  assert.deepEqual(Object.keys(jobs[0][1]), ['pm2Env']);
  assert.match(result.stdout, /^Published 0\.6\.0; the console now runs it/);
  assert.match(result.stdout, /Job \S+ succeeded: superagent-beta ready; told the owner of beta \(\/r\/0\.6\.0\)\n$/);
});

test('without --wait upgrade returns once the job is accepted; --wait exits 1 on a failed job', { skip: !posix || !capabilities.upgrade }, async (t) => {
  let finish;
  let fail = false;
  const server = await fakeConsole(t, {
    upgrade: async () => {
      if (fail) throw new Error('superagent-beta is not online');
      await new Promise((resolve) => { finish = resolve; });
      return {};
    },
  });
  const accepted = await run(server, []);
  assert.equal(accepted.code, 0);
  assert.match(accepted.stdout, /Job (\S+) accepted by the console; ovsa job \1 shows how it went, or add --wait to follow it\n$/);
  finish();
  await server.idle();

  fail = true;
  const failed = await run(server, ['--wait']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^Job \S+ failed: superagent-beta is not online\n$/);
});

test('restart --wait hands the restart to the console as a job; a bare restart targets all', { skip: !posix || !capabilities.console }, async (t) => {
  const restarts = [];
  const server = await fakeConsole(t, {
    updateSelf: async () => ({ release: path.dirname(server.socketPath) }),
    restart: async (target) => { restarts.push(target); return { apps: ['superagent-beta'], release: '/r' }; },
  });
  const stdout = sink();
  const options = { socketPath: server.socketPath, stdout, stderr: sink(), pollIntervalMs: 5 };
  assert.equal(await consoleRestartCommand('beta', { ...options, wait: true }), 0);
  assert.match(stdout.text, /Job \S+ succeeded: superagent-beta ready \(\/r\)\n$/);
  await server.idle();
  assert.equal(await consoleRestartCommand(undefined, options), 0);
  await server.idle();
  assert.deepEqual(restarts, ['beta', 'all']);
});

test('the blocking step waits for the restarted console and starts one that does not answer', { skip: !posix }, async (t) => {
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

  const state = await prepareConsole({
    socketPath, upgrade: true, restartDirect: () => assert.fail('it answers'), readyOptions: { attempts: 10, intervalMs: 1 },
  });
  assert.equal(state.release, '/r/0.6.0');
  assert.equal(readyPolls, 3);

  // Nothing listens: start the console directly, then ask again.
  const started = [];
  const missing = path.join(dir, 'none.sock');
  await assert.rejects(prepareConsole({ socketPath: missing, restartDirect: async () => started.push('console') }), /not reachable/);
  assert.deepEqual(started, ['console']);
});

test('the console failure names whether the socket is missing or silent', { skip: !posix }, async (t) => {
  const dir = socketDir(t);
  // No socket at all: the console is not running.
  await assert.rejects(
    prepareConsole({ socketPath: path.join(dir, 'none.sock'), restartDirect: async () => {} }),
    /does not exist/,
  );
  // A path nobody listens on: it exists, but nothing answers on it.
  const silent = path.join(dir, 'silent.sock');
  fs.writeFileSync(silent, '');
  await assert.rejects(
    prepareConsole({ socketPath: silent, restartDirect: async () => {} }),
    /nothing answers on the socket/,
  );
});

test('after starting the console directly the command does not ask it to restart again', { skip: !posix }, async (t) => {
  const dir = socketDir(t);
  const socketPath = path.join(dir, 'u.sock');
  const bodies = [];
  const fake = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ release: '/r/0.6.0', pid: 300, restarting: false, published: false }));
    });
  });
  t.after(() => fake.close());
  const started = [];
  // `ovsa restart console` with nothing listening: PM2 starts it from the
  // installed release, which is the restart that was asked for.
  const state = await prepareConsole({
    socketPath,
    restart: true,
    env: { PATH: '/bin' },
    restartDirect: async () => { started.push('console'); await new Promise((resolve) => fake.listen(socketPath, resolve)); },
  });
  assert.equal(state.release, '/r/0.6.0');
  assert.deepEqual(started, ['console']);
  assert.deepEqual(bodies, [{ upgrade: false, restart: false, env: { PATH: '/bin' } }]);
});

test('a self-restart that does not take is started directly once, without publishing again', { skip: !posix }, async (t) => {
  const dir = socketDir(t);
  const socketPath = path.join(dir, 'u.sock');
  const bodies = [];
  let started = false;
  const fake = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      // The old process keeps answering: its replacement never came.
      if (request.url === '/ready') return send(200, { status: started ? 'ready' : 'restarting', pid: 100, release: '/r/0.5.0' });
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (!started) return send(200, { release: '/r/0.6.0', pid: 100, restarting: true, published: true, version: '0.6.0' });
      return send(200, { release: '/r/0.6.0', pid: 200, restarting: false, published: false, version: '0.6.0' });
    });
  });
  await new Promise((resolve) => fake.listen(socketPath, resolve));
  t.after(() => fake.close());
  let directs = 0;
  const state = await prepareConsole({
    socketPath, upgrade: true, restartDirect: async () => { directs += 1; started = true; }, readyOptions: { attempts: 3, intervalMs: 1 },
  });
  assert.equal(directs, 1);
  assert.deepEqual(bodies, [{ upgrade: true, restart: false }, { upgrade: false, restart: false }]);
  // What the first answer published is what the command reports.
  assert.equal(state.published, true);
  assert.equal(state.version, '0.6.0');
  assert.equal(state.pid, 200);
});

test('a console stuck restarting is waited for, then started directly once', { skip: !posix }, async (t) => {
  const dir = socketDir(t);
  const socketPath = path.join(dir, 'u.sock');
  let started = false;
  const fake = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    request.resume();
    request.on('end', () => {
      if (request.url === '/ready') return send(200, { status: 'restarting', pid: 100 });
      if (!started) return send(503, { error: 'the console is restarting; try again in a moment', pid: 100 });
      return send(200, { release: '/r/0.6.0', pid: 200, restarting: false });
    });
  });
  await new Promise((resolve) => fake.listen(socketPath, resolve));
  t.after(() => fake.close());
  let directs = 0;
  const state = await prepareConsole({
    socketPath, restartDirect: async () => { directs += 1; started = true; }, readyOptions: { attempts: 3, intervalMs: 1 },
  });
  assert.equal(directs, 1);
  assert.equal(state.pid, 200);

  // One that never recovers fails with what happened, after one direct start.
  started = false;
  let again = 0;
  await assert.rejects(prepareConsole({
    socketPath, restartDirect: async () => { again += 1; }, readyOptions: { attempts: 2, intervalMs: 1 },
  }), /keeps restarting/);
  assert.equal(again, 1);
});

test('ovsa job reports a job, follows it with --wait, and refuses what is not a job id', { skip: !posix || !capabilities.console }, async (t) => {
  let finish;
  const server = await fakeConsole(t, {
    upgradeAvailable: false,
    updateSelf: async ({ upgrade }) => {
      assert.equal(upgrade, false);
      return { release: path.dirname(server.socketPath) };
    },
    restart: async () => {
      await new Promise((resolve) => { finish = resolve; });
      return { apps: ['superagent-beta'], release: '/r/0.6.0' };
    },
  });
  const accepted = sink();
  assert.equal(await consoleRestartCommand('beta', { socketPath: server.socketPath, stdout: accepted, stderr: sink() }), 0);
  const [, jobId] = /Job (\S+) accepted/.exec(accepted.text);
  const options = () => ({ socketPath: server.socketPath, stdout: sink(), stderr: sink(), pollIntervalMs: 5 });

  const running = options();
  assert.equal(await jobCommand(jobId, running), 0);
  assert.match(running.stdout.text, new RegExp(`^Job ${jobId} \\(restart beta\\) is still running, since \\S+; add --wait to follow it\\n$`));

  const waiting = options();
  const followed = jobCommand(jobId, { ...waiting, wait: true });
  setTimeout(() => finish(), 20);
  assert.equal(await followed, 0);
  assert.match(waiting.stdout.text, new RegExp(`^Job ${jobId} succeeded: superagent-beta ready \\(/r/0\\.6\\.0\\)\\n$`));

  await assert.rejects(jobCommand('zz-00000000', options()), /has no job zz-00000000/);
  await assert.rejects(jobCommand('../v1/updater', options()), /not a job id/);
});

test('upgrade is refused where automatic upgrades are unavailable', { skip: capabilities.upgrade }, async () => {
  const stderr = sink();
  assert.equal(await upgradeCommand(['beta'], { stdout: sink(), stderr }), 1);
  assert.match(stderr.text, /not available on this platform/);
});
