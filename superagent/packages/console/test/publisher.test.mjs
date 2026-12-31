// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { findExecutable } from '../../daemon/src/platform/index.mjs';
// The Windows package does not ship the console (docs/windows-package.md), so its
// suite has no Windows behavior to measure. Keep the same cases for POSIX.
const test = (name, ...rest) => {
  const fn = rest.pop();
  const options = typeof rest[0] === 'object' && rest[0] !== null ? rest[0] : {};
  const skip = process.platform === 'win32' ? 'the Windows preview does not ship the console' : false;
  return nodeTest(name, { ...options, ...(skip ? { skip } : {}) }, fn);
};
import { activateRelease, ensureShortLauncher, publishLatestRelease } from '../src/publisher.mjs';
import { tryDeployLock } from '../src/deploy-lock.mjs';
import { hostPlatform, upgradeMode } from '../src/artifacts.mjs';

const BASE = 'https://releases.example/superagent';
const GITHUB = 'https://github.example/releases/download';
const SOURCES = [{ kind: 'tos', base: BASE }, { kind: 'github', base: GITHUB }];

// A bucket with real archives built the way build-release.mjs lays them out.
function bucket(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-publisher-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objects = new Map();
  const requests = [];
  // Published to TOS and, unless `on` says otherwise, to GitHub Releases too;
  // `corrupt` names the hosts whose manifest lists a wrong checksum (true: all).
  const publish = (version, { platform = 'linux-x64', corrupt = false, inner = {}, on = ['tos', 'github'], stage } = {}) => {
    const work = path.join(root, 'build', version);
    const directory = path.join(work, `superagent-${version}-${platform}`);
    fs.mkdirSync(path.join(directory, 'node', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'ecosystem.config.cjs'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(directory, 'release.json'), JSON.stringify({ version, platform, commit: `c-${version}`, ...inner }));
    stage?.(directory);
    const archive = path.join(work, 'archive.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', work, path.basename(directory)]);
    const bytes = fs.readFileSync(archive);
    for (const host of on) {
      const bad = corrupt === true || (Array.isArray(corrupt) && corrupt.includes(host));
      const sha256 = createHash('sha256').update(bad ? 'other' : bytes).digest('hex');
      const directory = host === 'tos' ? `${BASE}/releases/${version}` : `${GITHUB}/openviking-superagent@${version}`;
      objects.set(`${directory}/superagent-${version}-${platform}.tar.gz`, bytes);
      objects.set(`${directory}/release.json`, Buffer.from(JSON.stringify({
        version, commit: `c-${version}`, files: { [platform]: { name: `superagent-${version}-${platform}.tar.gz`, sha256, size: bytes.length } },
      })));
      objects.set(host === 'tos' ? `${BASE}/latest` : `${GITHUB}/openviking-superagent-latest/latest`, Buffer.from(`${version}\n`));
    }
  };
  const down = new Set();
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, headers: init.headers ?? {} });
    if ([...down].some(prefix => url.startsWith(prefix))) throw new TypeError('fetch failed');
    const body = objects.get(url);
    return body ? new Response(body) : new Response('missing', { status: 404 });
  };
  const baseDir = path.join(root, 'home', '.ov-superagent');
  fs.mkdirSync(baseDir, { recursive: true });
  const smoked = [];
  const options = {
    baseDir, env: { OV_SUPERAGENT_DOWNLOAD_BASE: BASE }, hostId: 'linux-x64', fetchImpl,
    smokeTestImpl: async (release) => { smoked.push(release); },
  };
  const current = () => fs.realpathSync(path.join(baseDir, 'current'));
  return { root, baseDir, publish, options, requests, smoked, current, objects, down };
}

test('installs the latest release, then reuses it until a newer one is published', async (t) => {
  const b = bucket(t);
  b.publish('0.5.0');
  const first = await publishLatestRelease(b.options);
  assert.equal(first.published, true);
  assert.equal(first.version, '0.5.0');
  assert.equal(first.commit, 'c-0.5.0');
  assert.equal(b.current(), path.join(b.baseDir, 'releases', '0.5.0'));
  assert.equal(b.smoked.length, 1);
  assert.match(path.basename(b.smoked[0]), /^superagent-0\.5\.0-linux-x64$/);
  assert.deepEqual(fs.readdirSync(path.join(b.baseDir, 'releases')), ['0.5.0'], 'no download or pending directory is left');

  const again = await publishLatestRelease(b.options);
  assert.equal(again.published, false);
  assert.equal(b.requests.filter(({ url }) => url.endsWith('.tar.gz')).length, 1, 'the same version is not downloaded twice');

  b.publish('0.6.0');
  const next = await publishLatestRelease(b.options);
  assert.equal(next.published, true);
  assert.equal(b.current(), path.join(b.baseDir, 'releases', '0.6.0'));
  assert.equal(fs.realpathSync(path.join(b.baseDir, 'rollback')), first.release);
});

test('Termux upgrades from the verified Linux arm64 archive and runs checks with native launchers', async t => {
  const b = bucket(t);
  assert.throws(() => hostPlatform('termux-arm64'), /no OpenViking SuperAgent build/);
  assert.equal(upgradeMode('termux-arm64'), 'release');
  assert.throws(() => upgradeMode('termux-x64'), /no automatic upgrade path/);
  const tools = path.join(b.root, 'tools');
  const nativeShell = path.join(tools, 'sh');
  const pm2Body = 'printf "PM2 fixture\\n"\n';
  fs.mkdirSync(tools);
  const shell = findExecutable('sh');
  assert.ok(shell);
  fs.symlinkSync(shell, nativeShell);
  fs.writeFileSync(path.join(tools, 'lark-cli'), `#!${nativeShell}\nprintf "lark-cli version 1.0.99\\n"\n`, { mode: 0o755 });
  const stage = (directory) => {
    fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'bin', 'pm2'), `#!/bin/sh\n${pm2Body}`, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'node', 'bin', 'node'), 'bundled Linux binary fixture');
  };
  b.publish('0.5.0', { platform: 'linux-arm64', stage });
  const options = {
    ...b.options,
    hostId: 'termux-arm64',
    env: { ...b.options.env, PATH: `${tools}:${process.env.PATH}` },
    smokeTestImpl: async (release, { env }) => {
      b.smoked.push(release);
      const node = path.join(release, 'node', 'bin', 'node');
      const pm2 = path.join(release, 'bin', 'pm2');
      assert.equal(fs.readlinkSync(node), process.execPath);
      assert.equal(fs.readFileSync(pm2, 'utf8'), `#!${nativeShell}\n${pm2Body}`);
      assert.equal(execFileSync(pm2, { env, encoding: 'utf8' }), 'PM2 fixture\n');
    },
  };
  const first = await publishLatestRelease(options);
  assert.equal(first.published, true);
  assert.equal(b.current(), first.release);
  assert.equal((await publishLatestRelease(options)).published, false);
  assert.deepEqual(b.requests.filter(({ url }) => url.endsWith('.tar.gz')).map(({ url }) => url), [
    `${BASE}/releases/0.5.0/superagent-0.5.0-linux-arm64.tar.gz`,
  ]);

  b.publish('0.6.0', { platform: 'linux-arm64', stage });
  const next = await publishLatestRelease(options);
  const rollback = path.join(b.baseDir, 'rollback');
  assert.equal(fs.realpathSync(rollback), first.release);

  // A bad staged copy of a version already kept for rollback cannot replace it.
  b.publish('0.5.0', { platform: 'linux-arm64', stage });
  await assert.rejects(publishLatestRelease({
    ...options, smokeTestImpl: async () => { throw new Error('native Pi check failed'); },
  }), /native Pi check failed/);
  assert.equal(b.current(), next.release);
  assert.equal(fs.realpathSync(rollback), first.release);
  assert.equal(fs.readlinkSync(path.join(first.release, 'node', 'bin', 'node')), process.execPath);
  assert.deepEqual(fs.readdirSync(path.join(b.baseDir, 'releases')).sort(), ['0.5.0', '0.6.0']);
});

test('a release that fails its checksum or smoke test never becomes current', async (t) => {
  const b = bucket(t);
  b.publish('0.5.0');
  const good = await publishLatestRelease(b.options);

  b.publish('0.6.0', { corrupt: true });
  await assert.rejects(publishLatestRelease(b.options), /SHA-256 mismatch/);
  assert.equal(b.current(), good.release);

  b.publish('0.6.1');
  await assert.rejects(publishLatestRelease({ ...b.options, smokeTestImpl: async () => { throw new Error('node: GLIBC_2.28 not found'); } }),
    /GLIBC/);
  assert.equal(b.current(), good.release);
  assert.deepEqual(fs.readdirSync(path.join(b.baseDir, 'releases')), ['0.5.0']);

  b.publish('0.6.2', { inner: { platform: 'darwin-arm64' } });
  await assert.rejects(publishLatestRelease(b.options), /expected 0\.6\.2\/linux-x64/);
  assert.equal(b.current(), good.release);
});

test('the download base comes from the installed release', async (t) => {
  const b = bucket(t);
  b.publish('0.5.0', { inner: { downloadBase: BASE } });
  await publishLatestRelease(b.options);
  b.publish('0.6.0');
  const result = await publishLatestRelease({ ...b.options, env: {} });
  assert.equal(result.version, '0.6.0');

  const empty = bucket(t);
  await assert.rejects(publishLatestRelease({ ...empty.options, env: {} }), /set OV_SUPERAGENT_DOWNLOAD_BASE/);
});

test('a release records TOS and GitHub Releases as its sources, keeping downloadBase for older releases', async () => {
  const { downloadSources, releaseSources } = await import('../src/artifacts.mjs');
  assert.deepEqual(releaseSources(`${BASE}/`), [
    { kind: 'tos', base: BASE }, { kind: 'github', base: 'https://github.com/volcengine/OpenViking/releases/download' },
  ]);
  assert.deepEqual(releaseSources(BASE, ''), [{ kind: 'tos', base: BASE }]);
  // A release from before `sources` keeps upgrading from its downloadBase alone.
  assert.deepEqual(downloadSources({}, { downloadBase: BASE }), [{ kind: 'tos', base: BASE }]);
  assert.deepEqual(downloadSources({}, { downloadBase: BASE, sources: SOURCES }), SOURCES);
  // OV_SUPERAGENT_DOWNLOAD_BASE alone keeps upgrades on that location, as for the installers.
  assert.deepEqual(downloadSources({ OV_SUPERAGENT_DOWNLOAD_BASE: 'https://mirror.example/' }, { sources: SOURCES }), [{ kind: 'tos', base: 'https://mirror.example' }]);
  assert.deepEqual(downloadSources({ OV_SUPERAGENT_DOWNLOAD_BASE: 'https://mirror.example', OV_SUPERAGENT_GITHUB_BASE: GITHUB }, {}), [
    { kind: 'tos', base: 'https://mirror.example' }, { kind: 'github', base: GITHUB },
  ]);
  assert.deepEqual(downloadSources({ OV_SUPERAGENT_GITHUB_BASE: '' }, { sources: SOURCES }), [{ kind: 'tos', base: BASE }]);
  assert.deepEqual(downloadSources({}, { downloadBase: BASE, sources: [{ kind: 'ftp', base: 'ftp://x' }] }), [{ kind: 'tos', base: BASE }]);
});

test('upgrades from GitHub Releases when TOS cannot serve a checked archive, latest, manifest and archive from one source', async (t) => {
  const b = bucket(t);
  // Every release records both sources, as build-release.mjs writes them.
  const inner = { downloadBase: BASE, sources: SOURCES };
  b.publish('0.5.0', { inner });
  await publishLatestRelease(b.options);
  const options = { ...b.options, env: {} };
  const tarballs = () => b.requests.map(({ url }) => url).filter(url => url.endsWith('.tar.gz'));

  // TOS answers first in the order and serves the whole upgrade.
  b.requests.length = 0;
  b.publish('0.6.0', { inner });
  assert.equal((await publishLatestRelease(options)).version, '0.6.0');
  assert.deepEqual(b.requests.map(({ url }) => url), [
    `${BASE}/latest`, `${BASE}/releases/0.6.0/release.json`, `${BASE}/releases/0.6.0/superagent-0.6.0-linux-x64.tar.gz`,
  ]);

  // TOS is down: GitHub Releases serves latest, manifest and archive.
  b.requests.length = 0;
  b.publish('0.7.0', { inner });
  b.down.add(BASE);
  const github = await publishLatestRelease(options);
  assert.equal(github.version, '0.7.0');
  assert.equal(b.current(), path.join(b.baseDir, 'releases', '0.7.0'));
  assert.deepEqual(b.requests.map(({ url }) => url).filter(url => url.startsWith(GITHUB)), [
    `${GITHUB}/openviking-superagent-latest/latest`, `${GITHUB}/openviking-superagent@0.7.0/release.json`,
    `${GITHUB}/openviking-superagent@0.7.0/superagent-0.7.0-linux-x64.tar.gz`,
  ]);
  b.down.clear();

  // A checksum mismatch on TOS: the same check passes against GitHub's manifest.
  b.requests.length = 0;
  b.publish('0.8.0', { inner, corrupt: ['tos'] });
  assert.equal((await publishLatestRelease(options)).version, '0.8.0');
  assert.deepEqual(tarballs(), [
    `${BASE}/releases/0.8.0/superagent-0.8.0-linux-x64.tar.gz`,
    `${GITHUB}/openviking-superagent@0.8.0/superagent-0.8.0-linux-x64.tar.gz`,
  ]);
  assert.deepEqual(fs.readdirSync(path.join(b.baseDir, 'releases')).filter(name => name.startsWith('.')), [], 'no download is left behind');

  // TOS already serves the running version: nothing is asked of GitHub.
  b.requests.length = 0;
  b.publish('0.9.0', { inner, on: ['github'] });
  const same = await publishLatestRelease(options);
  assert.equal(same.published, false);
  assert.deepEqual(b.requests.map(({ url }) => url), [`${BASE}/latest`]);
});

test('when every source fails the upgrade fails and current stays', async (t) => {
  const b = bucket(t);
  b.publish('0.5.0', { inner: { downloadBase: BASE, sources: SOURCES } });
  const good = await publishLatestRelease(b.options);
  const options = { ...b.options, env: {} };
  b.publish('0.6.0', { corrupt: true });
  await assert.rejects(publishLatestRelease(options), (error) => {
    assert.match(error.message, new RegExp(`^${BASE.replaceAll('.', '\\.')}: SHA-256 mismatch.*; ${GITHUB.replaceAll('.', '\\.')}: SHA-256 mismatch`));
    return true;
  });
  b.down.add(BASE).add(GITHUB);
  await assert.rejects(publishLatestRelease(options), /fetch failed.*fetch failed/);
  assert.equal(b.current(), good.release);
  assert.deepEqual(fs.readdirSync(path.join(b.baseDir, 'releases')), ['0.5.0']);
});

test('a running release without metadata is never reinstalled over itself', async (t) => {
  const b = bucket(t);
  const running = path.join(b.baseDir, 'releases', '0.5.0');
  fs.mkdirSync(running, { recursive: true });
  fs.symlinkSync(running, path.join(b.baseDir, 'current'));
  b.publish('0.5.0');
  await assert.rejects(publishLatestRelease(b.options), /cannot be reinstalled over itself/);
  assert.ok(fs.existsSync(running));
});

nodeTest('an in-place upgrade adds the ovsa launchers a home from before them lacks', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-launcher-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const bin = path.join(baseDir, 'bin');
  const release = path.join(baseDir, 'releases', '1.0.0');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ov-superagent'), '#!/bin/sh\nexec node cli "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ov-superagent.cmd'), '@echo off\r\n');
  await activateRelease(baseDir, release, null);
  assert.equal(fs.readFileSync(path.join(bin, 'ovsa'), 'utf8'), '#!/bin/sh\nexec node cli "$@"\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(bin, 'ovsa')).mode & 0o111, 0o111);
  assert.equal(fs.readFileSync(path.join(bin, 'ovsa.cmd'), 'utf8'), '@echo off\r\n');
  // An existing ovsa launcher is kept, and a second run creates nothing.
  fs.writeFileSync(path.join(bin, 'ovsa'), 'custom');
  assert.deepEqual(await ensureShortLauncher(baseDir), []);
  assert.equal(fs.readFileSync(path.join(bin, 'ovsa'), 'utf8'), 'custom');
  // No launcher to copy from: nothing is written.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.deepEqual(await ensureShortLauncher(empty), []);
});

test('takes deploy.lock only after the download, and releases it', async (t) => {
  const b = bucket(t);
  b.publish('0.5.0');
  const events = [];
  const lock = async (baseDir) => {
    events.push(`lock after ${b.requests.filter(({ url }) => url.endsWith('.tar.gz')).length} download(s)`);
    const unlock = tryDeployLock(baseDir);
    return async () => { events.push('unlock'); await unlock(); };
  };
  const result = await publishLatestRelease({ ...b.options, lock });
  assert.equal(result.published, true);
  assert.deepEqual(events, ['lock after 1 download(s)', 'unlock']);
  assert.equal(fs.existsSync(path.join(b.baseDir, 'deploy.lock')), false);

  // A release that fails its smoke test under the lock releases it once, and
  // is not retried from another host: the archive verified, the build is bad.
  b.publish('0.6.0');
  events.length = 0;
  await assert.rejects(publishLatestRelease({
    ...b.options, lock, smokeTestImpl: async () => { throw new Error('bundled node does not start'); },
  }), /bundled node does not start/);
  assert.deepEqual(events, ['lock after 2 download(s)', 'unlock']);
  assert.equal(fs.existsSync(path.join(b.baseDir, 'deploy.lock')), false);
});
