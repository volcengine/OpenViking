// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile as execFileCallback } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { directoryLinkType } from '../../daemon/src/platform/index.mjs';
import { pidIsAlive } from './deploy-lock.mjs';
import {
  assertSha256, assertVersion, download, downloadBase, fetchText, hostPlatform, releaseUrls,
} from './artifacts.mjs';

// Installs a published release (the latest, unless a version is named): download the archive CI built for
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
// ecosystem file PM2 reads, the four entry points, and a readable version.
export const RELEASE_ENTRY_FILES = Object.freeze([
  'ecosystem.config.cjs',
  path.join('packages', 'daemon', 'src', 'main.mjs'),
  path.join('packages', 'web', 'src', 'main.mjs'),
  path.join('packages', 'updater', 'src', 'main.mjs'),
  path.join('packages', 'cli', 'bin', 'ov-superagent.mjs'),
]);

export async function validateReleaseDir(release) {
  if (!(await stat(release).catch(() => null))?.isDirectory()) {
    throw new Error(`release directory does not exist: ${release}`);
  }
  for (const file of RELEASE_ENTRY_FILES) {
    if (!(await stat(path.join(release, file)).catch(() => null))?.isFile()) {
      throw new Error(`${release} is not a built release: ${file} is missing`);
    }
  }
  let version;
  try {
    version = JSON.parse(await readFile(path.join(release, 'package.json'), 'utf8'))?.version;
  } catch {
    throw new Error(`${release} is not a built release: package.json cannot be read`);
  }
  if (typeof version !== 'string' || !version) {
    throw new Error(`${release} is not a built release: package.json has no version`);
  }
  assertVersion(version);
  const metadata = await readReleaseMetadata(release);
  return { version, commit: typeof metadata?.commit === 'string' ? metadata.commit : null };
}

// Makes a release that is already under releases/ the current one: `release`
// is its directory name there, or its full path. Nothing is downloaded and
// "already the newest" is not asked; the caller chose this release.
export async function publishPreparedRelease({
  baseDir = path.join(os.homedir(), '.ov-superagent'),
  release,
} = {}) {
  if (typeof release !== 'string' || !release) throw new Error('release must name a directory under releases/');
  const releasesRoot = await realpath(path.join(baseDir, 'releases')).catch(() => {
    throw new Error(`no releases directory under ${baseDir}`);
  });
  const candidate = path.isAbsolute(release) ? release : path.join(releasesRoot, assertVersion(release));
  const resolved = await realpath(candidate).catch(() => {
    throw new Error(`release ${release} is not installed under ${releasesRoot}`);
  });
  if (path.dirname(resolved) !== releasesRoot) {
    throw new Error(`release ${release} must be a directory directly under ${releasesRoot}`);
  }
  const { version, commit } = await validateReleaseDir(resolved);
  const previousRelease = await currentRelease(baseDir);
  if (previousRelease === resolved) {
    return { release: resolved, version, commit, published: false, previousRelease };
  }
  await activateRelease(baseDir, resolved, previousRelease);
  return { release: resolved, version, commit, published: true, previousRelease };
}

// The file whose presence says a release's updater has the job API
// (POST /v1/restart, POST /v1/upgrade, GET /v1/jobs/<id>). `ovsa upgrade` moves
// the updater onto the target release before it posts the upgrade, so a release
// from before the job API would leave it with an updater it cannot talk to.
export const UPDATER_JOBS_MARKER = path.join('packages', 'updater', 'src', 'jobs.mjs');

export async function supportsUpdaterJobs(release) {
  return Boolean((await stat(path.join(release, UPDATER_JOBS_MARKER)).catch(() => null))?.isFile());
}

// A release is readied in releases/.pending-<pid>-<random> (and downloaded to
// releases/.download-<pid>-<time>.tar.gz) before it is moved into place. The
// pid is in the name because readying happens outside the deploy lock: it is
// how a later run tells a directory someone is still filling from one a killed
// run left behind.
export function stagingPrefix(releasesRoot, pid = process.pid) {
  return path.join(releasesRoot, `.pending-${pid}-`);
}

const STAGING_ENTRY = /^\.(?:pending|download)-(\d+)-/;
// A staging directory from before the pid was in its name.
const UNOWNED_STAGING_ENTRY = /^\.pending-(?!\d+-)/;
const UNOWNED_STAGING_MAX_AGE_MS = 86_400_000;

// Removes what killed runs left under releases/. Call it with the deploy lock
// held. This run's own entries and those of a process that is still alive are
// kept; one without a pid in its name goes once it is a day old.
export async function removeStaleStaging(releasesRoot, {
  pid = process.pid,
  isAlive = pidIsAlive,
  now = Date.now(),
} = {}) {
  const removed = [];
  for (const name of await readdir(releasesRoot).catch(() => [])) {
    const owner = STAGING_ENTRY.exec(name);
    let stale = false;
    if (owner) stale = Number(owner[1]) !== pid && !isAlive(Number(owner[1]));
    else if (UNOWNED_STAGING_ENTRY.test(name)) {
      const info = await stat(path.join(releasesRoot, name)).catch(() => null);
      stale = Boolean(info) && now - info.mtimeMs > UNOWNED_STAGING_MAX_AGE_MS;
    }
    if (!stale) continue;
    await rm(path.join(releasesRoot, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

// Downloads, verifies, unpacks and smoke-tests a published release (`version`,
// or the host's `latest`) in a temporary directory under releases/, touching
// neither releases/<version> nor `current`. Nothing here needs the deploy
// lock, so a slow download does not hold it. The result says where the files
// are (`path`) and has two ends: `install()` moves them to releases/<version>
// (call it under the lock) and returns that directory, `discard()` drops them.
// A release already on disk with that version is reused as it is.
export async function stageRelease({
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
  const installed = (release, commit) => ({
    path: release, version, commit, downloaded: false, previousRelease,
    install: async () => release,
    discard: async () => {},
  });
  if (previousMetadata?.version === version && previousMetadata?.platform === platformId) {
    return installed(previousRelease, previousMetadata.commit);
  }

  const releasesRoot = path.join(baseDir, 'releases');
  await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
  // A release an earlier upgrade already verified and unpacked is used from
  // disk (a failed one is removed before it can be found here). The updater may
  // be running from it by now, so it must not be unpacked over.
  const onDisk = async () => {
    const target = path.join(releasesRoot, version);
    const metadata = await readReleaseMetadata(target);
    return metadata?.version === version && metadata?.platform === platformId
      ? { release: await realpath(target), commit: metadata.commit } : null;
  };
  const found = await onDisk();
  if (found) return installed(found.release, found.commit);

  const urls = releaseUrls(base, version, platformId);
  const manifest = JSON.parse(await fetchText(urls.manifest, { fetchImpl }));
  const file = manifest?.files?.[platformId];
  if (manifest?.version !== version || !file?.sha256) throw new Error(`release ${version} has no build for ${platformId}`);

  const archive = path.join(releasesRoot, `.download-${process.pid}-${Date.now()}.tar.gz`);
  const pending = await mkdtemp(stagingPrefix(releasesRoot));
  let unpacked;
  try {
    await download(urls.artifact, archive, { fetchImpl });
    assertSha256(archive, file.sha256);
    if (Number.isInteger(file.size) && (await stat(archive)).size !== file.size) {
      throw new Error(`release archive size mismatch for ${version}`);
    }
    await execFileImpl(tarBin, ['-xzf', archive, '-C', pending], { timeout: 300_000 });
    const entries = await readdir(pending);
    if (entries.length !== 1) throw new Error('release archive must contain exactly one directory');
    unpacked = path.join(pending, entries[0]);
    const metadata = await readReleaseMetadata(unpacked);
    if (metadata?.version !== version || metadata?.platform !== platformId) {
      throw new Error(`release archive is ${metadata?.version}/${metadata?.platform}, expected ${version}/${platformId}`);
    }
    await smokeTestImpl(unpacked, { execFileImpl });
  } catch (error) {
    // Never leave a half-checked release where `current` could later point.
    await rm(pending, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(archive, { force: true });
  }
  const discard = () => rm(pending, { recursive: true, force: true });
  return {
    path: unpacked, version, commit: manifest.commit, downloaded: true, previousRelease,
    discard,
    async install() {
      try {
        // Someone else may have installed the same version meanwhile.
        const raced = await onDisk();
        if (raced) return raced.release;
        const target = path.join(releasesRoot, version);
        // A running release is never replaced in place, even one without metadata.
        const running = await currentRelease(baseDir);
        if (running && path.resolve(running) === path.resolve(target)) {
          throw new Error(`release ${version} is the one running; it cannot be reinstalled over itself`);
        }
        await rm(target, { recursive: true, force: true });
        await rename(unpacked, target);
        return target;
      } finally {
        await discard();
      }
    },
  };
}

// Stages and installs in one go, for a caller that already holds the lock.
export async function prepareRelease(options = {}) {
  const staged = await stageRelease(options);
  const release = await staged.install();
  return { release, version: staged.version, commit: staged.commit, downloaded: staged.downloaded, previousRelease: staged.previousRelease };
}

export async function publishLatestRelease(options = {}) {
  const baseDir = options.baseDir ?? path.join(os.homedir(), '.ov-superagent');
  const { release, version, commit, previousRelease } = await prepareRelease({ ...options, baseDir });
  if (release === previousRelease) return { release, version, commit, published: false, previousRelease };
  await activateRelease(baseDir, release, previousRelease);
  return { release, version, commit, published: true, previousRelease };
}
