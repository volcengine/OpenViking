// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile as execFileCallback } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { directoryLinkType } from '../../daemon/src/platform/index.mjs';
import {
  assertSha256, assertVersion, download, downloadBase, fetchText, hostPlatform, releaseUrls,
} from './artifacts.mjs';

// Installs the latest published release: download the archive CI built for
// this platform, check its SHA-256 against the release manifest, unpack it
// next to the other releases, smoke-test it with its own Node, then move the
// `current` link (the previous release becomes `rollback`). Nothing is
// compiled, installed from npm, or tested on this machine.

const execFile = promisify(execFileCallback);
export const RELEASE_METADATA = 'release.json';
// A Windows preview package describes itself in windows-preview.json; both files
// name the version, platform and commit the updater reports.
export const WINDOWS_RELEASE_METADATA = 'windows-preview.json';
const RELEASE_METADATA_FILES = [RELEASE_METADATA, WINDOWS_RELEASE_METADATA];

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export async function currentRelease(baseDir) {
  // `baseDir` may be reached through a symlink (for example /home ->
  // /srv/home); compare canonical paths.
  const releasesRoot = await realpath(path.join(baseDir, 'releases')).catch((error) => {
    if (error?.code === 'ENOENT') return path.resolve(baseDir, 'releases');
    throw error;
  });
  const release = await realpath(path.join(baseDir, 'current')).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!release) return null;
  if (!isInside(releasesRoot, release)) throw new Error(`current release must resolve inside ${releasesRoot}`);
  return release;
}

export async function readReleaseMetadata(release) {
  if (!release) return null;
  for (const name of RELEASE_METADATA_FILES) {
    try {
      return JSON.parse(await readFile(path.join(release, name), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
  }
  return null;
}

// The platform adapter names the link type: a junction on Windows, which is
// what the PowerShell installer writes and what needs no privilege to create.
const JUNCTION = directoryLinkType === 'junction';

async function atomicSymlink(target, linkPath) {
  const temporary = `${linkPath}.pending-${process.pid}-${Date.now()}`;
  await symlink(target, temporary, directoryLinkType);
  try {
    // Windows cannot rename a directory link over an existing one, so the old
    // link goes first - the same two steps the PowerShell installer takes.
    if (JUNCTION) await rm(linkPath, { force: true });
    await rename(temporary, linkPath);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// The release runs on the Node it ships: check that Node starts on this
// machine (glibc, CPU) and that the managed Pi is the pinned version.
export async function defaultSmokeTest(release, { execFileImpl = execFile } = {}) {
  const node = path.join(release, 'node', 'bin', 'node');
  await execFileImpl(node, [path.join(release, 'packages', 'daemon', 'scripts', 'check-pi.mjs')], {
    cwd: release, timeout: 60_000,
  });
  await execFileImpl(node, [path.join(release, 'packages', 'cli', 'bin', 'ov-superagent.mjs'), '--version'], {
    cwd: release, timeout: 30_000,
  });
}

// Unpacks `archive` into releasesRoot/<version>; the archive holds one
// directory whose release.json names that version and platform.
export async function unpackRelease(archive, { releasesRoot, version, platformId, keep = null, tarBin = 'tar', execFileImpl = execFile }) {
  const target = path.join(releasesRoot, version);
  // A running release is never replaced in place, even one without metadata.
  if (keep && path.resolve(keep) === path.resolve(target)) {
    throw new Error(`release ${version} is the one running; it cannot be reinstalled over itself`);
  }
  const pending = await mkdtemp(path.join(releasesRoot, '.pending-'));
  try {
    await execFileImpl(tarBin, ['-xzf', archive, '-C', pending], { timeout: 300_000 });
    const entries = await readdir(pending);
    if (entries.length !== 1) throw new Error('release archive must contain exactly one directory');
    const unpacked = path.join(pending, entries[0]);
    const metadata = await readReleaseMetadata(unpacked);
    if (metadata?.version !== version || metadata?.platform !== platformId) {
      throw new Error(`release archive is ${metadata?.version}/${metadata?.platform}, expected ${version}/${platformId}`);
    }
    await rm(target, { recursive: true, force: true });
    await rename(unpacked, target);
    return target;
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

export async function activateRelease(baseDir, release, previousRelease) {
  if (previousRelease && previousRelease !== release) {
    await atomicSymlink(previousRelease, path.join(baseDir, 'rollback'));
  }
  await atomicSymlink(release, path.join(baseDir, 'current'));
  await ensureShortLauncher(baseDir).catch(() => {});
}

// `ovsa` is the short command. A home installed before it existed only has the
// ov-superagent launcher, and an in-place upgrade does not rerun the installer,
// so copy that launcher (bin/ov-superagent, or bin\ov-superagent.cmd) to the
// short name when it is missing. An existing ovsa launcher is left alone.
export async function ensureShortLauncher(baseDir) {
  const bin = path.join(baseDir, 'bin');
  const created = [];
  for (const [from, to] of [['ov-superagent', 'ovsa'], ['ov-superagent.cmd', 'ovsa.cmd']]) {
    const source = path.join(bin, from);
    const target = path.join(bin, to);
    if (!(await stat(source).catch(() => null))?.isFile()) continue;
    if (await stat(target).catch(() => null)) continue;
    await copyFile(source, target);
    await chmod(target, (await stat(source)).mode & 0o777);
    created.push(target);
  }
  return created;
}

export async function publishLatestRelease({
  baseDir = path.join(os.homedir(), '.ov-superagent'),
  env = process.env,
  platformId = hostPlatform(),
  fetchImpl = globalThis.fetch,
  tarBin = env.TAR_BIN || 'tar',
  execFileImpl = execFile,
  smokeTestImpl = defaultSmokeTest,
  // Takes deploy.lock. The download and checksum run before it, so a slow
  // download never holds the lock; unpack, smoke test and activation run in it.
  lock = null,
} = {}) {
  let previousRelease = await currentRelease(baseDir);
  const previousMetadata = await readReleaseMetadata(previousRelease);
  const base = downloadBase(env, previousMetadata);
  const version = assertVersion((await fetchText(`${base}/latest`, { fetchImpl })).trim());
  if (previousMetadata?.version === version && previousMetadata?.platform === platformId) {
    return { release: previousRelease, version, commit: previousMetadata.commit, published: false, previousRelease };
  }

  const urls = releaseUrls(base, version, platformId);
  const manifest = JSON.parse(await fetchText(urls.manifest, { fetchImpl }));
  const file = manifest?.files?.[platformId];
  if (manifest?.version !== version || !file?.sha256) throw new Error(`release ${version} has no build for ${platformId}`);

  const releasesRoot = path.join(baseDir, 'releases');
  await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
  const archive = path.join(releasesRoot, `.download-${process.pid}-${Date.now()}.tar.gz`);
  let release = null;
  let unlock = null;
  try {
    await download(urls.artifact, archive, { fetchImpl });
    assertSha256(archive, file.sha256);
    if (Number.isInteger(file.size) && (await stat(archive)).size !== file.size) {
      throw new Error(`release archive size mismatch for ${version}`);
    }
    if (lock) {
      unlock = await lock(baseDir);
      // Another deploy may have moved `current` while we downloaded.
      previousRelease = await currentRelease(baseDir);
      const now = await readReleaseMetadata(previousRelease);
      if (now?.version === version && now?.platform === platformId) {
        return { release: previousRelease, version, commit: now.commit, published: false, previousRelease };
      }
    }
    release = await unpackRelease(archive, { releasesRoot, version, platformId, keep: previousRelease, tarBin, execFileImpl });
    await smokeTestImpl(release, { execFileImpl });
  } catch (error) {
    // Never leave a half-checked release where `current` could later point.
    if (release && release !== previousRelease) await rm(release, { recursive: true, force: true });
    if (unlock) await unlock();
    throw error;
  } finally {
    await rm(archive, { force: true });
    if (unlock && !release) await unlock(); // unchanged after the lock
  }
  try {
    await activateRelease(baseDir, release, previousRelease);
  } finally {
    if (unlock) await unlock();
  }
  return { release, version, commit: manifest.commit, published: true, previousRelease };
}
