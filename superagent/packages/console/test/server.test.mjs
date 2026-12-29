// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
// The console runs on Windows too, through the PowerShell installer a Windows
// release ships, so this suite runs there. Only the cases that need a socket
// file, a POSIX shell or the deploy-directory lock stay POSIX-only, and they say
// so with `skip: process.platform === 'win32'`.
const test = (name, ...rest) => {
  const fn = rest.pop();
  const options = typeof rest[0] === 'object' && rest[0] !== null ? rest[0] : {};
  return nodeTest(name, options, fn);
};

// Windows makes a directory link a junction (no privilege needed), which is what
// the installer writes for current/rollback; POSIX uses a plain directory symlink.
const linkDir = (target, at) => symlink(target, at, process.platform === 'win32' ? 'junction' : 'dir');
import { fileURLToPath } from 'node:url';

process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON = JSON.stringify({
  alpha: {
    app: 'superagent-alpha',
    readyUrl: 'http://127.0.0.1:3738/ready',
  },
  beta: {
    app: 'superagent-beta',
    readyUrl: 'http://127.0.0.1:3740/ready',
  },
});
const {
  cleanPm2ControlEnv,
  createUpgradeServer,
  installedPublication,
  publishLatest,
  restartApps,
  scheduleConsoleRestart,
  stopApps,
  upgradeInstalled,
  upgradeTarget,
} = await import('../src/server.mjs');
const { pagePm2Env } = await import('../src/pm2.mjs');
const { PUBLICATION_RECORD, readPublication, recordPublication } = await import('../src/publication-record.mjs');
const { configuredAgents, notifyJobOwners, restartNotices, upgradeNotices } = await import('../src/owner-notices.mjs');

async function fixtureTempRoot(prefix) {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function fixtureRelease() {
  const root = await fixtureTempRoot('superagent-console-test-');
  const base = path.join(root, 'superagent');
  const release = path.join(base, 'releases', '0.4.0-test');
  await mkdir(release, { recursive: true });
  await writeFile(path.join(release, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  await linkDir(release, path.join(base, 'current'));
  return { root, release, releaseLink: path.join(base, 'current') };
}

function useFixtureRelease(fixture) {
  return async () => ({
    release: fixture.release,
    commit: '1111111111111111111111111111111111111111',
    published: false,
  });
}

async function fixtureAppRelease(fixture, name, entryRelative) {
  const release = path.join(path.dirname(fixture.release), name);
  const entry = path.join(release, entryRelative);
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, '');
  await writeFile(path.join(release, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  return { release, entry, config: path.join(release, 'ecosystem.config.cjs') };
}

function replacePm2Harness({ app, initialEntry, entriesByConfig }) {
  let activeEntry = initialEntry;
  const events = [];

  return {
    events,
    get activeEntry() { return activeEntry; },
    execFileImpl: async (_command, args) => {
      events.push(['pm2', ...args]);
      const [operation] = args;
      if (operation === 'jlist') {
        return {
          stdout: JSON.stringify(activeEntry ? [{
            name: app,
            pm2_env: { status: 'online', pm_exec_path: activeEntry },
          }] : []),
        };
      }
      if (operation === 'delete') {
        assert.equal(args[1], app);
        activeEntry = null;
        return { stdout: '' };
      }
      if (operation === 'start' || operation === 'startOrReload') {
        const nextEntry = entriesByConfig.get(args[1]);
        assert.ok(nextEntry, `unexpected ecosystem config: ${args[1]}`);
        assert.deepEqual(args.slice(2), ['--only', app, '--update-env']);
        // Model PM2's problematic behavior: startOrReload preserves the old
        // pm_exec_path when an app with the same name already exists.
        if (operation === 'start' || !activeEntry) activeEntry = nextEntry;
        return { stdout: '' };
      }
      if (operation === 'save') return { stdout: '' };
      throw new Error(`unexpected PM2 operation: ${operation}`);
    },
  };
}

function request(socketPath, method, urlPath, body = null, extraHeaders = {}, extra = {}) {
  const payload = body === null ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      socketPath,
      path: urlPath,
      method,
      headers: { 'content-length': Buffer.byteLength(payload), ...extraHeaders },
      ...extra,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    outgoing.once('error', reject);
    outgoing.end(payload);
  });
}
const post = (socketPath, body, extraHeaders = {}, urlPath = '/v1/jobs') => request(socketPath, 'POST', urlPath, body, extraHeaders);
const get = (socketPath, urlPath, body = null, extra = {}) => request(socketPath, 'GET', urlPath, body, {}, extra);

test('upgradeTarget cold-starts only the allowlisted Beta app from current release', async () => {
  const fixture = await fixtureRelease();
  const calls = [];
  let jlistCalls = 0;
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'jlist') {
        jlistCalls += 1;
        return {
          stdout: JSON.stringify(jlistCalls === 1 ? [] : [{
            name: 'superagent-beta',
            pm2_env: { status: 'online', pm_exec_path: daemonEntry },
          }]),
        };
      }
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home', PATH: '/safe-bin' },
  });

  assert.equal(result.app, 'superagent-beta');
  assert.equal(result.release, fixture.release);
  assert.deepEqual(calls, [
    {
      command: '/fake/pm2',
      args: ['jlist'],
      options: {
        timeout: 30_000,
        env: { HOME: '/safe-home', PATH: '/safe-bin' },
      },
    },
    {
      command: '/fake/pm2',
      args: [
        'start',
        path.join(fixture.release, 'ecosystem.config.cjs'),
        '--only',
        'superagent-beta',
        '--update-env',
      ],
      options: {
        timeout: 60_000,
        env: { HOME: '/safe-home', PATH: '/safe-bin' },
      },
    },
    {
      command: '/fake/pm2',
      args: ['jlist'],
      options: {
        timeout: 1_000,
        env: { HOME: '/safe-home', PATH: '/safe-bin' },
      },
    },
    {
      command: '/fake/pm2',
      args: ['save'],
      options: {
        timeout: 30_000,
        env: { HOME: '/safe-home', PATH: '/safe-bin' },
      },
    },
  ]);
});

test('upgrade all rolls both daemons from one ecosystem config', async () => {
  const fixture = await fixtureRelease();
  // The apps run the previous release; an app already on the published one is a
  // no-op and has its own case.
  const older = path.join(path.dirname(fixture.release), '0.3.0-test');
  const targetDaemon = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  const olderDaemon = path.join(older, 'packages', 'daemon', 'src', 'main.mjs');
  for (const entry of [targetDaemon, olderDaemon]) {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '');
  }
  await writeFile(path.join(older, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  const calls = [];
  const fetches = [];
  const moved = new Set();
  const entryFor = (app) => (moved.has(app) ? targetDaemon : olderDaemon);
  const processesFor = () => ['superagent-alpha', 'superagent-beta'].map((name) => ({
    name, pm2_env: { status: 'online', pm_exec_path: entryFor(name) },
  }));
  const result = await upgradeTarget('all', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (_command, args) => {
      calls.push(args);
      if (args[0] === 'start') moved.add(args[3]);
      return { stdout: args[0] === 'jlist' ? JSON.stringify(processesFor()) : '' };
    },
    fetchImpl: async (url) => { fetches.push(url); return { ok: true }; },
    readyOptions: { attempts: 1, intervalMs: 0 },
  });

  assert.deepEqual(result.apps, ['superagent-alpha', 'superagent-beta']);
  assert.deepEqual(
    calls.filter((args) => args[0] === 'start').map((args) => [args[1], args[3]]),
    [
      [path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-alpha'],
      [path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-beta'],
    ],
  );
  assert.ok(!calls.some((args) => args[0] === 'startOrReload'));
  for (const app of ['superagent-alpha', 'superagent-beta']) {
    assert.ok(calls.some((args) => args[0] === 'delete' && args[1] === app));
  }
  assert.deepEqual(fetches, [
    'http://127.0.0.1:3738/ready',
    'http://127.0.0.1:3740/ready',
  ]);
  assert.deepEqual(calls.at(-1), ['save']);
});

test('upgrade all removes only stale daemon apps owned by the managed releases directory', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  const webEntry = path.join(fixture.release, 'packages', 'web', 'src', 'main.mjs');
  const foreignEntry = path.join(fixture.root, 'foreign', 'main.mjs');
  for (const entry of [daemonEntry, webEntry, foreignEntry]) {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '');
  }
  let processes = [
    { name: 'superagent-alpha', pm2_env: { status: 'online', pm_exec_path: daemonEntry } },
    { name: 'superagent-beta', pm2_env: { status: 'online', pm_exec_path: daemonEntry } },
    { name: 'superagent-web', pm2_env: { status: 'online', pm_exec_path: webEntry } },
    { name: 'superagent-retired', pm2_env: { status: 'online', pm_exec_path: daemonEntry } },
    { name: 'superagent-foreign', pm2_env: { status: 'online', pm_exec_path: foreignEntry } },
    { name: 'unrelated-service', pm2_env: { status: 'online', pm_exec_path: daemonEntry } },
  ];
  const deleted = [];

  const result = await upgradeTarget('all', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (_command, args) => {
      const [operation] = args;
      if (operation === 'jlist') return { stdout: JSON.stringify(processes) };
      if (operation === 'delete') {
        deleted.push(args[1]);
        processes = processes.filter((row) => row.name !== args[1]);
        return { stdout: '' };
      }
      if (operation === 'start') {
        const app = args[3];
        processes.push({
          name: app,
          pm2_env: {
            status: 'online',
            pm_exec_path: daemonEntry,
          },
        });
        return { stdout: '' };
      }
      if (operation === 'save') return { stdout: '' };
      throw new Error(`unexpected PM2 operation: ${operation}`);
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  });

  // superagent-web is what a release from before the console left running.
  assert.deepEqual(result.removedApps, ['superagent-web', 'superagent-retired']);
  assert.ok(deleted.includes('superagent-retired'));
  assert.ok(!deleted.includes('superagent-foreign'));
  assert.ok(!deleted.includes('unrelated-service'));
  assert.ok(processes.some((row) => row.name === 'superagent-foreign'));
  assert.ok(processes.some((row) => row.name === 'unrelated-service'));
});

test('PM2 control commands discard metadata inherited from a managed caller', () => {
  assert.deepEqual(cleanPm2ControlEnv({
    HOME: '/safe-home',
    PATH: '/safe-bin',
    PM2_HOME: '/safe-pm2',
    LANG: 'C.UTF-8',
    name: 'ov-superagent',
    pm_id: '28',
    pm_exec_path: '/old/release/main.mjs',
    cwd: '/old/release',
    OV_SUPERAGENT_LARK_PROFILE: 'secret-profile',
    OV_SUPERAGENT_CONFIG: '/safe-home/custom/config.json',
    OV_SUPERAGENT_LOG_LEVEL: 'debug',
    ARK_API_KEY: 'system-only-secret',
    OV_SUPERAGENT_IGNORED_SENDER_IDS: '',
  }), {
    HOME: '/safe-home',
    PATH: '/safe-bin',
    PM2_HOME: '/safe-pm2',
    LANG: 'C.UTF-8',
    OV_SUPERAGENT_CONFIG: '/safe-home/custom/config.json',
    OV_SUPERAGENT_LOG_LEVEL: 'debug',
    ARK_API_KEY: 'system-only-secret',
    OV_SUPERAGENT_IGNORED_SENDER_IDS: '',
  });
});

test('upgradeTarget replaces an app whose PM2 exec path belongs to an old release', async () => {
  const fixture = await fixtureRelease();
  const entryRelative = path.join('packages', 'daemon', 'src', 'main.mjs');
  const previous = await fixtureAppRelease(fixture, '0.4.0-previous', entryRelative);
  const currentEntry = path.join(fixture.release, entryRelative);
  await mkdir(path.dirname(currentEntry), { recursive: true });
  await writeFile(currentEntry, '');
  const currentConfig = path.join(fixture.release, 'ecosystem.config.cjs');
  const pm2 = replacePm2Harness({
    app: 'superagent-beta',
    initialEntry: previous.entry,
    entriesByConfig: new Map([
      [currentConfig, currentEntry],
      [previous.config, previous.entry],
    ]),
  });

  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    execFileImpl: pm2.execFileImpl,
    fetchImpl: async (url) => {
      pm2.events.push(['ready', url, pm2.activeEntry]);
      return { ok: true };
    },
    readyOptions: { attempts: 1, intervalMs: 0 },
  });

  assert.equal(result.status, 'ready');
  assert.equal(pm2.activeEntry, currentEntry);
  assert.deepEqual(pm2.events, [
    ['pm2', 'jlist'],
    ['pm2', 'delete', 'superagent-beta'],
    ['pm2', 'start', currentConfig, '--only', 'superagent-beta', '--update-env'],
    ['pm2', 'jlist'],
    ['ready', 'http://127.0.0.1:3740/ready', currentEntry],
    ['pm2', 'save'],
  ]);
});

test('upgrade reconciles an unacknowledged PM2 delete', async t => {
  for (const state of ['absent', 'stopping', 'online', 'unreadable']) {
    await t.test(state, async () => {
      const fixture = await fixtureRelease();
      const entry = path.join('packages', 'daemon', 'src', 'main.mjs');
      const previous = await fixtureAppRelease(fixture, 'previous', entry);
      const current = path.join(fixture.release, entry);
      await mkdir(path.dirname(current), { recursive: true });
      await writeFile(current, '');
      const app = 'superagent-beta';
      const pm2 = replacePm2Harness({
        app, initialEntry: previous.entry,
        entriesByConfig: new Map([[path.join(fixture.release, 'ecosystem.config.cjs'), current]]),
      });
      let deletes = 0;
      let pending = state === 'stopping';
      const result = upgradeTarget('beta', {
        releaseLink: fixture.releaseLink,
        publishReleaseImpl: useFixtureRelease(fixture),
        execFileImpl: async (command, args) => {
          if (args[0] === 'delete') {
            deletes++;
            if (state === 'absent' || pending) await pm2.execFileImpl(command, args);
            throw new Error('delete timed out');
          }
          if (deletes && args[0] === 'jlist') {
            if (state === 'unreadable') return { stdout: '' };
            if (pending) {
              pending = false;
              return { stdout: JSON.stringify([{ name: app, pm2_env: { status: 'stopping' } }]) };
            }
          }
          return pm2.execFileImpl(command, args);
        },
        fetchImpl: async () => ({ ok: true }),
      });
      if (state === 'online' || state === 'unreadable') {
        await assert.rejects(result, /delete timed out/);
        assert.equal(pm2.activeEntry, previous.entry);
        assert.ok(!pm2.events.some(event => event[1] === 'start'));
      } else {
        assert.equal((await result).status, 'ready');
        assert.equal(pm2.activeEntry, current);
        assert.equal(pm2.events.filter(event => event[1] === 'start').length, 1);
      }
      assert.equal(deletes, 1);
    });
  }
});

test('failed replacement restores the app from the release that owned its old exec path', async () => {
  const fixture = await fixtureRelease();
  const entryRelative = path.join('packages', 'daemon', 'src', 'main.mjs');
  const previous = await fixtureAppRelease(fixture, '0.4.0-previous', entryRelative);
  const currentEntry = path.join(fixture.release, entryRelative);
  await mkdir(path.dirname(currentEntry), { recursive: true });
  await writeFile(currentEntry, '');
  const currentConfig = path.join(fixture.release, 'ecosystem.config.cjs');
  const pm2 = replacePm2Harness({
    app: 'superagent-beta',
    initialEntry: previous.entry,
    entriesByConfig: new Map([
      [currentConfig, currentEntry],
      [previous.config, previous.entry],
    ]),
  });

  await assert.rejects(upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    execFileImpl: pm2.execFileImpl,
    fetchImpl: async (url) => {
      pm2.events.push(['ready', url, pm2.activeEntry]);
      return { ok: pm2.activeEntry === previous.entry, status: 503 };
    },
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), /did not become ready/);

  assert.equal(pm2.activeEntry, previous.entry);
  assert.deepEqual(pm2.events.filter((event) => event[1] !== 'save'), [
    ['pm2', 'jlist'],
    ['pm2', 'delete', 'superagent-beta'],
    ['pm2', 'start', currentConfig, '--only', 'superagent-beta', '--update-env'],
    ['pm2', 'jlist'],
    ['ready', 'http://127.0.0.1:3740/ready', currentEntry],
    ['pm2', 'delete', 'superagent-beta'],
    ['pm2', 'start', previous.config, '--only', 'superagent-beta', '--update-env'],
    ['ready', 'http://127.0.0.1:3740/ready', previous.entry],
  ]);
});

test('upgradeTarget rejects arbitrary targets before running PM2', async () => {
  let called = false;
  await assert.rejects(
    upgradeTarget('anything', { execFileImpl: async () => { called = true; } }),
    /target must be one of/,
  );
  assert.equal(called, false);
});

test('upgradeTarget rejects inherited object property names as targets', async () => {
  await assert.rejects(upgradeTarget('toString'), /target must be one of/);
});

test('upgradeTarget rechecks the target after acquiring the deploy lock', { skip: process.platform === 'win32' }, async () => {
  const fixture = await fixtureRelease();
  const original = process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON;
  let published = false;
  try {
    const pending = upgradeTarget('beta', {
      releaseLink: fixture.releaseLink,
      publishReleaseImpl: async () => { published = true; throw new Error('should not publish'); },
    });
    // mkdir yields; removal can finish before the upgrade acquires its lock.
    const next = JSON.parse(original);
    delete next.beta;
    process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON = JSON.stringify(next);
    await assert.rejects(pending, /target must be one of/);
    assert.equal(published, false);
    await mkdir(path.join(path.dirname(fixture.releaseLink), 'deploy.lock'));
  } finally {
    process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON = original;
  }
});

test('upgradeTarget shares the deploy lock with the installer', { skip: process.platform === 'win32' }, async () => {
  const fixture = await fixtureRelease();
  await mkdir(path.join(path.dirname(fixture.releaseLink), 'deploy.lock'));
  let called = false;
  await assert.rejects(
    upgradeTarget('beta', {
      releaseLink: fixture.releaseLink,
      execFileImpl: async () => { called = true; },
    }),
    /another ov-superagent deploy or upgrade is running/,
  );
  assert.equal(called, false);
});

test('upgradeTarget publishes upstream before rolling the target', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const order = [];
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async ({ baseDir }) => {
      order.push(['publish', baseDir]);
      return {
        release: fixture.release,
        commit: '2222222222222222222222222222222222222222',
        published: true,
      };
    },
    execFileImpl: async (_command, args) => {
      order.push(['pm2', args[0]]);
      return {
        stdout: args[0] === 'jlist'
          ? JSON.stringify([{
            name: 'superagent-beta',
            pm2_env: { status: 'online', pm_exec_path: daemonEntry },
          }])
          : '',
      };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  });

  assert.deepEqual(order[0], ['publish', path.dirname(fixture.releaseLink)]);
  assert.equal(order[1][0], 'pm2');
  assert.equal(result.commit, '2222222222222222222222222222222222222222');
  assert.equal(result.published, true);
});

test('the console replaces itself after an upgrade that moved it to another release', async () => {
  const fixture = await fixtureRelease();
  const older = path.join(path.dirname(fixture.release), '0.3.0-test');
  const daemonEntry = path.join(older, 'packages', 'daemon', 'src', 'main.mjs');
  const targetEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  for (const entry of [daemonEntry, targetEntry]) {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '');
  }
  await writeFile(path.join(older, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  let restartedApp = false;
  const restarts = [];
  const options = {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({ release: fixture.release, commit: 'c', version: '0.5.0', published: true }),
    execFileImpl: async (_command, args) => {
      if (args[0] === 'start') restartedApp = true;
      return {
        stdout: args[0] === 'jlist'
          ? JSON.stringify([{ name: 'superagent-beta', pm2_env: { status: 'online', pm_exec_path: restartedApp ? targetEntry : daemonEntry } }])
          : '',
      };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    restartSelfImpl: (request) => restarts.push(request.release),
  };
  // Running from an older release: schedule the replacement.
  const moved = await upgradeTarget('beta', { ...options, selfEntry: path.join(fixture.root, 'old', 'server.mjs') });
  assert.equal(moved.restartsConsole, true);
  assert.deepEqual(restarts, [fixture.release]);
  // Already on the current release: nothing to replace.
  const consoleEntry = path.join(fixture.release, 'packages', 'console', 'src', 'server.mjs');
  await mkdir(path.dirname(consoleEntry), { recursive: true });
  await writeFile(consoleEntry, '');
  const same = await upgradeTarget('beta', { ...options, selfEntry: consoleEntry });
  assert.equal(same.restartsConsole, false);
  assert.equal(restarts.length, 1);
});

test('the replacement shell outlives the console and starts it from the new release', { skip: process.platform === 'win32' }, (t) => {
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file === '/bin/sh' || existsSync(file));
  const calls = [];
  scheduleConsoleRestart({
    implementation: { supportsShellScripts: true, findExecutable: () => assert.fail('/bin/sh should take precedence over PATH') },
    release: '/superagent/releases/0.5.0',
    pm2Bin: '/superagent/releases/0.4.0/bin/pm2',
    pm2Env: { HOME: '/home/u', PM2_HOME: '/home/u/.ov-superagent/pm2' },
    spawnImpl: (command, args, options) => { calls.push({ command, args, options }); return { unref() {} }; },
  });
  const [{ command, args, options }] = calls;
  assert.equal(command, '/bin/sh');
  // Backgrounded inside the shell, so it is no longer in the console's process tree.
  // superagent-updater first: it is this process when an older release started it.
  assert.match(args[1], /^\(sleep 2; "\$PM2" delete superagent-updater .*; "\$PM2" delete superagent-console .*\) .*&$/);
  assert.match(args[1], /start "\$CONFIG" --only superagent-console --update-env/);
  assert.equal(options.detached, true);
  assert.equal(options.env.CONFIG, '/superagent/releases/0.5.0/ecosystem.config.cjs');
  assert.equal(options.env.PM2, '/superagent/releases/0.4.0/bin/pm2', 'falls back to the running pm2 when the release has none');
  assert.equal(options.env.PM2_HOME, '/home/u/.ov-superagent/pm2');
});

test('the replacement shell uses PATH when /bin/sh is absent', { skip: process.platform === 'win32' }, (t) => {
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file !== '/bin/sh' && existsSync(file));
  const pm2Env = { PATH: '/native' };
  const calls = [];
  scheduleConsoleRestart({
    release: '/superagent/releases/0.5.0',
    pm2Bin: 'pm2',
    pm2Env,
    implementation: {
      supportsShellScripts: true,
      findExecutable(name, env) {
        assert.equal(name, 'sh');
        assert.equal(env, pm2Env);
        return '/native/sh';
      },
    },
    spawnImpl: (command) => { calls.push(command); return { unref() {} }; },
  });
  assert.deepEqual(calls, ['/native/sh']);
});

test('the Windows replacement is a hidden Node worker that outlives the console', async (t) => {
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const release = await realpath(await mkdtemp(path.join(os.tmpdir(), 'superagent-console-win-restart-')));
  t.after(() => fs.rmSync(release, { recursive: true, force: true }));
  await mkdir(path.join(release, 'bin'), { recursive: true });
  await writeFile(path.join(release, 'bin', 'pm2.cmd'), '@echo off\r\n');
  let launcherReleased = false;
  const calls = [];
  scheduleConsoleRestart({
    release,
    pm2Bin: 'fallback-pm2.cmd',
    pm2Env: { PM2_HOME: 'C:\\Users\\u\\.ov-superagent\\pm2' },
    implementation: windows,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return { unref() { launcherReleased = true; } };
    },
  });
  assert.equal(launcherReleased, true);
  const [{ command, args, options }] = calls;
  assert.equal(command, process.execPath);
  assert.equal(args[0], '-e');
  const [, launch, worker, shell, pm2, config] = args;
  assert.equal(shell, process.env.ComSpec || 'cmd.exe');
  assert.equal(pm2, path.join(release, 'bin', 'pm2.cmd'));
  assert.equal(config, path.join(release, 'ecosystem.config.cjs'));
  assert.equal(options.detached, true);
  assert.equal(options.windowsHide, true);
  assert.equal(options.stdio, 'ignore');
  assert.match(launch, /windowsHide: true/);
  assert.match(worker, /windowsHide: true/);
  assert.ok(worker.includes("'/c'"));
  assert.ok(!worker.includes("'/k'"));
});

test('Windows completes the PM2 handoff after console exit with Unicode, spaces and ampersands in the release path', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const release = await mkdtemp(path.join(os.tmpdir(), '控制台 restart & spaces-'));
  t.after(() => rm(release, { recursive: true, force: true, maxRetries: 5 }));
  const bin = path.join(release, 'bin');
  const log = path.join(bin, 'calls.log');
  await mkdir(bin);
  // cmd's echo uses the active code page. Keep the batch file ASCII-only and
  // record the arguments in UTF-8, including paths outside that code page.
  await writeFile(path.join(bin, 'record.cjs'), `
    const args = process.argv.slice(2);
    require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.log'),
      JSON.stringify(args) + '\\n', 'utf8');
    // A missing legacy updater must not stop the restart.
    if (args[1] === 'superagent-updater') process.exitCode = 1;
  `);
  await writeFile(path.join(bin, 'pm2.cmd'), [
    '@echo off',
    '"%TEST_NODE%" "%~dp0record.cjs" %*',
    'exit /b %errorlevel%',
  ].join('\r\n'));
  // The test runner stays alive while polling. Use a short-lived console so
  // the recorded commands also prove the handoff survives its caller's exit.
  const server = new URL('../src/server.mjs', import.meta.url);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { appendFileSync } from 'node:fs';
    const [server, release, log] = process.argv.slice(1);
    const { scheduleConsoleRestart } = await import(server);
    process.once('exit', () => appendFileSync(log, '["console-exit"]\\n'));
    scheduleConsoleRestart({ release, pm2Bin: 'missing-pm2.cmd', pm2Env: process.env });
  `, server.href, release, log], {
    windowsHide: true, timeout: 15_000,
    env: { ...process.env, TEST_NODE: process.execPath, PM2_HOME: release, TEMP: release, TMP: release },
  });
  const deadline = Date.now() + 15_000;
  let calls = [];
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!fs.existsSync(log)) continue;
    const lines = (await readFile(log, 'utf8')).split('\n');
    lines.pop(); // Ignore a partially written final record.
    calls = lines.map((line) => JSON.parse(line));
    if (calls.length >= 5) break;
  }
  assert.deepEqual(calls, [
    ['console-exit'],
    ['delete', 'superagent-updater'],
    ['delete', 'superagent-console'],
    ['start', path.join(release, 'ecosystem.config.cjs'), '--only', 'superagent-console', '--update-env'],
    ['save'],
  ]);
});

test('a Windows console endpoint is one stable named pipe per install directory', async () => {
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const one = windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent', 'updater', { shared: true });
  assert.equal(one, windows.localSocketPath('c:\\users\\alice\\.ov-superagent\\', 'updater', { shared: true }));
  assert.notEqual(one, windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent\\other', 'updater', { shared: true }));
  assert.match(one, /^\\\\.\\pipe\\superagent-updater-[0-9a-f]{24}$/);
  // The per-process nonce stays on the daemon's own action endpoint.
  assert.match(windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent'), /-actions-[0-9a-f]{24}-[0-9a-f]{48}$/);
});

test('the console serves and closes a Windows named pipe', { skip: process.platform !== 'win32' }, async (t) => {
  const { localSocketPath } = await import('../../daemon/src/platform/index.mjs');
  const root = await fixtureTempRoot('superagent-console-pipe-');
  const socketPath = localSocketPath(path.join(os.tmpdir(), 'superagent-console-pipe'), 'updater', { shared: true });
  const tokenPath = path.join(root, 'updater.token');
  const first = await createUpgradeServer({ socketPath, tokenPath, restart: async () => ({}) });
  await assert.rejects(createUpgradeServer({ socketPath, tokenPath }), { code: 'EADDRINUSE' });
  const token = (await readFile(tokenPath, 'utf8')).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  // Knowing the pipe name is not enough to drive the console: the token lives in
  // the install directory, which belongs to this account.
  assert.equal((await post(socketPath, { action: 'restart', target: 'beta' })).status, 403);
  const response = await post(socketPath, { action: 'restart', target: 'beta' }, { 'x-superagent-token': token });
  assert.equal(response.status, 202);
  await first.idle();
  await first.close();
  const again = await createUpgradeServer({ socketPath, tokenPath });
  await again.close();
});

async function jobServer(t, options) {
  // Short: macOS limits a Unix socket path to about 100 bytes.
  const root = await fixtureTempRoot('lud-');
  const upgradeServer = await createUpgradeServer({ socketPath: path.join(root, 'u.sock'), selfRelease: root, ...options });
  t.after(() => upgradeServer.close());
  return upgradeServer;
}

test('a console without automatic upgrades rejects every upgrade entry point and still restarts', { skip: process.platform === 'win32' }, async t => {
  let restarts = 0;
  const server = await jobServer(t, {
    upgradeAvailable: false,
    upgrade: async () => assert.fail('must not upgrade'),
    updateSelf: async () => assert.fail('must not publish'),
    restart: async () => { restarts += 1; return {}; },
  });
  assert.equal(server.jobs.upgradeAvailable, false);
  assert.deepEqual(server.jobs.start('upgrade', 'all'), { refused: 'upgrade_unavailable' });
  for (const [url, body] of [
    ['/v1/jobs', { action: 'upgrade', target: 'all' }],
    ['/v1/upgrade', { target: 'all' }],
    ['/v1/updater', { upgrade: true }],
  ]) {
    assert.deepEqual(await post(server.socketPath, body, {}, url), { status: 403, body: { error: 'upgrade_unavailable' } });
    assert.equal(server.jobs.busy(), null);
  }
  assert.equal((await post(server.socketPath, { action: 'restart', target: 'alpha' })).status, 202);
  await server.idle();
  assert.equal(restarts, 1);
});

test('without automatic upgrades the console can explicitly restart or follow a manually installed release', { skip: process.platform === 'win32' }, async t => {
  for (const moved of [false, true]) {
    let release;
    const restarts = [];
    const server = await jobServer(t, {
      upgradeAvailable: false,
      updateSelf: async ({ upgrade }) => {
        assert.equal(upgrade, false);
        return { release };
      },
      restartSelf: ({ release }) => restarts.push(release),
    });
    release = path.dirname(server.socketPath);
    const request = body => post(server.socketPath, body, {}, '/v1/updater');
    assert.equal((await request({ upgrade: false })).body.restarting, false);
    assert.deepEqual(restarts, []);

    if (moved) release = path.join(release, 'manual-install');
    const result = await request({ upgrade: false, restart: !moved });
    assert.equal(result.status, 200);
    assert.equal(result.body.restarting, true);
    assert.deepEqual(restarts, [release]);
  }
});

test('a job is accepted at once and polled until it ends', { skip: process.platform === 'win32' }, async (t) => {
  const calls = [];
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const upgradeServer = await jobServer(t, {
    restart: async (target) => { calls.push(['restart', target]); await gate; return { apps: ['superagent-beta'], release: '/r' }; },
    upgrade: async (target, options) => { calls.push(['upgrade', target, options]); return { apps: [], release: '/r' }; },
  });
  const accepted = await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.status, 'running');
  const { jobId } = accepted.body;
  assert.equal((await get(upgradeServer.socketPath, `/v1/jobs/${jobId}`)).body.status, 'running');
  assert.equal((await get(upgradeServer.socketPath, '/ready')).body.activeJob, jobId);
  finish();
  await upgradeServer.idle();
  const done = await get(upgradeServer.socketPath, `/v1/jobs/${jobId}`);
  assert.equal(done.body.status, 'succeeded');
  assert.deepEqual(done.body.result, { apps: ['superagent-beta'], release: '/r' });
  assert.ok(done.body.finishedAt);

  const upgrade = await post(upgradeServer.socketPath, { action: 'upgrade', target: 'all' });
  assert.equal(upgrade.status, 202);
  await upgradeServer.idle();
  assert.deepEqual(calls.map((call) => call.slice(0, 2)), [['restart', 'beta'], ['upgrade', 'all']]);
  assert.equal(typeof calls[1][2].pm2Env, 'object');
  assert.equal((await get(upgradeServer.socketPath, '/v1/jobs/0-00000000')).status, 404);
});

test('a job runs pm2 in the caller\'s environment, at the console\'s own location, and never shows it', { skip: process.platform === 'win32' }, async (t) => {
  const seen = [];
  const upgradeServer = await jobServer(t, {
    restart: async (_target, { pm2Env }) => { seen.push(pm2Env); return {}; },
    upgrade: async (_target, { pm2Env }) => { seen.push(pm2Env); return {}; },
  });
  const env = {
    ARK_API_KEY: 'sk-from-the-caller',
    PATH: '/caller/bin',
    HOME: '/somewhere/else',
    PM2_HOME: '/another/pm2',
    UNRELATED_SECRET: 'never-forwarded',
  };
  const { jobId } = (await post(upgradeServer.socketPath, { action: 'restart', target: 'beta', env })).body;
  await upgradeServer.idle();
  assert.equal(seen[0].ARK_API_KEY, 'sk-from-the-caller');
  assert.equal(seen[0].PATH, '/caller/bin');
  // The installation and its pm2 are the console's, whoever asks.
  assert.equal(seen[0].HOME, process.env.HOME);
  assert.equal(seen[0].PM2_HOME, process.env.PM2_HOME);
  assert.equal(seen[0].UNRELATED_SECRET, undefined);
  const job = await get(upgradeServer.socketPath, `/v1/jobs/${jobId}`);
  assert.doesNotMatch(JSON.stringify(job.body), /sk-from-the-caller/);

  // Without one (an older ovsa), the console's own environment, as before.
  await post(upgradeServer.socketPath, { action: 'upgrade', target: 'beta' });
  await upgradeServer.idle();
  assert.deepEqual(seen[1], cleanPm2ControlEnv(process.env));

  for (const bad of [[], 'PATH=/x', { PATH: 1 }]) {
    assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta', env: bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal(seen.length, 2);
});

test('an upgrade job tells the owners how it ended, and a notice that fails does not fail the job', { skip: process.platform === 'win32' }, async (t) => {
  const told = [];
  let outcome = 'ok';
  const upgradeServer = await jobServer(t, {
    upgrade: async () => {
      if (outcome === 'fail') throw new Error('superagent-beta is not online');
      return { apps: ['superagent-beta'], upgraded: ['superagent-beta'], release: '/r/0.6.0' };
    },
    restart: async () => ({}),
    notifyOwners: async (notice) => {
      told.push(notice);
      if (outcome === 'broken') throw new Error('disk full');
      return ['beta'];
    },
  });
  const ok = (await post(upgradeServer.socketPath, { action: 'upgrade', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  const done = (await get(upgradeServer.socketPath, `/v1/jobs/${ok}`)).body;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(done.result.notified, ['beta']);
  assert.equal(told[0].action, 'upgrade');
  assert.equal(told[0].jobId, ok);
  assert.equal(told[0].target, 'beta');
  assert.deepEqual(told[0].result.upgraded, ['superagent-beta']);

  outcome = 'fail';
  const failed = (await post(upgradeServer.socketPath, { action: 'upgrade', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  assert.equal((await get(upgradeServer.socketPath, `/v1/jobs/${failed}`)).body.status, 'failed');
  assert.match(told[1].error.message, /not online/);

  outcome = 'broken';
  const broken = (await post(upgradeServer.socketPath, { action: 'upgrade', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  const kept = (await get(upgradeServer.socketPath, `/v1/jobs/${broken}`)).body;
  assert.equal(kept.status, 'succeeded');
  assert.equal(kept.result.notified, undefined);
});

test('a restart job tells the owners how it ended too, an instance that restarted itself included', { skip: process.platform === 'win32' }, async (t) => {
  const told = [];
  let outcome = 'ok';
  const upgradeServer = await jobServer(t, {
    restart: async () => {
      if (outcome === 'fail') {
        throw Object.assign(new Error('superagent-beta: did not answer /ready'), {
          restarted: [], failed: { 'superagent-beta': 'did not answer /ready' }, version: '0.6.0',
        });
      }
      return { apps: ['superagent-beta'], release: '/r/0.6.0', version: '0.6.0', status: 'ready' };
    },
    notifyOwners: async (notice) => {
      told.push(notice);
      if (outcome === 'broken') throw new Error('disk full');
      return ['beta'];
    },
  });
  const ok = (await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  const done = (await get(upgradeServer.socketPath, `/v1/jobs/${ok}`)).body;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(done.result.notified, ['beta']);
  assert.equal(done.result.release, '/r/0.6.0');
  assert.deepEqual(told[0], {
    action: 'restart', jobId: ok, target: 'beta',
    result: { apps: ['superagent-beta'], release: '/r/0.6.0', version: '0.6.0', status: 'ready' },
  });

  outcome = 'fail';
  const failed = (await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  assert.equal((await get(upgradeServer.socketPath, `/v1/jobs/${failed}`)).body.status, 'failed');
  assert.equal(told[1].action, 'restart');
  assert.deepEqual(told[1].error.failed, { 'superagent-beta': 'did not answer /ready' });

  outcome = 'broken';
  const broken = (await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).body.jobId;
  await upgradeServer.idle();
  const kept = (await get(upgradeServer.socketPath, `/v1/jobs/${broken}`)).body;
  assert.equal(kept.status, 'succeeded');
  assert.equal(kept.result.notified, undefined);
  assert.equal(told.length, 3);
});

test('one job at a time: a second job or a self-update meanwhile gets 409', { skip: process.platform === 'win32' }, async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  let selfUpdates = 0;
  const upgradeServer = await jobServer(t, {
    upgrade: async () => { await gate; return {}; },
    updateSelf: async () => { selfUpdates += 1; return { release: '/elsewhere' }; },
    restartSelf: () => assert.fail('the console must not restart under a running job'),
  });
  const first = await post(upgradeServer.socketPath, { action: 'upgrade', target: 'alpha' });
  const second = await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' });
  assert.equal(second.status, 409);
  assert.equal(second.body.jobId, first.body.jobId);
  const self = await post(upgradeServer.socketPath, { restart: true }, {}, '/v1/updater');
  assert.equal(self.status, 409);
  assert.equal(selfUpdates, 0);
  finish();
  await upgradeServer.idle();
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 202);
});

test('a failed job is reported and the console keeps serving; bad requests start nothing', { skip: process.platform === 'win32' }, async (t) => {
  let calls = 0;
  const upgradeServer = await jobServer(t, {
    restart: async () => { calls += 1; throw new Error('superagent-beta: not ready'); },
  });
  const { jobId } = (await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).body;
  await upgradeServer.idle();
  const job = (await get(upgradeServer.socketPath, `/v1/jobs/${jobId}`)).body;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'superagent-beta: not ready');
  for (const body of [{ action: 'restart', target: '../../oops' }, { action: 'upgrade', target: 'web' }, { action: 'stop', target: 'beta' }]) {
    assert.equal((await post(upgradeServer.socketPath, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(calls, 1);
  assert.equal((await get(upgradeServer.socketPath, '/ready')).body.activeJob, null);
});

test('the blocking self-update publishes, then restarts the console only when it is off that release', { skip: process.platform === 'win32' }, async (t) => {
  const asked = [];
  const restarts = [];
  let release = null;
  const upgradeServer = await jobServer(t, {
    updateSelf: async (options) => { asked.push(options); return { release, version: '0.6.0', published: true }; },
    restartSelf: (request) => restarts.push(request.release),
  });
  const self = (await get(upgradeServer.socketPath, '/ready')).body;
  assert.equal(self.pid, process.pid);
  // Already on that release: answered at once, nothing restarts.
  release = self.release;
  const same = await post(upgradeServer.socketPath, { upgrade: true }, {}, '/v1/updater');
  assert.equal(same.status, 200);
  assert.equal(same.body.restarting, false);
  assert.equal(same.body.version, '0.6.0');
  assert.deepEqual(restarts, []);
  // On another release: restart onto it, and take no work in the meantime.
  release = path.dirname(self.release);
  const moved = await post(upgradeServer.socketPath, { upgrade: true }, {}, '/v1/updater');
  assert.equal(moved.body.restarting, true);
  assert.equal(moved.body.pid, process.pid);
  assert.deepEqual(restarts, [release]);
  assert.deepEqual(asked, [{ upgrade: true }, { upgrade: true }]);
  assert.equal((await get(upgradeServer.socketPath, '/ready')).body.status, 'restarting');
  const refused = await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.pid, process.pid);
});

test('a self-restart that never takes stops blocking the console after the grace period', { skip: process.platform === 'win32' }, async (t) => {
  const restarts = [];
  const upgradeServer = await jobServer(t, {
    updateSelf: async () => ({ release: '/elsewhere' }),
    restartSelf: (request) => restarts.push(request),
    restart: async () => ({}),
    restartGraceMs: 50,
  });
  const env = { ARK_API_KEY: 'sk-caller' };
  assert.equal((await post(upgradeServer.socketPath, { env }, {}, '/v1/updater')).body.restarting, true);
  // The replacement starts pm2 in the caller's environment too.
  assert.equal(restarts[0].pm2Env.ARK_API_KEY, 'sk-caller');
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 503);
  // Still here after the grace period: the restart did not take, so work again.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal((await get(upgradeServer.socketPath, '/ready')).body.status, 'ready');
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 202);
});

test('a self-restart that cannot be scheduled is reported and leaves the console serving', { skip: process.platform === 'win32' }, async (t) => {
  const upgradeServer = await jobServer(t, {
    updateSelf: async () => ({ release: '/elsewhere' }),
    restartSelf: () => { throw new Error('spawn pm2 ENOENT'); },
    restart: async () => ({}),
  });
  const self = await post(upgradeServer.socketPath, {}, {}, '/v1/updater');
  assert.equal(self.status, 502);
  assert.match(self.body.error, /ENOENT/);
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 202);
});

test('an ovsa from before jobs still upgrades in one blocking request', { skip: process.platform === 'win32' }, async (t) => {
  const order = [];
  const told = [];
  const upgradeServer = await jobServer(t, {
    updateSelf: async (options) => { order.push(['publish', options]); return { release: '/elsewhere', version: '0.6.0', published: true }; },
    upgrade: async (target, { pm2Env }) => {
      order.push(['upgrade', target, typeof pm2Env]);
      return { status: 'ready', apps: ['superagent-beta'], skipped: [], upgraded: ['superagent-beta'], release: '/r/0.6.0', published: true };
    },
    restartSelf: ({ release }) => order.push(['restartSelf', release]),
    notifyOwners: async (notice) => { told.push(notice); return ['beta']; },
  });
  const legacy = await post(upgradeServer.socketPath, { target: 'beta' }, {}, '/v1/upgrade');
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.published, true);
  assert.deepEqual(legacy.body.apps, ['superagent-beta']);
  assert.equal(legacy.body.release, '/r/0.6.0');
  // Published first, the apps second, and the console moves only after answering.
  assert.deepEqual(order, [['publish', { upgrade: true }], ['upgrade', 'beta', 'object'], ['restartSelf', '/elsewhere']]);
  assert.equal(told.length, 1);
  assert.equal((await post(upgradeServer.socketPath, { target: 'nobody' }, {}, '/v1/upgrade')).status, 503);
});

test('a legacy upgrade that fails answers 502 and keeps the console where it is', { skip: process.platform === 'win32' }, async (t) => {
  const upgradeServer = await jobServer(t, {
    updateSelf: async () => ({ release: '/elsewhere', published: true }),
    upgrade: async () => { throw new Error('superagent-beta is not online'); },
    restartSelf: () => assert.fail('nothing to move onto'),
    notifyOwners: async () => [],
  });
  assert.equal((await post(upgradeServer.socketPath, { target: 'web' }, {}, '/v1/upgrade')).status, 400);
  const failed = await post(upgradeServer.socketPath, { target: 'beta' }, {}, '/v1/upgrade');
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /not online/);
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 202);
});

test('a restart job replaces every app it names and reports each one that failed', async () => {
  const fixture = await fixtureRelease();
  const events = [];
  const entry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, '');
  const running = new Map([['superagent-beta', { status: 'online', pm_exec_path: entry, kill_timeout: 5000 }]]);
  const options = {
    releaseLink: fixture.releaseLink,
    execFileImpl: async (_command, args) => {
      events.push(args.slice(0, 2).join(' '));
      if (args[0] === 'jlist') return { stdout: JSON.stringify([...running].map(([name, pm2_env]) => ({ name, pm2_env }))) };
      if (args[0] === 'delete') running.delete(args[1]);
      if (args[0] === 'start') {
        if (args[3] === 'superagent-alpha') throw new Error('errored');
        running.set(args[3], { status: 'online', pm_exec_path: entry });
      }
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  };
  // The error says, app by app, which came back and which did not: each
  // owner hears about their own instance (owner-notices.mjs).
  await assert.rejects(restartApps('all', options), (error) => {
    assert.equal(String(error), 'Error: superagent-alpha: errored');
    assert.deepEqual(error.restarted, ['superagent-beta']);
    assert.deepEqual(error.failed, { 'superagent-alpha': 'errored' });
    // No release.json in the fixture: the release directory names the version.
    assert.equal(error.version, '0.4.0-test');
    return true;
  });
  assert.deepEqual(events.filter((event) => /^(delete|start|save)/.test(event)), [
    `start ${path.join(fixture.release, 'ecosystem.config.cjs')}`,
    'delete superagent-beta',
    `start ${path.join(fixture.release, 'ecosystem.config.cjs')}`,
    'save',
  ]);

  await writeFile(path.join(fixture.release, 'release.json'), JSON.stringify({ version: '0.4.0' }));
  assert.deepEqual(await restartApps('beta', options), {
    apps: ['superagent-beta'], release: fixture.release, version: '0.4.0', status: 'ready',
  });
});

test('a start leaves a running app alone and starts a stopped one; a stop stops it and saves the list', async () => {
  const fixture = await fixtureRelease();
  const events = [];
  const entry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, '');
  const running = new Map([
    ['superagent-alpha', { status: 'online', pm_exec_path: entry }],
    ['superagent-beta', { status: 'stopped', pm_exec_path: entry, kill_timeout: 5000 }],
  ]);
  const options = {
    releaseLink: fixture.releaseLink,
    execFileImpl: async (_command, args, settings) => {
      if (args[0] !== 'jlist') events.push([args.slice(0, 2).join(' '), settings.timeout]);
      if (args[0] === 'jlist') return { stdout: JSON.stringify([...running].map(([name, pm2_env]) => ({ name, pm2_env }))) };
      if (args[0] === 'delete') running.delete(args[1]);
      if (args[0] === 'stop') running.get(args[1]).status = 'stopped';
      if (args[0] === 'start') running.set(args[3], { status: 'online', pm_exec_path: entry });
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  };
  assert.deepEqual(await restartApps('all', { ...options, keepOnline: true }), {
    apps: ['superagent-alpha', 'superagent-beta'], skipped: ['superagent-alpha'], release: fixture.release, version: '0.4.0-test', status: 'ready',
  });
  // The stopped entry is replaced, as a restart replaces it; the running app is never touched.
  assert.deepEqual(events.map(([event]) => event), ['delete superagent-beta', `start ${path.join(fixture.release, 'ecosystem.config.cjs')}`, 'save']);

  events.length = 0;
  running.get('superagent-beta').kill_timeout = 5000;
  assert.deepEqual(await stopApps('beta', options), { apps: ['superagent-beta'], stopped: ['superagent-beta'], status: 'stopped' });
  // pm2 is given the app's kill_timeout and a margin to stop it gracefully.
  assert.deepEqual(events, [['stop superagent-beta', 35_000], ['save', 30_000]]);
  assert.equal(running.get('superagent-beta').status, 'stopped');
  assert.equal(running.get('superagent-alpha').status, 'online');

  // An app pm2 does not list has nothing to stop.
  running.delete('superagent-beta');
  assert.deepEqual((await stopApps('beta', options)).stopped, []);
  await assert.rejects(stopApps('console', options), /target must be one of/);
});

test('the console\'s pages start the same jobs without the socket, one at a time', { skip: process.platform === 'win32' }, async (t) => {
  const calls = [];
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const told = [];
  const upgradeServer = await jobServer(t, {
    restart: async (target, { pm2Env }) => { calls.push(['restart', target, pm2Env]); await gate; return { apps: ['superagent-beta'], release: '/r' }; },
    start: async (target) => { calls.push(['start', target]); return { apps: ['superagent-beta'], skipped: [], status: 'ready' }; },
    stop: async (target) => { calls.push(['stop', target]); return { apps: ['superagent-beta'], stopped: ['superagent-beta'], status: 'stopped' }; },
    pageEnv: () => ({ PATH: '/page/bin' }),
    notifyOwners: async (notice) => { told.push(notice.action); return []; },
  });
  const { jobs } = upgradeServer;
  assert.equal(jobs.busy(), null);
  const { job } = jobs.start('restart', 'beta');
  assert.equal(job.status, 'running');
  assert.equal(jobs.busy(), job.id);
  // The socket and the pages share the one slot, and the socket shows the page's job.
  assert.deepEqual(jobs.start('stop', 'alpha'), { refused: 'busy' });
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'alpha' })).status, 409);
  assert.equal((await get(upgradeServer.socketPath, `/v1/jobs/${job.id}`)).body.status, 'running');
  finish();
  await upgradeServer.idle();
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(calls, [['restart', 'beta', { PATH: '/page/bin' }]]);

  jobs.start('stop', 'beta');
  await upgradeServer.idle();
  jobs.start('start', 'beta');
  await upgradeServer.idle();
  assert.deepEqual(calls.slice(1), [['stop', 'beta'], ['start', 'beta']]);
  assert.deepEqual(jobs.list().map((item) => [item.action, item.target, item.status]),
    [['restart', 'beta', 'succeeded'], ['stop', 'beta', 'succeeded'], ['start', 'beta', 'succeeded']]);
  // Every job is offered to the owners' notices; only restart and upgrade have one (owner-notices.mjs).
  assert.deepEqual(told, ['restart', 'stop', 'start']);
  assert.deepEqual(await notifyJobOwners({ action: 'stop', jobId: 'x', target: 'beta', result: {}, agents: new Map([['beta', { dataDir: '/nowhere', name: 'Beta' }]]) }), []);

  // Nothing starts for a target that is not an instance, or an action that is not one.
  assert.throws(() => jobs.start('restart', 'console'), /target must be one of/);
  assert.throws(() => jobs.start('stop', 'all-of-them'), /target must be one of/);
  assert.throws(() => jobs.start('delete', 'beta'), /action must be/);
  assert.equal(jobs.busy(), null);
});

test('an upgrade from a page publishes, rolls the apps, and moves the console only after the job has ended', { skip: process.platform === 'win32' }, async (t) => {
  const order = [];
  let rolling;
  const reached = new Promise((resolve) => { rolling = resolve; });
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const upgradeServer = await jobServer(t, {
    updateSelf: async (options) => { order.push(['publish', options]); return { release: '/elsewhere', version: '0.6.0', published: true }; },
    upgrade: async (target) => {
      order.push(['upgrade', target]);
      rolling();
      await gate;
      return { status: 'ready', apps: ['superagent-beta'], skipped: [], upgraded: ['superagent-beta'], version: '0.6.0', release: '/r/0.6.0' };
    },
    restartSelf: ({ release }) => order.push(['restartSelf', release]),
    notifyOwners: async () => ['beta'],
    pageEnv: () => ({}),
  });
  const { job } = upgradeServer.jobs.start('upgrade', 'beta');
  assert.equal(job.phase, 'publishing');
  await reached;
  assert.equal(job.phase, 'rolling');
  assert.deepEqual(order, [['publish', { upgrade: true }], ['upgrade', 'beta']]);
  finish();
  await upgradeServer.idle();
  assert.equal(job.status, 'succeeded');
  assert.equal(job.result.published, true);
  assert.equal(job.result.restartsConsole, true);
  assert.deepEqual(job.result.notified, ['beta']);
  assert.deepEqual(order.at(-1), ['restartSelf', '/elsewhere']);
  // About to go away: it takes no more work, from a page or the socket.
  assert.equal(upgradeServer.jobs.busy(), 'restarting');
  assert.deepEqual(upgradeServer.jobs.start('restart', 'beta'), { refused: 'restarting' });
  assert.equal((await post(upgradeServer.socketPath, { action: 'restart', target: 'beta' })).status, 503);
});

test('an upgrade from a page rolls nothing onto an older preview, keeps the console when it is on the release, and reports a failed download', { skip: process.platform === 'win32' }, async (t) => {
  let state;
  let upgrades = 0;
  const told = [];
  const root = await fixtureTempRoot('lud-');
  const upgradeServer = await createUpgradeServer({
    socketPath: path.join(root, 'u.sock'),
    selfRelease: root,
    updateSelf: async () => { if (state instanceof Error) throw state; return state; },
    upgrade: async () => { upgrades += 1; return { apps: ['superagent-alpha'], skipped: ['superagent-alpha'], upgraded: [], version: '0.5.0' }; },
    restartSelf: () => assert.fail('the console is already on the release'),
    notifyOwners: async (notice) => { told.push(notice); return []; },
    pageEnv: () => ({}),
  });
  t.after(() => upgradeServer.close());

  state = { release: root, version: '0.5.0', published: false, skippedOlder: true, staleVersion: '0.4.9' };
  const older = upgradeServer.jobs.start('upgrade', 'all').job;
  await upgradeServer.idle();
  assert.equal(older.status, 'succeeded');
  assert.equal(older.result.skippedOlder, true);
  assert.equal(older.result.staleVersion, '0.4.9');
  assert.equal(upgrades, 0);

  state = { release: root, version: '0.5.0', published: false };
  const same = upgradeServer.jobs.start('upgrade', 'alpha').job;
  await upgradeServer.idle();
  assert.equal(same.result.restartsConsole, false);
  assert.deepEqual(same.result.skipped, ['superagent-alpha']);
  assert.equal(upgrades, 1);

  // Nothing was touched, so no owner is told; the console keeps serving.
  state = new Error('release download failed: 503');
  const failed = upgradeServer.jobs.start('upgrade', 'alpha').job;
  await upgradeServer.idle();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /download failed/);
  assert.equal(told.filter((notice) => notice.error).length, 0);
  assert.equal(upgradeServer.jobs.busy(), null);
});

test('a job from a page runs pm2 with what secrets.env says now, not what the console started with', async () => {
  const root = await fixtureTempRoot('superagent-page-env-');
  const secrets = path.join(root, 'secrets.env');
  await writeFile(secrets, 'ARK_API_KEY=sk-saved-since\nNOT_A_DAEMON_FIELD=x\n');
  const own = { HOME: root, PATH: '/bin', OV_SUPERAGENT_SECRETS_FILE: secrets, ARK_API_KEY: 'sk-when-the-console-started', OPENAI_API_KEY: 'sk-only-in-the-environment', UNRELATED: 'dropped' };
  const env = pagePm2Env(own);
  assert.equal(env.ARK_API_KEY, 'sk-saved-since');
  assert.equal(env.OPENAI_API_KEY, 'sk-only-in-the-environment');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.UNRELATED, undefined);
  assert.equal(env.NOT_A_DAEMON_FIELD, undefined);
});

test('a second console cannot unlink the live console socket', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-console-owner-test-');
  const socketPath = path.join(root, 'updater.sock');
  const first = await createUpgradeServer({ socketPath });
  // An unclosed server keeps the test process alive on the socket file.
  t.after(() => first.close());

  await assert.rejects(createUpgradeServer({ socketPath }), /already listening/);
  assert.equal((await get(socketPath, '/ready')).status, 200);
});

test('a console takes its endpoint back after the file is removed', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-console-rebind-');
  const socketPath = path.join(root, 'updater.sock');
  const events = [];
  const upgradeServer = await createUpgradeServer({ socketPath, socketCheckMs: 60_000, log: ({ event }) => events.push(event) });
  t.after(() => upgradeServer.close());
  // What an `rm` or a cleanup script leaves: a process listening on a socket
  // nothing can find, online as far as pm2 knows.
  await fs.promises.rm(socketPath);
  await upgradeServer.checkEndpoint();
  // A fresh connection: a kept-alive one would still reach the old inode.
  assert.equal((await get(socketPath, '/ready', null, { agent: false })).status, 200);
  assert.deepEqual(events, ['console_socket_rebound']);
  assert.deepEqual((await fs.promises.readdir(root)).filter((name) => name.endsWith('~')), []);
});

test('two consoles neither take the endpoint from each other nor remove it on close', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-console-two-');
  const socketPath = path.join(root, 'updater.sock');
  const events = [];
  const first = await createUpgradeServer({ socketPath, socketCheckMs: 60_000, log: ({ event }) => events.push(event) });
  t.after(() => first.close());
  const start = async () => {
    const next = await createUpgradeServer({ socketPath, socketCheckMs: 60_000 });
    t.after(() => next.close());
    return next;
  };
  const endpoint = async () => (await fs.promises.lstat(socketPath)).ino;

  // A console started while the first has lost its name takes the endpoint,
  // and the first leaves it alone, however often it checks.
  await fs.promises.rm(socketPath);
  const second = await start();
  const taken = await endpoint();
  await first.checkEndpoint();
  await first.checkEndpoint();
  assert.equal(await endpoint(), taken);
  assert.deepEqual(events, ['console_socket_taken']);

  // Once the endpoint is free again the first takes it back.
  await second.close();
  await first.checkEndpoint();
  assert.equal((await get(socketPath, '/ready', null, { agent: false })).status, 200);
  assert.deepEqual(events, ['console_socket_taken', 'console_socket_rebound']);

  // Node removes the path a server listened on when it closes: a console that
  // stops after another took the endpoint must not take it along.
  await fs.promises.rm(socketPath);
  await start();
  const third = await endpoint();
  await first.close();
  assert.equal(await endpoint(), third);
  assert.equal((await get(socketPath, '/ready', null, { agent: false })).status, 200);
});

test('a second console names the process that already answers', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-console-named-');
  const socketPath = path.join(root, 'updater.sock');
  const first = await createUpgradeServer({ socketPath });
  t.after(() => first.close());
  await assert.rejects(createUpgradeServer({ socketPath }), new RegExp(`already listening on .* \\(pid ${process.pid}`));
});

// ---- Windows installer publication -----------------------------------------

// Two instances on an older release, a newer release published by the installer,
// and PM2 entries per ecosystem config and app name.
function installerModeFixture() {
  const events = [];
  const entries = new Map();
  const key = (config, app) => `${config}\0${app}`;
  const state = { failStart: null, current: null };
  return {
    events,
    state,
    setEntry(config, app, entry) { entries.set(key(config, app), entry); },
    execFileImpl: async (_command, args) => {
      events.push(['pm2', ...args]);
      const [operation] = args;
      if (operation === 'jlist') {
        return {
          stdout: JSON.stringify([...state.current.entries()].map(([app, entry]) => ({
            name: app,
            pm2_env: { status: 'online', pm_exec_path: entry },
          }))),
        };
      }
      if (operation === 'delete' || operation === 'stop') {
        state.current.delete(args[1]);
        return { stdout: '' };
      }
      if (operation === 'start') {
        const app = args[3];
        if (state.failStart && state.failStart({ app, config: args[1] })) {
          throw new Error(`${app} is not online (status=errored, exit_code=1)`);
        }
        const entry = entries.get(key(args[1], app));
        assert.ok(entry, `unexpected ecosystem config for ${app}: ${args[1]}`);
        state.current.set(app, entry);
        return { stdout: '' };
      }
      if (operation === 'save') return { stdout: '' };
      throw new Error(`unexpected PM2 operation: ${operation}`);
    },
  };
}

test('an installer publication skips the deploy lock the installer takes itself', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  // The installer holds this directory while it runs; the console must not.
  await mkdir(path.join(path.dirname(fixture.releaseLink), 'deploy.lock'));
  const harness = installerModeFixture();
  harness.setEntry(path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-beta', daemonEntry);
  harness.state.current = new Map([['superagent-beta', daemonEntry]]);
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    mode: 'installer',
    publishReleaseImpl: async () => ({
      release: fixture.release,
      commit: 'c',
      version: '0.5.0',
      published: false,
      previousRelease: fixture.release,
      previousVersion: '0.5.0',
    }),
    execFileImpl: harness.execFileImpl,
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.apps, ['superagent-beta']);
  assert.ok(fs.existsSync(path.join(path.dirname(fixture.releaseLink), 'deploy.lock')),
    'the lock the installer owns is left untouched');
});

test('a Windows release that cannot start rolls the publication and the started apps back', async () => {
  const fixture = await fixtureRelease();
  const entryRelative = path.join('packages', 'daemon', 'src', 'main.mjs');
  const newer = await fixtureAppRelease(fixture, '0.5.0-test', entryRelative);
  const oldAlpha = path.join(fixture.release, entryRelative);
  await mkdir(path.dirname(oldAlpha), { recursive: true });
  await writeFile(oldAlpha, '');
  const oldBeta = path.join(fixture.release, entryRelative);
  const newAlpha = path.join(newer.release, entryRelative);
  const newBeta = path.join(newer.release, entryRelative);
  const oldConfig = path.join(fixture.release, 'ecosystem.config.cjs');

  const harness = installerModeFixture();
  harness.setEntry(oldConfig, 'superagent-alpha', oldAlpha);
  harness.setEntry(oldConfig, 'superagent-beta', oldBeta);
  harness.setEntry(newer.config, 'superagent-alpha', newAlpha);
  harness.setEntry(newer.config, 'superagent-beta', newBeta);
  harness.state.current = new Map([
    ['superagent-alpha', oldAlpha],
    ['superagent-beta', oldBeta],
  ]);
  harness.state.failStart = ({ app, config }) => app === 'superagent-beta' && config === newer.config;

  const republished = [];
  await assert.rejects(upgradeTarget('all', {
    releaseLink: fixture.releaseLink,
    mode: 'installer',
    publishReleaseImpl: async () => {
      await rm(fixture.releaseLink);
      await linkDir(newer.release, fixture.releaseLink);
      return {
        release: newer.release,
        commit: 'd',
        version: '0.5.0',
        published: true,
        previousRelease: fixture.release,
        previousVersion: '0.4.0',
      };
    },
    republishPreviousImpl: async (options) => {
      republished.push(options.previousVersion);
      await rm(fixture.releaseLink);
      await linkDir(fixture.release, fixture.releaseLink);
      return { release: fixture.release, version: '0.4.0', published: true };
    },
    execFileImpl: harness.execFileImpl,
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), /rolled back to 0\.4\.0/);

  assert.deepEqual(republished, ['0.4.0']);
  assert.equal(await realpath(fixture.releaseLink), await realpath(fixture.release));
  // Alpha had already started on the new release and is moved back to the old one;
  // beta was restored by the failed start's own rollback.
  const alphaStart = harness.events.filter((event) => event[0] === 'pm2' && event[1] === 'start'
    && event[4] === 'superagent-alpha').map((event) => event[2]);
  assert.deepEqual(alphaStart, [newer.config, oldConfig]);
  assert.equal(harness.state.current.get('superagent-alpha'), oldAlpha);
  assert.equal(harness.state.current.get('superagent-beta'), oldBeta);
});

test('a failed Windows rollback keeps the original failure and says so', async () => {
  const fixture = await fixtureRelease();
  const newer = await fixtureAppRelease(fixture, '0.5.0-test', path.join('packages', 'daemon', 'src', 'main.mjs'));
  const harness = installerModeFixture();
  harness.state.current = new Map();
  harness.state.failStart = () => true;
  await assert.rejects(upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    mode: 'installer',
    publishReleaseImpl: async () => {
      await rm(fixture.releaseLink);
      await linkDir(newer.release, fixture.releaseLink);
      return { release: newer.release, commit: 'd', version: '0.5.0', published: true,
        previousRelease: fixture.release, previousVersion: '0.4.0' };
    },
    republishPreviousImpl: async () => { throw new Error('the release host answered 503'); },
    execFileImpl: harness.execFileImpl,
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), /is not online .*could not be made current again \(the release host answered 503\)/);
});

test('an app already on the published release is left running', async () => {
  const fixture = await fixtureRelease();
  const calls = [];
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({
      release: fixture.release, version: '0.4.0', published: false, previousRelease: null,
    }),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'jlist') {
        return {
          stdout: JSON.stringify([{
            name: 'superagent-beta',
            pm2_env: { status: 'online', pm_exec_path: daemonEntry },
          }]),
        };
      }
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    // The console is already inside this release, so nothing has to replace it.
    selfEntry: path.join(fixture.release, 'packages', 'console', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.deepEqual(result.upgraded, []);
  assert.deepEqual(result.apps, ['superagent-beta']);
  assert.equal(result.restartsConsole, false);
  assert.ok(!calls.some(({ args }) => args[0] === 'start'), 'nothing was started again');
});
test('an app on the published release restarts when the agent CLI it runs on was updated, and an update that fails keeps nothing from upgrading', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const upgrade = (updateRuntimes) => upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({ release: fixture.release, version: '0.4.0', published: false, previousRelease: null }),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (command, args) => ({ stdout: args[0] === 'jlist'
      ? JSON.stringify([{ name: 'superagent-beta', pm2_env: { status: 'online', pm_exec_path: daemonEntry } }]) : '' }),
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    updateRuntimes,
  });
  const runtimes = [{ label: 'Codex', from: '0.141.0', version: '0.177.3', instances: ['beta'] }];
  const moved = await upgrade(async (target, { env }) => { assert.deepEqual([target, env.HOME], ['beta', '/safe-home']); return runtimes; });
  assert.deepEqual([moved.upgraded, moved.skipped, moved.runtimes], [['superagent-beta'], [], runtimes]);
  const failed = await upgrade(async () => { throw new Error('no network'); });
  assert.deepEqual([failed.upgraded, failed.skipped, 'runtimes' in failed], [[], ['superagent-beta'], false]);
});

test('an app on the published release is left running when the console reaches it through a link', async () => {
  const fixture = await fixtureRelease();
  const base = path.dirname(fixture.releaseLink);
  // pm2 records the script path as the installation looked when the app was
  // started: on a host whose home is a link it names the canonical directory,
  // while the console's own path still carries the link.
  const linked = path.join(fixture.root, 'home-link');
  await linkDir(base, linked);
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const calls = [];
  const result = await upgradeTarget('beta', {
    releaseLink: path.join(linked, 'current'),
    publishReleaseImpl: async () => ({
      release: fixture.release, version: '0.4.0', published: false, previousRelease: null,
    }),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (command, args) => {
      calls.push(args);
      if (args[0] === 'jlist') {
        return {
          stdout: JSON.stringify([{
            name: 'superagent-beta',
            pm2_env: { status: 'online', pm_exec_path: daemonEntry },
          }]),
        };
      }
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    selfEntry: path.join(fixture.release, 'packages', 'console', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.deepEqual(result.upgraded, []);
  assert.ok(!calls.some((args) => args[0] === 'delete'), 'the running app was not deleted');
});

test('an upgrade waits past the app\'s kill_timeout before it deletes it', async () => {
  const fixture = await fixtureRelease();
  const newer = await fixtureAppRelease(fixture, '0.5.0-test', path.join('packages', 'daemon', 'src', 'main.mjs'));
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const running = new Map([['superagent-beta', { status: 'online', pm_exec_path: daemonEntry, kill_timeout: 30_000 }]]);
  const waits = [];
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => {
      await rm(fixture.releaseLink);
      await linkDir(newer.release, fixture.releaseLink);
      return {
        release: newer.release, commit: 'e', version: '0.5.0', published: true,
        previousRelease: fixture.release, previousVersion: '0.4.0',
      };
    },
    pm2Bin: '/fake/pm2',
    execFileImpl: async (_command, args, options) => {
      waits.push([args[0], options?.timeout]);
      if (args[0] === 'jlist') {
        return { stdout: JSON.stringify([...running].map(([name, pm2_env]) => ({ name, pm2_env }))) };
      }
      if (args[0] === 'delete') running.delete(args[1]);
      if (args[0] === 'start') running.set(args[3], { status: 'online', pm_exec_path: newer.entry });
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    selfEntry: path.join(newer.release, 'packages', 'console', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.upgraded, ['superagent-beta']);
  // No release.json in the fixture: the release directory names the version.
  assert.deepEqual(result.previousReleases, { 'superagent-beta': '0.4.0-test' });
  // The app's own 30s kill_timeout plus a margin: ending the wait when pm2 does
  // turns its SIGKILL branch, reached at the boundary, into a reported failure.
  assert.deepEqual(waits.filter(([operation]) => operation === 'delete' || operation === 'stop'), [['delete', 60_000]]);
});

test('a no-op for the instances still replaces a console left behind', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const calls = [];
  const restarts = [];
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({
      release: fixture.release, version: '0.4.0', published: false, previousRelease: null,
    }),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (_command, args) => {
      calls.push(args);
      if (args[0] === 'jlist') {
        return {
          stdout: JSON.stringify([{
            name: 'superagent-beta',
            pm2_env: { status: 'online', pm_exec_path: daemonEntry },
          }]),
        };
      }
      return { stdout: '' };
    },
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    restartSelfImpl: (request) => restarts.push(request.release),
    selfEntry: path.join(fixture.root, 'old-release', 'packages', 'console', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.deepEqual(result.upgraded, []);
  assert.equal(result.restartsConsole, true);
  assert.deepEqual(restarts, [fixture.release]);
  assert.ok(!calls.some((args) => args[0] === 'start'), 'the instance was not restarted');
});

test('nothing restarts when the instances and the console are on the target release', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  const restarts = [];
  const result = await upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({
      release: fixture.release, version: '0.4.0', published: false, previousRelease: null,
    }),
    pm2Bin: '/fake/pm2',
    execFileImpl: async (_command, args) => ({
      stdout: args[0] === 'jlist'
        ? JSON.stringify([{ name: 'superagent-beta', pm2_env: { status: 'online', pm_exec_path: daemonEntry } }])
        : '',
    }),
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
    pm2Env: { HOME: '/safe-home' },
    restartSelfImpl: (request) => restarts.push(request.release),
    selfEntry: path.join(fixture.release, 'packages', 'console', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.equal(result.restartsConsole, false);
  assert.deepEqual(restarts, []);
});
// ---- What the blocking step published -------------------------------------

test('a publication is remembered next to current; nothing is recorded when current did not move', async () => {
  const fixture = await fixtureRelease();
  const newer = await fixtureAppRelease(fixture, '0.5.0-test', path.join('packages', 'daemon', 'src', 'main.mjs'));
  const baseDir = path.dirname(fixture.releaseLink);
  await publishLatest({
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => ({ release: fixture.release, version: '0.4.0', published: false, previousRelease: null }),
  });
  assert.equal(await readPublication(baseDir), null);
  await publishLatest({
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: async () => {
      await rm(fixture.releaseLink);
      await linkDir(newer.release, fixture.releaseLink);
      return { release: newer.release, version: '0.5.0', published: true, previousRelease: fixture.release, previousVersion: '0.4.0' };
    },
  });
  const record = await readPublication(baseDir);
  assert.equal(record.release, await realpath(newer.release));
  assert.equal(record.previousRelease, await realpath(fixture.release));
  assert.equal(record.version, '0.5.0');
  assert.equal(record.previousVersion, '0.4.0');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(baseDir, PUBLICATION_RECORD)).mode & 0o777, 0o600);

  // The job rolls onto `current` and knows `current` moved, with no word from the caller.
  const publication = await installedPublication(record)({ baseDir });
  assert.equal(publication.published, true);
  assert.equal(publication.previousRelease, await realpath(fixture.release));
  assert.equal(publication.previousVersion, '0.4.0');
  // A record of some other release says nothing about this one.
  const other = await installedPublication({ ...record, release: fixture.release })({ baseDir });
  assert.equal(other.published, false);
  assert.equal(other.previousRelease, null);
  assert.equal((await installedPublication(null)({ baseDir })).published, false);
});

test('a Windows upgrade job run again after an interrupted ovsa still puts the publication back', async () => {
  const fixture = await fixtureRelease();
  const entryRelative = path.join('packages', 'daemon', 'src', 'main.mjs');
  const newer = await fixtureAppRelease(fixture, '0.5.0-test', entryRelative);
  const oldEntry = path.join(fixture.release, entryRelative);
  await mkdir(path.dirname(oldEntry), { recursive: true });
  await writeFile(oldEntry, '');
  const newEntry = path.join(newer.release, entryRelative);
  const oldConfig = path.join(fixture.release, 'ecosystem.config.cjs');
  const baseDir = path.dirname(fixture.releaseLink);

  // The blocking step of an earlier command published 0.5.0, then that command
  // was stopped before it handed the job over.
  await rm(fixture.releaseLink);
  await linkDir(newer.release, fixture.releaseLink);
  await recordPublication(baseDir, { release: newer.release, previousRelease: fixture.release, version: '0.5.0', previousVersion: '0.4.0' });

  const harness = installerModeFixture();
  for (const app of ['superagent-alpha', 'superagent-beta']) {
    harness.setEntry(oldConfig, app, oldEntry);
    harness.setEntry(newer.config, app, newEntry);
  }
  harness.state.current = new Map([['superagent-alpha', oldEntry], ['superagent-beta', oldEntry]]);
  harness.state.failStart = ({ app, config }) => app === 'superagent-beta' && config === newer.config;

  const republished = [];
  await assert.rejects(upgradeInstalled('all', {
    releaseLink: fixture.releaseLink,
    mode: 'installer',
    republishPreviousImpl: async (options) => {
      republished.push(options.previousVersion);
      await rm(fixture.releaseLink);
      await linkDir(fixture.release, fixture.releaseLink);
      return { release: fixture.release, version: '0.4.0', published: true };
    },
    execFileImpl: harness.execFileImpl,
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), (error) => {
    assert.match(error.message, /rolled back to 0\.4\.0/);
    // The owner's notice names the release the job meant to reach.
    assert.equal(error.targetVersion, '0.5.0-test');
    return true;
  });
  assert.deepEqual(republished, ['0.4.0']);
  assert.equal(await realpath(fixture.releaseLink), await realpath(fixture.release));
  assert.equal(harness.state.current.get('superagent-alpha'), oldEntry);
  // Consumed: a later job does not switch back a publication it did not see fail.
  assert.equal(await readPublication(baseDir), null);
});

test('a job that never reached the release leaves the publication for the retry', { skip: process.platform === 'win32' }, async () => {
  const fixture = await fixtureRelease();
  const baseDir = path.dirname(fixture.releaseLink);
  await recordPublication(baseDir, { release: fixture.release, previousRelease: null, version: '0.4.0' });
  // Another deploy holds the lock.
  await mkdir(path.join(baseDir, 'deploy.lock'));
  await assert.rejects(upgradeInstalled('beta', {
    releaseLink: fixture.releaseLink,
    execFileImpl: async () => assert.fail('nothing runs while another deploy holds the lock'),
  }), /another ov-superagent deploy or upgrade is running/);
  assert.equal((await readPublication(baseDir)).version, '0.4.0');
});

// ---- Telling the owners ----------------------------------------------------

test('an upgrade leaves each upgraded instance a notice its daemon sends the owner', async () => {
  const root = await fixtureTempRoot('superagent-owner-notice-test-');
  const agents = new Map([
    ['alpha', { dataDir: path.join(root, 'alpha'), name: 'Alpha' }],
    ['beta', { dataDir: path.join(root, 'beta'), name: 'beta' }],
  ]);
  const result = {
    upgraded: ['superagent-alpha'],
    skipped: ['superagent-beta'],
    previousReleases: { 'superagent-alpha': '0.5.0', 'superagent-beta': '0.6.0' },
    release: '/r/releases/0.6.0-abc',
    version: '0.6.0',
  };
  const told = await notifyJobOwners({ action: 'upgrade', jobId: 'mxd6vkhq-b7d1f293', target: 'all', result, agents });
  // Beta already ran 0.6.0 and was not restarted: nothing new to tell.
  assert.deepEqual(told, ['alpha']);
  const dir = path.join(root, 'alpha', 'owner-notices');
  assert.deepEqual(fs.readdirSync(dir), ['upgrade-mxd6vkhq-b7d1f293.json']);
  const notice = JSON.parse(await readFile(path.join(dir, 'upgrade-mxd6vkhq-b7d1f293.json'), 'utf8'));
  assert.equal(notice.id, 'upgrade-mxd6vkhq-b7d1f293');
  assert.equal(notice.kind, 'upgrade');
  assert.equal(notice.text, '✅ OpenViking SuperAgent 已升级到 0.6.0（原来是 0.5.0），Alpha 已重启并就绪。');
  // An agent CLI updated with it, or alone on a release that stayed.
  const runtimes = [{ label: 'Codex', from: '0.141.0', version: '0.177.3', instances: ['alpha', 'beta'] }];
  assert.deepEqual(upgradeNotices({ jobId: 'j', target: 'all', agents, result: { ...result, upgraded: ['superagent-alpha', 'superagent-beta'], runtimes } }).map(({ text }) => text), [
    '✅ OpenViking SuperAgent 已升级到 0.6.0（原来是 0.5.0），Codex 已从 0.141.0 更新到 0.177.3，Alpha 已重启并就绪。',
    '✅ Codex 已从 0.141.0 更新到 0.177.3，beta 已重启并就绪。',
  ]);
  assert.ok(Date.parse(notice.createdAt));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, notice.id + '.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(root, 'beta', 'owner-notices')), false);
});

test('a failed upgrade tells the owner of every instance it was for, and how to retry', async () => {
  const agents = new Map([['alpha', { dataDir: '/a', name: 'alpha' }], ['beta', { dataDir: '/b', name: 'beta' }]]);
  const error = Object.assign(new Error('superagent-beta is not online'), { targetVersion: '0.6.0' });
  const all = upgradeNotices({ jobId: 'j-00000000', target: 'all', error, agents });
  assert.deepEqual(all.map((notice) => notice.instanceId), ['alpha', 'beta']);
  assert.equal(all[0].text, '⚠️ OpenViking SuperAgent 升级没有完成（目标版本 0.6.0）：superagent-beta is not online\n'
    + '可以在这台机器上运行 ovsa status 查看各实例，用 ovsa upgrade 重试。');
  assert.deepEqual(upgradeNotices({ jobId: 'j-00000000', target: 'beta', error, agents }).map((notice) => notice.instanceId), ['beta']);
  // An instance no longer in the manifest has no owner to tell.
  assert.deepEqual(upgradeNotices({ jobId: 'j-00000000', target: 'gone', error, agents }), []);
  const long = upgradeNotices({ jobId: 'j-00000000', target: 'beta', error: new Error('x'.repeat(5000)), agents })[0];
  assert.ok(long.text.length < 800);
  assert.doesNotMatch(long.text, /目标版本/);
});

test('a restart leaves each restarted instance a notice that it is back', async () => {
  const root = await fixtureTempRoot('superagent-owner-notice-test-');
  const agents = new Map([
    ['alpha', { dataDir: path.join(root, 'alpha'), name: 'Alpha' }],
    ['beta', { dataDir: path.join(root, 'beta'), name: 'beta' }],
  ]);
  const result = { apps: ['superagent-alpha'], release: '/r/releases/0.6.0-abc', version: '0.6.0', status: 'ready' };
  const told = await notifyJobOwners({ action: 'restart', jobId: 'mxd8pmru-72faf19d', target: 'alpha', result, agents });
  assert.deepEqual(told, ['alpha']);
  const dir = path.join(root, 'alpha', 'owner-notices');
  assert.deepEqual(fs.readdirSync(dir), ['restart-mxd8pmru-72faf19d.json']);
  const notice = JSON.parse(await readFile(path.join(dir, 'restart-mxd8pmru-72faf19d.json'), 'utf8'));
  assert.equal(notice.id, 'restart-mxd8pmru-72faf19d');
  assert.equal(notice.kind, 'restart');
  assert.equal(notice.text, '✅ Alpha 已重启并就绪（OpenViking SuperAgent 0.6.0）。');
  assert.equal(fs.existsSync(path.join(root, 'beta', 'owner-notices')), false);

  // `ovsa restart all`: every instance's owner, the Web has none.
  const all = restartNotices({ jobId: 'j-00000000', target: 'all', result: { ...result, apps: ['superagent-alpha', 'superagent-beta'] }, agents });
  assert.deepEqual(all.map((each) => each.instanceId), ['alpha', 'beta']);
  // Without a version, the release directory names it.
  assert.equal(restartNotices({ jobId: 'j-00000000', target: 'beta', result: { apps: ['superagent-beta'], release: '/r/releases/0.6.0-abc' }, agents })[0].text,
    '✅ beta 已重启并就绪（OpenViking SuperAgent 0.6.0-abc）。');
  // Not an action anyone is told about.
  assert.deepEqual(await notifyJobOwners({ action: 'other', jobId: 'j-00000000', target: 'alpha', result, agents }), []);
});

test('a failed restart tells each owner how their own instance came out, and how to retry', () => {
  const agents = new Map([['alpha', { dataDir: '/a', name: 'Alpha' }], ['beta', { dataDir: '/b', name: 'beta' }]]);
  const partly = Object.assign(new Error('superagent-beta: did not answer /ready'), {
    restarted: ['superagent-alpha'],
    failed: { 'superagent-beta': 'did not answer /ready' },
    version: '0.6.0',
  });
  assert.deepEqual(restartNotices({ jobId: 'j-00000000', target: 'all', error: partly, agents }).map(({ instanceId, kind, text }) => ({ instanceId, kind, text })), [
    { instanceId: 'alpha', kind: 'restart', text: '✅ Alpha 已重启并就绪（OpenViking SuperAgent 0.6.0）。' },
    { instanceId: 'beta', kind: 'restart', text: '⚠️ beta 重启没有完成：did not answer /ready\n可以在这台机器上运行 ovsa status 查看，用 ovsa restart beta 重试。' },
  ]);
  // A failure before any app was touched (the release did not resolve) is
  // every targeted instance's news.
  const early = new Error('current does not resolve');
  assert.deepEqual(restartNotices({ jobId: 'j-00000000', target: 'all', error: early, agents }).map((notice) => notice.instanceId), ['alpha', 'beta']);
  assert.equal(restartNotices({ jobId: 'j-00000000', target: 'alpha', error: early, agents })[0].text,
    '⚠️ Alpha 重启没有完成：current does not resolve\n可以在这台机器上运行 ovsa status 查看，用 ovsa restart alpha 重试。');
  assert.deepEqual(restartNotices({ jobId: 'j-00000000', target: 'gone', error: early, agents }), []);
  const long = restartNotices({ jobId: 'j-00000000', target: 'beta', error: new Error('x'.repeat(5000)), agents })[0];
  assert.ok(long.text.length < 800);
});

test('owners are looked up in the manifest, never in a stand-in target list', () => {
  assert.equal(configuredAgents({ OV_SUPERAGENT_CONSOLE_TARGETS_JSON: '{}' }).size, 0);
  // A manifest that cannot be read leaves nobody to tell, not a failed job.
  assert.equal(configuredAgents({ OV_SUPERAGENT_CONFIG: path.join(os.tmpdir(), 'no-such-dir', 'config.json'), HOME: os.tmpdir() }).size, 0);
});
