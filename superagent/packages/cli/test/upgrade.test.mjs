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
// that says which release it runs from, and a fake pm2 that moves it.
async function fixture(t, { startsFrom = () => true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-up-')));
  const base = path.join(home, '.ov-superagent');
  const current = builtRelease(path.join(base, 'releases', '0.5.0'), '0.5.0');
  const releaseLink = path.join(base, 'current');
  fs.symlinkSync(current, releaseLink, 'dir');
  const lock = path.join(base, 'deploy.lock');
  const socketPath = path.join(base, 'updater.sock');
  const state = { updaterRelease: current, listening: true, posts: [], jobs: new Map(), polls: 0, lockAtPost: null };

  const server = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.url === '/ready') {
      if (!state.updaterRelease) { response.destroy(); return; }
      return send(200, { status: 'ready', release: state.updaterRelease });
    }
    const job = /^\/v1\/jobs\/(.+)$/.exec(request.url);
    if (job) {
      state.polls += 1;
      const found = state.jobs.get(job[1]);
      // Finished on the second look, so --wait really has to poll.
      if (found && state.polls >= 2) Object.assign(found, state.outcome ?? { status: 'succeeded', apps: [{ app: 'superagent-alpha', status: 'restarted', error: null }],
        result: { apps: ['superagent-alpha'], skipped: [], published: true, release: path.join(base, 'releases', found.release ?? '') } });
      return found ? send(200, found) : send(404, { error: 'no such job' });
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      state.posts.push([request.url, body]);
      state.lockAtPost = fs.existsSync(lock);
      if (state.refuse) return send(state.refuse, { error: 'not found' });
      const id = `job${state.posts.length}`;
      state.jobs.set(id, { id, kind: 'upgrade', status: 'running', apps: [], release: body.release, error: null });
      send(202, { jobId: id, kind: 'upgrade', status: 'queued' });
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });

  const commands = [];
  const execFileImpl = async (_bin, args) => {
    commands.push([args[0], args[0] === 'start' ? args[1] : args[1], fs.existsSync(lock)]);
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
    stageReleaseImpl: async () => { throw new Error('the release host must not be asked'); },
    stdout: { write: (text) => { out += text; } },
    stderr: { write: (text) => { err += text; } },
  };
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

test('--release is validated, then copied under releases/ where the updater takes releases from', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  fs.symlinkSync('ecosystem.config.cjs', path.join(build, 'link'));

  for (const [missing, pattern] of [
    ['ecosystem.config.cjs', /ecosystem\.config\.cjs is missing/],
    [path.join('packages', 'daemon', 'src', 'main.mjs'), /main\.mjs is missing/],
    ['package.json', /package\.json cannot be read/],
  ]) {
    const broken = builtRelease(path.join(f.home, `broken-${path.basename(missing)}`));
    fs.rmSync(path.join(broken, missing));
    await assert.rejects(upgradeCommand(['alpha', '--release', broken], f.options), pattern);
  }
  await assert.rejects(upgradeCommand(['alpha', '--release', path.join(f.home, 'nowhere')], f.options), /does not exist/);
  // Nothing was touched for a release that failed validation, and the lock is free again.
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.state.posts, []);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')), ['0.5.0']);

  const first = await installLocalRelease(build, f.base);
  assert.equal(first, path.join(f.base, 'releases', '0.6.0-test'));
  assert.equal(fs.readlinkSync(path.join(first, 'link')), 'ecosystem.config.cjs');
  // The same version again never overwrites a release that may be running.
  const second = await installLocalRelease(build, f.base, { now: () => new Date('2026-01-02T03:04:05Z') });
  assert.equal(second, path.join(f.base, 'releases', '0.6.0-test-local-20260102030405'));
  // A build that is already under releases/ is used where it is.
  assert.equal(await installLocalRelease(first, f.base), first);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')).filter((name) => name.startsWith('.')), []);
});

test('upgrade moves the updater to the target release under the lock, then posts the job and returns', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  assert.equal(await upgradeCommand(['alpha', '--release', build], { ...f.options, requestId: 'req-up-1' }), 0);
  const target = path.join(f.base, 'releases', '0.6.0-test');
  // The updater was replaced by this process, with the lock held throughout.
  assert.deepEqual(f.pm2(), [
    ['delete', 'superagent-updater', true],
    ['start', path.join(target, 'ecosystem.config.cjs'), true],
    ['save', undefined, true],
  ]);
  assert.equal(f.state.updaterRelease, target);
  // The job is posted after the lock is released: the updater takes it itself.
  assert.deepEqual(f.state.posts, [['/v1/upgrade', { target: 'alpha', requestId: 'req-up-1', release: '0.6.0-test' }]]);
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
  assert.match(f.stdout(), /superagent-alpha: (已重启并就绪|restarted and ready)/);
  assert.match(f.stdout(), /published and superagent-alpha is ready/);

  // A job that fails is reported with its error and a non-zero exit.
  f.state.outcome = { status: 'failed', error: 'daemon did not become ready', apps: [{ app: 'superagent-alpha', status: 'failed', error: 'daemon did not become ready' }] };
  f.state.polls = 0;
  assert.equal(await upgradeCommand(['alpha', '--release', f.current, '--wait'], f.options), 1);
  assert.match(f.stderr(), /job2.*daemon did not become ready/);
});

test('an updater that does not come up on the target release is started again from the old one, and nothing is upgraded', posixOnly, async (t) => {
  const target = (base) => path.join(base, 'releases', '0.6.0-test');
  let f;
  f = await fixture(t, { startsFrom: (from) => from !== target(f.base) });
  const build = builtRelease(path.join(f.home, 'build'));
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options),
    /(did not start from|没能从) .*0\.6\.0-test.*(restored from|已从).*0\.5\.0/s);
  assert.deepEqual(f.pm2().map(([verb, arg]) => [verb, arg]), [
    ['delete', 'superagent-updater'],
    ['start', path.join(target(f.base), 'ecosystem.config.cjs')],
    ['delete', 'superagent-updater'],
    // Once, from the release it ran before.
    ['start', path.join(f.current, 'ecosystem.config.cjs')],
    ['save', undefined],
  ]);
  assert.ok(f.pm2().every(([, , locked]) => locked), 'all of it under the deploy lock');
  assert.equal(f.state.updaterRelease, f.current);
  assert.deepEqual(f.state.posts, [], 'no upgrade was posted');
  assert.equal(fs.existsSync(f.lock), false);
});

test('an updater that comes back on neither release is reported as such', posixOnly, async (t) => {
  const f = await fixture(t, { startsFrom: () => false });
  const build = builtRelease(path.join(f.home, 'build'));
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options), /ovsa restart updater/);
  assert.equal(f.pm2().filter(([verb]) => verb === 'start').length, 2, 'the old release is tried once, not in a loop');
  assert.deepEqual(f.state.posts, []);
  assert.equal(fs.existsSync(f.lock), false);
});

test('upgrade refuses to run beside another deploy, upgrade or job', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  fs.mkdirSync(f.lock);
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options), /another ov-superagent deploy or upgrade is running/);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.state.posts, []);
  assert.equal(fs.existsSync(f.lock), true, 'the lock belongs to whoever holds it');
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')), ['0.5.0']);
});

test('without --release the CLI downloads the named version (or the latest) before it takes the lock', posixOnly, async (t) => {
  const f = await fixture(t);
  const asked = [];
  const stageReleaseImpl = async ({ baseDir, version }) => {
    // The slow part: no lock is held while it runs.
    asked.push(['stage', baseDir, version, fs.existsSync(f.lock)]);
    const name = version ?? '0.7.0';
    const staged = builtRelease(path.join(baseDir, 'releases', '.pending-test', name), name);
    return {
      path: staged,
      version: name,
      install: async () => {
        asked.push(['install', name, fs.existsSync(f.lock)]);
        fs.renameSync(staged, path.join(baseDir, 'releases', name));
        return path.join(baseDir, 'releases', name);
      },
      discard: async () => { asked.push(['discard', name]); },
    };
  };
  assert.equal(await upgradeCommand(['--version', '0.6.5'], { ...f.options, stageReleaseImpl }), 0);
  assert.equal(await upgradeCommand([], { ...f.options, stageReleaseImpl }), 0);
  assert.deepEqual(asked, [
    ['stage', f.base, '0.6.5', false], ['install', '0.6.5', true],
    ['stage', f.base, undefined, false], ['install', '0.7.0', true],
  ]);
  assert.deepEqual(f.state.posts.map(([, body]) => [body.target, body.release, body.version]),
    [['all', '0.6.5', undefined], ['all', '0.7.0', undefined]]);
  assert.equal(f.state.updaterRelease, path.join(f.base, 'releases', '0.7.0'));

  // A held lock is found only after the download; what was staged is dropped.
  asked.length = 0;
  fs.mkdirSync(f.lock);
  await assert.rejects(upgradeCommand(['--version', '0.8.0'], { ...f.options, stageReleaseImpl }), /another ov-superagent deploy or upgrade is running/);
  assert.deepEqual(asked, [['stage', f.base, '0.8.0', true], ['discard', '0.8.0']]);
  fs.rmdirSync(f.lock);
});

test('taking the lock clears staging directories killed runs left, never a live run\'s or its own', posixOnly, async (t) => {
  const f = await fixture(t);
  const releases = path.join(f.base, 'releases');
  // No process has this pid; the test runner's parent is certainly alive.
  const dead = 4_000_000;
  const stale = path.join(releases, `.pending-${dead}-abc123`);
  const staleArchive = path.join(releases, `.download-${dead}-1700000000000.tar.gz`);
  const live = path.join(releases, `.pending-${process.ppid}-def456`);
  const unownedOld = path.join(releases, '.pending-oldname');
  const unownedNew = path.join(releases, '.pending-newname');
  for (const directory of [stale, live, unownedOld, unownedNew]) fs.mkdirSync(path.join(directory, 'release'), { recursive: true });
  fs.writeFileSync(staleArchive, '');
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  fs.utimesSync(unownedOld, twoDaysAgo, twoDaysAgo);

  const build = builtRelease(path.join(f.home, 'build'));
  let ownStagingAtSwap = null;
  const base = f.options.execFileImpl;
  const execFileImpl = async (bin, args) => {
    // By the swap the cleanup has run and this run's copy has been installed.
    if (args[0] === 'start') ownStagingAtSwap = fs.existsSync(path.join(releases, '0.6.0-test', 'ecosystem.config.cjs'));
    return base(bin, args);
  };
  assert.equal(await upgradeCommand(['alpha', '--release', build], { ...f.options, execFileImpl }), 0);
  assert.equal(ownStagingAtSwap, true, 'the cleanup did not remove what this run staged');
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(staleArchive), false);
  assert.equal(fs.existsSync(unownedOld), false);
  assert.equal(fs.existsSync(live), true, 'another run may still be filling it');
  assert.equal(fs.existsSync(unownedNew), true);
  assert.deepEqual(fs.readdirSync(releases).sort(),
    ['.pending-newname', `.pending-${process.ppid}-def456`, '0.5.0', '0.6.0-test'].sort());

  // Not without the lock: a run that cannot take it removes nothing.
  fs.mkdirSync(stale);
  fs.mkdirSync(f.lock);
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options), /another ov-superagent deploy or upgrade is running/);
  assert.equal(fs.existsSync(stale), true);
  fs.rmdirSync(f.lock);
});

test('a release from before updater jobs is refused before the updater is touched', posixOnly, async (t) => {
  const f = await fixture(t);
  const old = builtRelease(path.join(f.home, 'old-build'), '0.4.0', { jobs: false });
  await assert.rejects(upgradeCommand(['alpha', '--release', old], f.options), /predates updater jobs|早于/);
  const discarded = [];
  const stageReleaseImpl = async () => ({
    path: old, version: '0.4.0',
    install: async () => { throw new Error('must not be installed'); },
    discard: async () => { discarded.push('0.4.0'); },
  });
  await assert.rejects(upgradeCommand(['alpha', '--version', '0.4.0'], { ...f.options, stageReleaseImpl }), /predates updater jobs|早于/);
  assert.deepEqual(discarded, ['0.4.0']);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.state.posts, []);
  assert.equal(f.state.updaterRelease, f.current);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'releases')), ['0.5.0'], 'nothing was left under releases/');
});

test('when the upgrade is not accepted after the updater was moved, the updater is moved back', posixOnly, async (t) => {
  const f = await fixture(t);
  const build = builtRelease(path.join(f.home, 'build'));
  f.state.refuse = 409;
  await assert.rejects(upgradeCommand(['alpha', '--release', build], f.options),
    /(was not accepted|没有提交成功).*(moved back to|已换回).*0\.5\.0/s);
  const target = path.join(f.base, 'releases', '0.6.0-test');
  assert.deepEqual(f.pm2().map(([verb, arg]) => [verb, arg]), [
    ['delete', 'superagent-updater'],
    ['start', path.join(target, 'ecosystem.config.cjs')],
    ['save', undefined],
    ['delete', 'superagent-updater'],
    ['start', path.join(f.current, 'ecosystem.config.cjs')],
    ['save', undefined],
  ]);
  assert.ok(f.pm2().every(([, , locked]) => locked), 'both moves under the deploy lock');
  assert.equal(f.state.updaterRelease, f.current);
  assert.equal(f.state.posts.length, 1);
  assert.equal(fs.existsSync(f.lock), false);
});

test('upgrade fails when no updater can be reached to take the job', posixOnly, async (t) => {
  const f = await fixture(t);
  await assert.rejects(upgradeCommand(['alpha', '--release', f.current], { ...f.options, socketPath: path.join(f.base, 'nobody.sock'), execFileImpl: async (_bin, args) => {
    f.commands.push([args[0]]);
    return { stdout: '[]' };
  } }), /did not start from|updater did not become ready/);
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
  assert.deepEqual(f.state.posts, [['/v1/upgrade', { target: 'alpha', requestId: f.state.posts[0][1].requestId, version: '0.6.0' }]]);
  assert.deepEqual(f.commands, []);
});
