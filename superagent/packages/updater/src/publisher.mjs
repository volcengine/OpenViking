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

// Installs a published release: download the archive CI built for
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

// What a release directory must hold before anything is started from it: the
// ecosystem file PM2 reads, the four entry points, and a package.json version.
const RELEASE_ENTRY_FILES = [
  'ecosystem.config.cjs',
  path.join('packages', 'daemon', 'src', 'main.mjs'),
  path.join('packages', 'web', 'src', 'main.mjs'),
  path.join('packages', 'updater', 'src', 'main.mjs'),
  path.join('packages', 'cli', 'bin', 'ov-superagent.mjs'),
];

export async function validateReleaseDir(release) {
  for (const file of RELEASE_ENTRY_FILES) {
    if (!(await stat(path.join(release, file)).catch(() => null))?.isFile()) {
      throw new Error(`${release} is not a built release: ${file} is missing`);
    }
  }
  const version = await readFile(path.join(release, 'package.json'), 'utf8')
    .then((text) => JSON.parse(text)?.version, () => null);
  if (typeof version !== 'string') throw new Error(`${release} is not a built release: package.json has no version`);
  return { version: assertVersion(version), commit: (await readReleaseMetadata(release))?.commit ?? null };
}

// An updater without packages/updater/src/jobs.mjs has no job API, so
// `ovsa upgrade` cannot hand an upgrade to it.
export const UPDATER_JOBS_MARKER = path.join('packages', 'updater', 'src', 'jobs.mjs');

export async function supportsUpdaterJobs(release) {
  return Boolean((await stat(path.join(release, UPDATER_JOBS_MARKER)).catch(() => null))?.isFile());
}

// Downloads, verifies, unpacks and smoke-tests a published release (the
// latest unless `version` is named) into releases/<version>, without making it
// current. A version already unpacked there is used as it is: it was checked
// before it was moved into place, and the updater may be running from it.
export async function prepareRelease({
  baseDir = path.join(os.homedir(), '.ov-superagent'),
  env = process.env,
  platformId = hostPlatform(),
  fetchImpl = globalThis.fetch,
  tarBin = env.TAR_BIN || 'tar',
  execFileImpl = execFile,
  smokeTestImpl = defaultSmokeTest,
  version: wanted = null,
} = {}) {
  const previousRelease = await currentRelease(baseDir);
  const previousMetadata = await readReleaseMetadata(previousRelease);
  const base = downloadBase(env, previousMetadata);
  const version = assertVersion(wanted ?? (await fetchText(`${base}/latest`, { fetchImpl })).trim());
  if (previousMetadata?.version === version && previousMetadata?.platform === platformId) {
    return { release: previousRelease, version, commit: previousMetadata.commit, previousRelease };
  }
  const releasesRoot = path.join(baseDir, 'releases');
  const target = path.join(releasesRoot, version);
  const existing = await readReleaseMetadata(target);
  if (existing?.version === version && existing?.platform === platformId) {
    return { release: await realpath(target), version, commit: existing.commit, previousRelease };
  }
  // A running release is never replaced in place, even one without metadata.
  if (previousRelease && path.resolve(previousRelease) === path.resolve(target)) {
    throw new Error(`release ${version} is the one running; it cannot be reinstalled over itself`);
  }

  const urls = releaseUrls(base, version, platformId);
  const manifest = JSON.parse(await fetchText(urls.manifest, { fetchImpl }));
  const file = manifest?.files?.[platformId];
  if (manifest?.version !== version || !file?.sha256) throw new Error(`release ${version} has no build for ${platformId}`);

  await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
  const archive = path.join(releasesRoot, `.download-${process.pid}-${Date.now()}.tar.gz`);
  const pending = await mkdtemp(path.join(releasesRoot, '.pending-'));
  try {
    await download(urls.artifact, archive, { fetchImpl });
    assertSha256(archive, file.sha256);
    if (Number.isInteger(file.size) && (await stat(archive)).size !== file.size) {
      throw new Error(`release archive size mismatch for ${version}`);
    }
    await execFileImpl(tarBin, ['-xzf', archive, '-C', pending], { timeout: 300_000 });
    const entries = await readdir(pending);
    if (entries.length !== 1) throw new Error('release archive must contain exactly one directory');
    const unpacked = path.join(pending, entries[0]);
    const metadata = await readReleaseMetadata(unpacked);
    if (metadata?.version !== version || metadata?.platform !== platformId) {
      throw new Error(`release archive is ${metadata?.version}/${metadata?.platform}, expected ${version}/${platformId}`);
    }
    // Checked before it is moved into place, so releases/<version> never holds
    // a release that failed.
    await smokeTestImpl(unpacked, { execFileImpl });
    await rm(target, { recursive: true, force: true });
    await rename(unpacked, target);
  } finally {
    await rm(archive, { force: true });
    await rm(pending, { recursive: true, force: true });
  }
  return { release: target, version, commit: manifest.commit, previousRelease };
}

export async function publishLatestRelease(options = {}) {
  const baseDir = options.baseDir ?? path.join(os.homedir(), '.ov-superagent');
  const prepared = await prepareRelease({ ...options, baseDir });
  const published = prepared.release !== prepared.previousRelease;
  if (published) await activateRelease(baseDir, prepared.release, prepared.previousRelease);
  return { ...prepared, published };
}

// Makes a release already under releases/ (named by its directory) current.
export async function publishPreparedRelease({ baseDir = path.join(os.homedir(), '.ov-superagent'), release } = {}) {
  const releasesRoot = await realpath(path.join(baseDir, 'releases'));
  const resolved = await realpath(path.join(releasesRoot, path.basename(String(release)))).catch(() => {
    throw new Error(`release ${release} is not installed under ${releasesRoot}`);
  });
  if (path.dirname(resolved) !== releasesRoot) throw new Error(`release ${release} must be a directory directly under ${releasesRoot}`);
  const { version, commit } = await validateReleaseDir(resolved);
  const previousRelease = await currentRelease(baseDir);
  const published = previousRelease !== resolved;
  if (published) await activateRelease(baseDir, resolved, previousRelease);
  return { release: resolved, version, commit, published, previousRelease };
}
