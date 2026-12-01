// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
// The updater runs on Windows too, through the PowerShell installer a Windows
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

process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = JSON.stringify({
  alpha: {
    app: 'superagent-alpha',
    readyUrl: 'http://127.0.0.1:3738/ready',
    upgradeSharedWeb: false,
  },
  beta: {
    app: 'superagent-beta',
    readyUrl: 'http://127.0.0.1:3740/ready',
    upgradeSharedWeb: false,
  },
});
const {
  cleanPm2ControlEnv,
  cleanWebPm2ControlEnv,
  createUpdaterServer,
  scheduleUpdaterRestart,
  upgradeTarget,
} = await import('../src/server.mjs');
const { pm2DeleteTimeout } = await import('../src/pm2.mjs');

async function fixtureTempRoot(prefix) {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function fixtureRelease() {
  const root = await fixtureTempRoot('superagent-updater-test-');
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

function post(socketPath, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      path: '/v1/upgrade',
      method: 'POST',
      headers: { 'content-length': Buffer.byteLength(payload), ...extraHeaders },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    request.once('error', reject);
    request.end(payload);
  });
}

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

test('upgrade all rolls both daemons and the shared web from one ecosystem config', async () => {
  const fixture = await fixtureRelease();
  // The apps run the previous release; an app already on the published one is a
  // no-op and has its own case.
  const older = path.join(path.dirname(fixture.release), '0.3.0-test');
  const targetDaemon = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  const targetWeb = path.join(fixture.release, 'packages', 'web', 'src', 'main.mjs');
  const olderDaemon = path.join(older, 'packages', 'daemon', 'src', 'main.mjs');
  const olderWeb = path.join(older, 'packages', 'web', 'src', 'main.mjs');
  for (const entry of [targetDaemon, targetWeb, olderDaemon, olderWeb]) {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '');
  }
  await writeFile(path.join(older, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  const calls = [];
  const fetches = [];
  const moved = new Set();
  const entryFor = (app) => (moved.has(app)
    ? (app === 'superagent-web' ? targetWeb : targetDaemon)
    : (app === 'superagent-web' ? olderWeb : olderDaemon));
  const processesFor = () => ['superagent-alpha', 'superagent-beta', 'superagent-web'].map((name) => ({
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

  assert.deepEqual(result.apps, ['superagent-alpha', 'superagent-beta', 'superagent-web']);
  assert.deepEqual(
    calls.filter((args) => args[0] === 'start').map((args) => [args[1], args[3]]),
    [
      [path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-alpha'],
      [path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-beta'],
      [path.join(fixture.release, 'ecosystem.config.cjs'), 'superagent-web'],
    ],
  );
  assert.ok(!calls.some((args) => args[0] === 'startOrReload'));
  for (const app of ['superagent-alpha', 'superagent-beta', 'superagent-web']) {
    assert.ok(calls.some((args) => args[0] === 'delete' && args[1] === app));
  }
  assert.deepEqual(fetches, [
    'http://127.0.0.1:3738/ready',
    'http://127.0.0.1:3740/ready',
    'http://127.0.0.1:3737/ready',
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
            pm_exec_path: app === 'superagent-web' ? webEntry : daemonEntry,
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

  assert.deepEqual(result.removedApps, ['superagent-retired']);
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

test('pm2 delete waits past the app kill_timeout instead of racing it', () => {
  assert.equal(pm2DeleteTimeout({ pm2_env: { kill_timeout: 30_000 } }), 60_000);
  assert.equal(pm2DeleteTimeout({ pm2_env: { kill_timeout: 5_000 } }), 35_000);
  assert.equal(pm2DeleteTimeout(undefined), 60_000);
  assert.equal(pm2DeleteTimeout({ pm2_env: { kill_timeout: 'not-a-number' } }), 60_000);
});

test('a delete that times out cannot leave the app deleted and not restarted', async () => {
  const fixture = await fixtureRelease();
  const entryRelative = path.join('packages', 'daemon', 'src', 'main.mjs');
  const previous = await fixtureAppRelease(fixture, '0.4.0-previous', entryRelative);
  const currentEntry = path.join(fixture.release, entryRelative);
  await mkdir(path.dirname(currentEntry), { recursive: true });
  await writeFile(currentEntry, '');
  let activeEntry = previous.entry;
  const deleteTimeouts = [];
  let deletes = 0;

  const execFileImpl = async (_command, args, options) => {
    if (args[0] === 'jlist') {
      return {
        stdout: JSON.stringify(activeEntry ? [{
          name: 'superagent-beta',
          pm2_env: { status: 'online', pm_exec_path: activeEntry, kill_timeout: 30_000 },
        }] : []),
      };
    }
    if (args[0] === 'delete') {
      deletes += 1;
      deleteTimeouts.push(options.timeout);
      activeEntry = null;
      // What a 30s client timeout did to a daemon that stopped at 30s: pm2
      // killed and removed the app, while the command itself failed.
      if (deletes === 1) throw new Error('pm2 delete timed out after 30000ms');
      return { stdout: '' };
    }
    if (args[0] === 'start') {
      activeEntry = args[1] === previous.config ? previous.entry : currentEntry;
      return { stdout: '' };
    }
    if (args[0] === 'save') return { stdout: '' };
    throw new Error(`unexpected PM2 operation: ${args[0]}`);
  };

  await assert.rejects(upgradeTarget('beta', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    execFileImpl,
    fetchImpl: async () => ({ ok: true }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), /pm2 delete timed out/);

  // The upgrade still reports the failure, but the app is back on the release
  // it was running before instead of gone.
  assert.equal(activeEntry, previous.entry);
  assert.deepEqual(deleteTimeouts, [60_000, 60_000]);
});

test('web upgrade and old-release rollback never inherit Ark credentials from PM2 control', async () => {
  const fixture = await fixtureRelease();
  const daemonEntry = path.join(fixture.release, 'packages', 'daemon', 'src', 'main.mjs');
  const webEntry = path.join(fixture.release, 'packages', 'web', 'src', 'main.mjs');
  const previous = await fixtureAppRelease(
    fixture,
    '0.4.0-previous-web',
    path.join('packages', 'web', 'src', 'main.mjs'),
  );
  await mkdir(path.dirname(daemonEntry), { recursive: true });
  await mkdir(path.dirname(webEntry), { recursive: true });
  await writeFile(daemonEntry, '');
  await writeFile(webEntry, '');

  const active = new Map([['superagent-web', previous.entry]]);
  const starts = [];
  const pm2Env = {
    HOME: '/safe-home',
    PATH: '/safe-bin',
    ARK_API_KEY: 'sentinel-key',
    ARK_SESSION_ID: 'sentinel-ark-session',
    VOLCENGINE_API_KEY: 'sentinel-volc-key',
    OV_SUPERAGENT_VOLC_SESSION_ID: 'sentinel-seed',
    SESSION_ID: 'sentinel-generic-session',
  };
  const execFileImpl = async (_command, args, options) => {
    const [operation] = args;
    if (operation === 'jlist') {
      return {
        stdout: JSON.stringify([...active].map(([name, entry]) => ({
          name,
          pm2_env: { status: 'online', pm_exec_path: entry },
        }))),
      };
    }
    if (operation === 'delete') {
      active.delete(args[1]);
      return { stdout: '' };
    }
    if (operation === 'start') {
      const app = args[3];
      const entry = app === 'superagent-web'
        ? (args[1] === previous.config ? previous.entry : webEntry)
        : daemonEntry;
      active.set(app, entry);
      starts.push({ app, config: args[1], env: options.env });
      return { stdout: '' };
    }
    if (operation === 'save') return { stdout: '' };
    throw new Error(`unexpected PM2 operation: ${operation}`);
  };

  await assert.rejects(upgradeTarget('all', {
    releaseLink: fixture.releaseLink,
    publishReleaseImpl: useFixtureRelease(fixture),
    pm2Env,
    execFileImpl,
    fetchImpl: async (url) => ({
      ok: !url.endsWith(':3737/ready') || active.get('superagent-web') === previous.entry,
      status: 503,
    }),
    readyOptions: { attempts: 1, intervalMs: 0 },
  }), /did not become ready/);

  const webStarts = starts.filter(({ app }) => app === 'superagent-web');
  assert.deepEqual(webStarts.map(({ config }) => config), [
    path.join(fixture.release, 'ecosystem.config.cjs'),
    previous.config,
  ]);
  for (const { env } of webStarts) {
    assert.deepEqual(env, { HOME: '/safe-home', PATH: '/safe-bin' });
  }
  assert.ok(starts.some(({ app, env }) => app.startsWith('superagent-')
    && env.ARK_API_KEY === 'sentinel-key'));
  assert.deepEqual(cleanWebPm2ControlEnv(pm2Env), {
    HOME: '/safe-home',
    PATH: '/safe-bin',
  });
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
  const original = process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON;
  let published = false;
  try {
    const pending = upgradeTarget('beta', {
      releaseLink: fixture.releaseLink,
      publishReleaseImpl: async () => { published = true; throw new Error('should not publish'); },
    });
    // mkdir yields; removal can finish before the upgrade acquires its lock.
    const next = JSON.parse(original);
    delete next.beta;
    process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = JSON.stringify(next);
    await assert.rejects(pending, /target must be one of/);
    assert.equal(published, false);
    await mkdir(path.join(path.dirname(fixture.releaseLink), 'deploy.lock'));
  } finally {
    process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = original;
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

test('the updater replaces itself after an upgrade that moved it to another release', async () => {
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
  assert.equal(moved.restartsUpdater, true);
  assert.deepEqual(restarts, [fixture.release]);
  // Already on the current release: nothing to replace.
  const updaterEntry = path.join(fixture.release, 'packages', 'updater', 'src', 'server.mjs');
  await mkdir(path.dirname(updaterEntry), { recursive: true });
  await writeFile(updaterEntry, '');
  const same = await upgradeTarget('beta', { ...options, selfEntry: updaterEntry });
  assert.equal(same.restartsUpdater, false);
  assert.equal(restarts.length, 1);
});

test('the replacement shell outlives the updater and starts it from the new release', { skip: process.platform === 'win32' }, () => {
  const calls = [];
  scheduleUpdaterRestart({
    release: '/superagent/releases/0.5.0',
    pm2Bin: '/superagent/releases/0.4.0/bin/pm2',
    pm2Env: { HOME: '/home/u', PM2_HOME: '/home/u/.ov-superagent/pm2' },
    spawnImpl: (command, args, options) => { calls.push({ command, args, options }); return { unref() {} }; },
  });
  const [{ command, args, options }] = calls;
  assert.equal(command, '/bin/sh');
  // Backgrounded inside the shell, so it is no longer in the updater's process tree.
  assert.match(args[1], /^\(sleep 2; "\$PM2" delete superagent-updater .*\) .*&$/);
  assert.match(args[1], /start "\$CONFIG" --only superagent-updater --update-env/);
  assert.equal(options.detached, true);
  assert.equal(options.env.CONFIG, '/superagent/releases/0.5.0/ecosystem.config.cjs');
  assert.equal(options.env.PM2, '/superagent/releases/0.4.0/bin/pm2', 'falls back to the running pm2 when the release has none');
  assert.equal(options.env.PM2_HOME, '/home/u/.ov-superagent/pm2');
});

test('the Windows replacement is a detached batch file that outlives the updater', async (t) => {
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const release = await realpath(await mkdtemp(path.join(os.tmpdir(), 'superagent-updater-win-restart-')));
  t.after(() => fs.rmSync(release, { recursive: true, force: true }));
  await mkdir(path.join(release, 'bin'), { recursive: true });
  await writeFile(path.join(release, 'bin', 'pm2.cmd'), '@echo off\r\n');
  const calls = [];
  scheduleUpdaterRestart({
    release,
    pm2Bin: 'fallback-pm2.cmd',
    pm2Env: { PM2_HOME: 'C:\\Users\\u\\.ov-superagent\\pm2' },
    implementation: windows,
    spawnImpl: (command, args, options) => { calls.push({ command, args, options }); return { unref() {} }; },
  });
  const [{ command, args, options }] = calls;
  assert.equal(command, process.env.ComSpec || 'cmd.exe');
  const helper = args[3].slice('start "" /b "'.length, -1);
  t.after(() => fs.rmSync(helper, { force: true }));
  // `start` hands it to a new process, so PM2's tree kill of the updater misses
  // it; the delay then restarts the updater from the release just installed.
  assert.equal(args.slice(0, 3).join(' '), '/d /s /c');
  assert.match(args[3], /^start "" \/b ".+\.cmd"$/);
  assert.equal(options.detached, true);
  assert.equal(options.windowsHide, true);
  // Without this Node re-quotes the command string and cmd never runs the helper.
  assert.equal(options.windowsVerbatimArguments, true);
  const script = await readFile(helper, 'utf8');
  assert.match(script, /ping -n 3 127\.0\.0\.1 >nul/);
  assert.ok(script.includes(`call "${path.join(release, 'bin', 'pm2.cmd')}" delete superagent-updater`));
  assert.ok(script.includes(`call "${path.join(release, 'bin', 'pm2.cmd')}" start "${path.join(release, 'ecosystem.config.cjs')}" --only superagent-updater --update-env`));
  assert.match(script, /del "%~f0" >nul 2>&1/);
});

test('a Windows updater endpoint is one stable named pipe per install directory', async () => {
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const one = windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent', 'updater', { shared: true });
  assert.equal(one, windows.localSocketPath('c:\\users\\alice\\.ov-superagent\\', 'updater', { shared: true }));
  assert.notEqual(one, windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent\\other', 'updater', { shared: true }));
  assert.match(one, /^\\\\.\\pipe\\superagent-updater-[0-9a-f]{24}$/);
  // The per-process nonce stays on the daemon's own action endpoint.
  assert.match(windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent'), /-actions-[0-9a-f]{24}-[0-9a-f]{48}$/);
});

test('the updater serves and closes a Windows named pipe', { skip: process.platform !== 'win32' }, async (t) => {
  const { localSocketPath } = await import('../../daemon/src/platform/index.mjs');
  const root = await fixtureTempRoot('superagent-updater-pipe-');
  const socketPath = localSocketPath(path.join(os.tmpdir(), 'superagent-updater-pipe'), 'updater', { shared: true });
  const tokenPath = path.join(root, 'updater.token');
  const first = await createUpdaterServer({
    socketPath,
    tokenPath,
    upgrade: async (target) => ({ target, status: 'ready' }),
  });
  await assert.rejects(createUpdaterServer({ socketPath, tokenPath, upgrade: async () => ({}) }), { code: 'EADDRINUSE' });
  const token = (await readFile(tokenPath, 'utf8')).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  // Knowing the pipe name is not enough to drive an upgrade: the token lives in
  // the install directory, which belongs to this account.
  const refused = await post(socketPath, { target: 'beta' });
  assert.equal(refused.status, 403);
  const response = await post(socketPath, { target: 'beta' }, { 'x-superagent-token': token });
  assert.equal(response.status, 200);
  await first.close();
  const again = await createUpdaterServer({ socketPath, tokenPath, upgrade: async () => ({}) });
  await again.close();
});

test('server accepts one allowlisted upgrade over its private socket', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-updater-socket-test-');
  const socketPath = path.join(root, 'updater.sock');
  const calls = [];
  const updater = await createUpdaterServer({
    socketPath,
    upgrade: async (target) => {
      calls.push(target);
      return { target, app: `superagent-${target}`, release: '/release', status: 'ready' };
    },
  });
  t.after(() => updater.close());

  const response = await post(socketPath, { target: 'beta' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ['beta']);
  assert.equal(response.body.status, 'ready');
});

test('request body timeout does not abort a long-running upgrade response', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-updater-socket-test-');
  const socketPath = path.join(root, 'updater.sock');
  const updater = await createUpdaterServer({
    socketPath,
    requestBodyTimeoutMs: 10,
    upgrade: async (target) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { target, app: 'superagent-beta', release: '/release/current', status: 'ready' };
    },
  });
  t.after(() => updater.close());

  const response = await post(socketPath, { target: 'beta' });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ready');
});

test('client disconnect does not cancel an upgrade already owned by the updater', { skip: process.platform === 'win32' }, async (t) => {
  // Keep the Unix socket path below macOS's sockaddr_un limit. os.tmpdir()
  // already expands to a long /private/var/folders path on developer Macs.
  const root = await fixtureTempRoot('lud-');
  const socketPath = path.join(root, 'updater.sock');
  let markStarted;
  let finishUpgrade;
  let markCompleted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const finish = new Promise((resolve) => { finishUpgrade = resolve; });
  const completed = new Promise((resolve) => { markCompleted = resolve; });
  const updater = await createUpdaterServer({
    socketPath,
    upgrade: async (target) => {
      markStarted();
      await finish;
      markCompleted(target);
      return { target, app: 'superagent-alpha', release: '/release/current', status: 'ready' };
    },
  });
  t.after(() => updater.close());

  const payload = JSON.stringify({ target: 'alpha' });
  const request = http.request({
    socketPath,
    path: '/v1/upgrade',
    method: 'POST',
    headers: { 'content-length': Buffer.byteLength(payload) },
  });
  request.once('error', () => {});
  request.end(payload);
  await started;
  request.destroy();
  finishUpgrade();

  assert.equal(await completed, 'alpha');
});

test('server rejects a non-allowlisted target without calling upgrade', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-updater-reject-test-');
  const socketPath = path.join(root, 'updater.sock');
  let called = false;
  const updater = await createUpdaterServer({
    socketPath,
    upgrade: async () => { called = true; },
  });
  t.after(() => updater.close());

  const response = await post(socketPath, { target: '../../oops' });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /target must be one of/);
  assert.equal(called, false);
});

test('server serializes upgrade requests', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-updater-busy-test-');
  const socketPath = path.join(root, 'updater.sock');
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const updater = await createUpdaterServer({
    socketPath,
    upgrade: async (target) => {
      await firstGate;
      return { target, app: 'superagent', release: '/release', status: 'ready' };
    },
  });
  t.after(() => updater.close());

  const first = post(socketPath, { target: 'alpha' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await post(socketPath, { target: 'beta' });
  assert.equal(second.status, 409);
  releaseFirst();
  assert.equal((await first).status, 200);
});

test('a second updater cannot unlink the live updater socket', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixtureTempRoot('superagent-updater-owner-test-');
  const socketPath = path.join(root, 'updater.sock');
  const first = await createUpdaterServer({
    socketPath,
    upgrade: async (target) => ({ target, status: 'ready' }),
  });
  // An unclosed server keeps the test process alive on the socket file.
  t.after(() => first.close());

  await assert.rejects(
    createUpdaterServer({ socketPath, upgrade: async () => ({}) }),
    /already listening/,
  );
  const response = await post(socketPath, { target: 'alpha' });
  assert.equal(response.status, 200);
});

test('CLI upgrade reaches the updater only on artifact-supported platforms', { skip: process.platform === 'win32' }, async (t) => {
  const { capabilities } = await import('../../daemon/src/capabilities.mjs');
  const root = await fixtureTempRoot('superagent-updater-cli-test-');
  const socketPath = path.join(root, 'updater.sock');
  let upgradeCalls = 0;
  const updater = await createUpdaterServer({
    socketPath,
    upgrade: async (target) => {
      upgradeCalls += 1;
      return { target, app: 'superagent-beta', release: '/release/current', status: 'ready' };
    },
  });
  t.after(() => updater.close());

  const bin = fileURLToPath(new URL('../../cli/bin/ov-superagent.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'upgrade', 'beta'], {
    env: {
      ...process.env,
      OV_SUPERAGENT_UPDATER_SOCKET: socketPath,
      OV_SUPERAGENT_UPDATER_TARGETS_JSON: JSON.stringify({
        beta: {
          app: 'superagent-beta',
          readyUrl: 'http://127.0.0.1:3740/ready',
          upgradeSharedWeb: false,
        },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(upgradeCalls, capabilities.updater ? 1 : 0);
  if (capabilities.updater) {
    assert.equal(exitCode, 0, Buffer.concat(stderr).toString('utf8'));
    assert.equal(Buffer.concat(stdout).toString('utf8'), 'superagent-beta is ready (/release/current)\n');
  } else {
    assert.equal(exitCode, 1);
    assert.equal(Buffer.concat(stdout).toString('utf8'), '');
    assert.equal(Buffer.concat(stderr).toString('utf8'),
      'Automatic release upgrades are not available on this platform. Stop OpenViking SuperAgent and update the installation manually.\n');
  }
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
  // The installer holds this directory while it runs; the updater must not.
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
    // The updater is already inside this release, so nothing has to replace it.
    selfEntry: path.join(fixture.release, 'packages', 'updater', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.deepEqual(result.upgraded, []);
  assert.deepEqual(result.apps, ['superagent-beta']);
  assert.equal(result.restartsUpdater, false);
  assert.ok(!calls.some(({ args }) => args[0] === 'start'), 'nothing was started again');
});
test('a no-op for the instances still replaces an updater left behind', async () => {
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
    selfEntry: path.join(fixture.root, 'old-release', 'packages', 'updater', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.deepEqual(result.upgraded, []);
  assert.equal(result.restartsUpdater, true);
  assert.deepEqual(restarts, [fixture.release]);
  assert.ok(!calls.some((args) => args[0] === 'start'), 'the instance was not restarted');
});

test('nothing restarts when the instances and the updater are on the target release', async () => {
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
    selfEntry: path.join(fixture.release, 'packages', 'updater', 'src', 'server.mjs'),
  });

  assert.deepEqual(result.skipped, ['superagent-beta']);
  assert.equal(result.restartsUpdater, false);
  assert.deepEqual(restarts, []);
});