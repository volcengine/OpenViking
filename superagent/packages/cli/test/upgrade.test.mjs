// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { capabilities } from '../../daemon/src/capabilities.mjs';

const TARGETS = JSON.stringify({
  alpha: { app: 'superagent-alpha', readyUrl: 'http://127.0.0.1:3738/ready', upgradeSharedWeb: false },
});
process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = TARGETS;
const { installLocalRelease, parseUpgradeArgs, upgradeCommand } = await import('../src/upgrade.mjs');

const posixOnly = { skip: process.platform === 'win32' || !capabilities.updater };

function builtRelease(directory, version = '0.6.0-test', { jobs = true } = {}) {
  for (const file of [
    'ecosystem.config.cjs', 'packages/daemon/src/main.mjs', 'packages/web/src/main.mjs',
    'packages/updater/src/main.mjs', 'packages/cli/bin/ov-superagent.mjs',
    // What says the release's updater has the job API.
    ...(jobs ? ['packages/updater/src/jobs.mjs'] : []),
  ]) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), '');
  }
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'superagent', version }));
  return directory;
}

// A home with one installed release (0.5.0), a stand-in updater on its socket
// that says which release it runs from, and a fake pm2 that moves it. Every
// pm2 call and every post records whether the deploy lock was held.
async function fixture(t, { startsFrom = () => true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-up-')));
  const base = path.join(home, '.ov-superagent');
  const current = builtRelease(path.join(base, 'releases', '0.5.0'), '0.5.0');
  const releaseLink = path.join(base, 'current');
  fs.symlinkSync(current, releaseLink, 'dir');
  const lock = path.join(base, 'deploy.lock');
  const socketPath = path.join(base, 'updater.sock');
  const state = { updaterRelease: current, posts: [], jobs: new Map(), polls: 0, lockAtPost: null };

  const server = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.url === '/ready') {
      if (!state.updaterRelease) { response.destroy(); return; }
      return send(200, { status: 'ready', release: state.updaterRelease });
    }
    const asked = /^\/v1\/jobs\/(.+)$/.exec(request.url);
    if (asked) {
      state.polls += 1;
      const job = state.jobs.get(asked[1]);
      // Finished on the second look, so --wait really has to poll.
      if (job && state.polls >= 2) {
        Object.assign(job, state.outcome ?? { status: 'succeeded', result: { apps: ['superagent-alpha'], skipped: [], release: job.release } });
      }
      return job ? send(200, job) : send(404, { error: 'no such job' });
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      state.posts.push([request.url, JSON.parse(Buffer.concat(chunks).toString('utf8'))]);
      state.lockAtPost = fs.existsSync(lock);
      if (state.refuse) return send(state.refuse, { error: 'a job is already running' });
      const id = `job${state.posts.length}`;
      state.jobs.set(id, { id, kind: 'upgrade', status: 'running', error: null, release: state.posts.at(-1)[1].release });
      send(202, { jobId: id, kind: 'upgrade', status: 'running' });
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });

  const commands = [];
  const execFileImpl = async (_bin, args) => {
    commands.push([args[0], args[1], fs.existsSync(lock)]);
    if (args[0] === 'jlist') {
      return { stdout: JSON.stringify(state.updaterRelease ? [{
        name: 'superagent-updater',
        pm2_env: { status: 'online', pm_exec_path: path.join(state.updaterRelease, 'packages', 'updater', 'src', 'main.mjs'), kill_timeout: 5000 },
      }] : []) };
    }
    if (args[0] === 'delete') state.updaterRelease = null;
    if (args[0] === 'start') {
      const from = path.dirname(args[1]);
      assert.deepEqual(args.slice(2), ['--only', 'superagent-updater', '--update-env']);
      if (startsFrom(from)) state.updaterRelease = from;
    }
    return { stdout: '' };
  };
  let out = '';
  let err = '';
  const options = {
    env: { HOME: home, USERPROFILE: home, OV_SUPERAGENT_UPDATER_TARGETS_JSON: TARGETS },
    mode: 'release',
    socketPath,
    releaseLink,
    pm2Bin: 'pm2',
    pm2Env: {},
    execFileImpl,
    readyOptions: { attempts: 2, intervalMs: 1 },
    pollIntervalMs: 2,
    prepareReleaseImpl: async () => { throw new Error('the release host must not be asked'); },
    stdout: { write: (text) => { out += text; } },
    stderr: { write: (text) => { err += text; } },
  };
  // pm2 calls that change something, with the lock state at each.
  const pm2 = () => commands.filter(([verb]) => verb !== 'jlist');
  return { home, base, current, releaseLink, lock, state, commands, pm2, options, stdout: () => out, stderr: () => err };
}

test('upgrade arguments: a target, one release source, and --wait', () => {
  assert.deepEqual(parseUpgradeArgs([]), { target: 'all', release: null, version: null, wait: false });
  assert.deepEqual(parseUpgradeArgs(['alpha', '--wait']), { target: 'alpha', release: null, version: null, wait: true });
  assert.deepEqual(parseUpgradeArgs(['--release', '/tmp/build', 'alpha']), { target: 'alpha', release: '/tmp/build', version: null, wait: false });
  assert.deepEqual(parseUpgradeArgs(['--version', '0.6.0']), { target: 'all', release: null, version: '0.6.0', wait: false });
  for (const bad of [['alpha', 'beta'], ['--release'], ['--version', '--wait'], ['--release', 'a', '--version', 'b'], ['--direct']]) {
    assert.equal(parseUpgradeArgs(bad), null, bad.join(' '));
  }
});

test('--release is validated, then copied under releases/ where releases are taken from', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  fs.symlinkSync('ecosystem.config.cjs', path.join(build, 'link'));

  for (const [missing, pattern] of [
    ['ecosystem.config.cjs', /ecosystem\.config\.cjs is missing/],
    [path.join('packages', 'daemon', 'src', 'main.mjs'), /main\.mjs is missing/],
    ['package.json', /package\.json has no version/],
  ]) {
    const broken = builtRelease(path.join(f.home, `broken-${path.basename(missing)}`));
    fs.rmSync(path.join(broken, missing));
    await assert.rejects(upgradeCommand(['alpha', '--release', broken], f.options), pattern);
  }
  await assert.rejects(upgradeCommand(['alpha', '--release', path.join(f.home, 'nowhere')], f.options), /does not exist/);
  // Nothing was touched for a release that failed validation.
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.state.posts, []);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')), ['0.5.0']);

  const first = await installLocalRelease(build, f.base);
  assert.equal(first, path.join(f.base, 'releases', '0.6.0-test'));
  assert.equal(fs.readlinkSync(path.join(first, 'link')), 'ecosystem.config.cjs');
  // The same version again never overwrites a release that may be running.
  const second = await installLocalRelease(build, f.base, { now: new Date('2026-01-02T03:04:05Z') });
  assert.equal(second, path.join(f.base, 'releases', '0.6.0-test-local-20260102030405'));
  // A build that is already under releases/ is used where it is.
  assert.equal(await installLocalRelease(first, f.base), first);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')).filter((name) => name.startsWith('.')), []);
});

test('upgrade moves the updater to the target release under the lock, then posts the job and returns', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  assert.equal(await upgradeCommand(['alpha', '--release', build], f.options), 0);
  const target = path.join(f.base, 'releases', '0.6.0-test');
  // The updater was replaced by this process, with the lock held throughout.
  assert.deepEqual(f.pm2(), [
    ['delete', 'superagent-updater', true],
    ['start', path.join(target, 'ecosystem.config.cjs'), true],
    ['save', undefined, true],
  ]);
  assert.equal(f.state.updaterRelease, target);
  // The job is posted after the lock is released: the updater takes it itself.
  assert.deepEqual(f.state.posts, [['/v1/upgrade', { target: 'alpha', release: '0.6.0-test' }]]);
  assert.equal(f.state.lockAtPost, false);
  assert.equal(fs.existsSync(f.lock), false);
  // Returned on 202: the job was never polled, and `current` is the updater's to move.
  assert.equal(f.state.polls, 0);
  assert.match(f.stdout(), /job1/);
  assert.equal(fs.realpathSync(f.releaseLink), f.current);
});

test('an updater already on the target release is left alone; --wait follows the job', posixOnly, async (t) => {
  const f = await fixture(t);
  assert.equal(await upgradeCommand(['alpha', '--release', f.current, '--wait'], f.options), 0);
  assert.deepEqual(f.pm2(), []);
  assert.deepEqual(f.state.posts.map(([, body]) => body.release), ['0.5.0']);
  assert.ok(f.state.polls >= 2);
  assert.match(f.stdout(), /superagent-alpha/);

  // A job that fails is reported with its error and a non-zero exit.
  f.state.outcome = { status: 'failed', error: 'daemon did not become ready' };
  f.state.polls = 0;
  assert.equal(await upgradeCommand(['alpha', '--release', f.current, '--wait'], f.options), 1);
  assert.match(f.stderr(), /job2.*daemon did not become ready/);
});

test('an updater that does not come up on the target release is started again from the installed one', posixOnly, async (t) => {
  const target = (base) => path.join(base, 'releases', '0.6.0-test');
  let f;
  f = await fixture(t, { startsFrom: (from) => from !== target(f.base) });
  const build = builtRelease(path.join(f.home, 'build'));
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options),
    /(did not start from|没能从) .*0\.6\.0-test.*0\.5\.0/s);
  assert.deepEqual(f.pm2().map(([verb, arg]) => [verb, arg]), [
    ['delete', 'superagent-updater'],
    ['start', path.join(target(f.base), 'ecosystem.config.cjs')],
    ['delete', 'superagent-updater'],
    // Once, from the release that is installed; not in a loop.
    ['start', path.join(f.current, 'ecosystem.config.cjs')],
    ['save', undefined],
  ]);
  assert.ok(f.pm2().every(([, , locked]) => locked), 'all of it under the deploy lock');
  assert.equal(f.state.updaterRelease, f.current);
  assert.deepEqual(f.state.posts, [], 'no upgrade was posted');
  assert.equal(fs.existsSync(f.lock), false);
});

test('upgrade downloads the named version (or the latest) before it takes the lock', posixOnly, async (t) => {
  const f = await fixture(t);
  const asked = [];
  const prepareReleaseImpl = async ({ baseDir, version }) => {
    // The slow part: no lock is held while it runs.
    asked.push([version, fs.existsSync(f.lock)]);
    const name = version ?? '0.7.0';
    return { release: builtRelease(path.join(baseDir, 'releases', name), name), version: name };
  };
  assert.equal(await upgradeCommand(['--version', '0.6.5'], { ...f.options, prepareReleaseImpl }), 0);
  assert.equal(await upgradeCommand([], { ...f.options, prepareReleaseImpl }), 0);
  assert.deepEqual(asked, [['0.6.5', false], [null, false]]);
  assert.deepEqual(f.state.posts.map(([, body]) => [body.target, body.release]), [['all', '0.6.5'], ['all', '0.7.0']]);
  assert.equal(f.state.updaterRelease, path.join(f.base, 'releases', '0.7.0'));

  // A lock held by a live process is an error, and the updater is left alone.
  fs.mkdirSync(f.lock);
  fs.writeFileSync(path.join(f.lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname() }));
  await assert.rejects(upgradeCommand(['--version', '0.8.0'], { ...f.options, prepareReleaseImpl }), /another ov-superagent deploy or upgrade is running/);
  assert.equal(f.state.posts.length, 2);
  assert.equal(fs.existsSync(f.lock), true, 'the lock belongs to whoever holds it');
});

test('a release from before updater jobs is refused before the updater is touched', posixOnly, async (t) => {
  const f = await fixture(t);
  const old = builtRelease(path.join(f.home, 'old-build'), '0.4.0', { jobs: false });
  await assert.rejects(upgradeCommand(['alpha', '--release', old], f.options), /predates updater jobs|早于/);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.state.posts, []);
  assert.equal(f.state.updaterRelease, f.current);
  assert.equal(fs.existsSync(f.lock), false);
});

test('an upgrade the updater does not accept says so, and names the release it runs from now', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  f.state.refuse = 409;
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options),
    /(not accepted|没有提交成功).*0\.6\.0-test.*(run the command again|重新运行)/s);
  assert.equal(f.state.updaterRelease, path.join(f.base, 'releases', '0.6.0-test'));
  assert.equal(f.state.posts.length, 1);
  assert.equal(fs.existsSync(f.lock), false);
});

test('upgrade fails when no updater can be reached to take the job', posixOnly, async (t) => {
  const f = await fixture(t);
  await assert.rejects(upgradeCommand(['alpha', '--release', f.current], {
    ...f.options,
    socketPath: path.join(f.base, 'nobody.sock'),
    execFileImpl: async () => ({ stdout: '[]' }),
  }), /did not start from|updater did not become ready/);
  assert.deepEqual(f.state.posts, []);
  assert.equal(fs.existsSync(f.lock), false);
});

test('usage errors and Windows-only limits are reported without touching anything', posixOnly, async (t) => {
  const f = await fixture(t);
  assert.equal(await upgradeCommand(['alpha', 'beta'], f.options), 2);
  assert.match(f.stderr(), /ovsa upgrade/);
  assert.equal(await upgradeCommand(['alpha', '--release', f.current], { ...f.options, mode: 'installer' }), 2);
  assert.match(f.stderr(), /--release/);
  // Windows posts the job only: the installer runs inside it.
  assert.equal(await upgradeCommand(['alpha', '--version', '0.6.0'], { ...f.options, mode: 'installer' }), 0);
  assert.deepEqual(f.state.posts, [['/v1/upgrade', { target: 'alpha', version: '0.6.0' }]]);
  assert.deepEqual(f.commands, []);
});
