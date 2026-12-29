// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { tryDeployLock } from './deploy-lock.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import * as platform from '../../daemon/src/platform/index.mjs';
import { capabilities } from '../../daemon/src/capabilities.mjs';
import {
  assertUpgradeTarget,
  defaultReleaseLink,
  defaultConsoleEndpoint,
  getUpgradeTargets,
  loadTargets,
  consoleTokenPath,
} from './targets.mjs';
import { currentRelease, publishLatestRelease, readReleaseMetadata } from './publisher.mjs';
import { clearPublication, readPublication, recordPublication } from './publication-record.mjs';
import { notifyJobOwners } from './owner-notices.mjs';
import { upgradeMode } from './artifacts.mjs';
import { pm2Bin as releasePm2Bin } from './pm2-platform.mjs';
import { publishWithInstaller, republishPrevious } from './windows-installer.mjs';
import {
  cleanPm2ControlEnv,
  isInside,
  pagePm2Env,
  pm2Processes,
  pm2StopTimeout,
  releaseOfRunningProcess,
  requestPm2Env,
  resolveRelease,
  startApp,
  waitUntilReady,
} from './pm2.mjs';

export { cleanPm2ControlEnv, requestPm2Env, resolveRelease, verifyPm2App } from './pm2.mjs';

const { loadDeploymentManifest } = createRequire(import.meta.url)('../../../deployment-config.cjs');

// pm2 is a shell shim on POSIX and a batch file on Windows; the platform adapter
// runs the Node entrypoint behind either one.
const execFile = promisify(platform.execFile);
// A request carries the caller's pm2 control environment (requestPm2Env), so it
// is allowed the size of one.
const MAX_BODY_BYTES = 262_144;
// superagent-<instance>; superagent-console shares the prefix but is never pruned.
// The superagent-web or superagent-updater of a release from before the console
// is pruned like a removed instance.
const MANAGED_DAEMON_APP = /^superagent-(?!console$)[a-z][a-z0-9-]{0,31}$/;

function writeJson(response, statusCode, body) {
  const text = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new Error('request body must be JSON');
  }
}

async function removeStaleManagedDaemonApps({ targets, release, pm2Bin, execFileImpl, pm2Env }) {
  const configuredApps = new Set(getUpgradeTargets('all', targets).map(([, spec]) => spec.app));
  const releasesRoot = path.dirname(release);
  const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env });
  const removedApps = [];

  for (const processInfo of processes) {
    const app = processInfo?.name;
    if (typeof app !== 'string' || !MANAGED_DAEMON_APP.test(app) || configuredApps.has(app)) continue;
    const execPath = await realpath(processInfo.pm2_env?.pm_exec_path || '').catch(() => null);
    if (!execPath || !isInside(releasesRoot, execPath)) continue;
    await execFileImpl(pm2Bin, ['delete', app], { timeout: pm2StopTimeout(processInfo), env: pm2Env });
    removedApps.push(app);
  }

  return removedApps;
}

async function previousConfigForProcess(processInfo, release) {
  const execPath = processInfo?.pm2_env?.pm_exec_path;
  if (!execPath) throw new Error(`${processInfo?.name || 'PM2 app'} has no executable path`);

  const baseDir = path.dirname(path.dirname(release));
  const releasesRoot = path.join(baseDir, 'releases');
  const currentLink = path.join(baseDir, 'current');
  let previousRelease;

  // PM2 preserves the literal script path it was first given. If that path
  // uses `current`, resolving it after publication points at the new release,
  // not the code the live process actually loaded. The publisher's rollback
  // link is the only trustworthy previous release in that case.
  if (isInside(currentLink, path.resolve(execPath))) {
    previousRelease = await realpath(path.join(baseDir, 'rollback')).catch(() => {
      throw new Error(`cannot safely determine the previous release for ${processInfo.name}`);
    });
  } else {
    const resolvedExec = await realpath(execPath).catch(() => {
      throw new Error(`cannot resolve the previous executable for ${processInfo.name}`);
    });
    if (!isInside(releasesRoot, resolvedExec)) {
      throw new Error(`${processInfo.name} is running outside the managed releases directory`);
    }
    const [releaseName] = path.relative(releasesRoot, resolvedExec).split(path.sep);
    previousRelease = await realpath(path.join(releasesRoot, releaseName));
  }

  if (!isInside(releasesRoot, previousRelease)) {
    throw new Error(`previous release for ${processInfo.name} is outside the managed releases directory`);
  }
  const previousConfig = await realpath(path.join(previousRelease, 'ecosystem.config.cjs'));
  if (!isInside(previousRelease, previousConfig)) {
    throw new Error(`previous ecosystem config for ${processInfo.name} resolves outside its release`);
  }
  return previousConfig;
}

// PM2 can finish deleting the app after its CLI has timed out. Wait briefly
// for an in-flight stop, but never replace an app whose absence is unconfirmed.
async function confirmDeleted(app, options) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const processes = await pm2Processes({ ...options, commandTimeoutMs: Math.max(1, deadline - Date.now()) });
    const matches = processes.filter((info) => info?.name === app);
    if (!matches.length) return true;
    if (matches.length !== 1 || matches[0].pm2_env?.status !== 'stopping') return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function upgradeApp(spec, {
  baseDir,
  release,
  configPath,
  pm2Bin,
  execFileImpl,
  fetchImpl,
  readyOptions,
  pm2Env,
  restart = false,
}) {
  const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env });
  const previous = processes.find((processInfo) => processInfo?.name === spec.app) || null;
  const previousWasOnline = previous?.pm2_env?.status === 'online';
  // pm2 stops the app for up to its own kill_timeout before it SIGKILLs it, so
  // every wait for delete or stop has to outlast that, not end with it.
  const stopTimeout = pm2StopTimeout(previous);
  // Already on the release being published and answering: restarting it would
  // only take a working instance down, which is what makes `upgrade` on the
  // installed version a no-op. An instance still behind keeps its restart, and
  // so does one whose agent CLI was just updated (`restart`): it runs the old one.
  if (!restart && previousWasOnline && (await releaseOfRunningProcess(baseDir, previous)) === path.basename(release)) {
    const ready = await waitUntilReady(spec.readyUrl, fetchImpl, { ...(readyOptions ?? {}), attempts: 2, intervalMs: 500 })
      .then(() => true, () => false);
    if (ready) return { skipped: true };
  }
  const previousConfig = previous ? await previousConfigForProcess(previous, release) : null;
  if (previous) {
    try {
      await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: stopTimeout, env: pm2Env });
    } catch (error) {
      const deleted = await confirmDeleted(spec.app, { pm2Bin, execFileImpl, pm2Env }).catch(() => false);
      if (!deleted) throw error;
    }
  }

  try {
    await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
  } catch (error) {
    await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: stopTimeout, env: pm2Env }).catch(() => {});
    if (previousConfig) {
      await execFileImpl(pm2Bin, [
        'start',
        previousConfig,
        '--only',
        spec.app,
        '--update-env',
      ], { timeout: 60_000, env: pm2Env }).catch(() => {});
      if (previousWasOnline) {
        await waitUntilReady(spec.readyUrl, fetchImpl, readyOptions).catch(() => {});
      } else {
        await execFileImpl(pm2Bin, ['stop', spec.app], { timeout: stopTimeout, env: pm2Env }).catch(() => {});
      }
    }
    throw error;
  }
  // The release it ran before, for the owner's notice (null when pm2 knew it
  // only through `current`).
  return { skipped: false, from: previous ? await releaseOfRunningProcess(baseDir, previous) : null };
}

function describeFailure(error) {
  return String(error?.message || error);
}

// Explicit restarts (including auth changes) and release changes replace the
// console. It cannot replace itself inside its own pm2 process (pm2 kills the process tree
// on delete), so a detached worker outlives it: the worker is orphaned
// before the delete, then starts superagent-console from the new release.
// Hand-over (ecosystem.config.cjs): the superagent-updater it also deletes is
// this process when a release from before the rename started it.
export function scheduleConsoleRestart({
  release,
  pm2Bin,
  pm2Env,
  spawnImpl = spawn,
  implementation = platform,
}) {
  const configPath = path.join(release, 'ecosystem.config.cjs');
  const releasePm2 = releasePm2Bin(release, implementation);
  const pm2 = fs.existsSync(releasePm2) ? releasePm2 : pm2Bin;
  if (!implementation.supportsShellScripts) {
    // A short-lived Node parent breaks the PM2 process tree before deletion.
    // Never pass a batch file to START (it opens cmd /K on Windows).
    const launch = `
      const [worker, ...args] = process.argv.slice(1);
      require('node:child_process').spawn(process.execPath, ['-e', worker, ...args],
        { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    `;
    const worker = `
      const { spawnSync } = require('node:child_process');
      const [shell, pm2, config] = process.argv.slice(1);
      const run = (command) => spawnSync(shell, ['/d', '/v:off', '/s', '/c',
        '" "%OV_RESTART_PM2%" ' + command + '"'], {
        windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore',
        env: { ...process.env, OV_RESTART_PM2: pm2, OV_RESTART_CONFIG: config },
      }).status;
      setTimeout(() => {
        run('delete superagent-updater');
        run('delete superagent-console');
        if (run('start "%OV_RESTART_CONFIG%" --only superagent-console --update-env') === 0)
          run('save');
      }, 2000);
    `;
    const child = spawnImpl(process.execPath, ['-e', launch, worker,
      process.env.ComSpec || 'cmd.exe', pm2, configPath], {
      detached: true, windowsHide: true, stdio: 'ignore', env: { ...pm2Env },
    });
    child.unref();
    return;
  }
  const shell = '(sleep 2; "$PM2" delete superagent-updater >/dev/null 2>&1; '
    + '"$PM2" delete superagent-console >/dev/null 2>&1; '
    + '"$PM2" start "$CONFIG" --only superagent-console --update-env >/dev/null 2>&1; '
    + '"$PM2" save >/dev/null 2>&1) </dev/null >/dev/null 2>&1 &';
  const shellBin = fs.existsSync('/bin/sh')
    ? '/bin/sh'
    : implementation.findExecutable('sh', pm2Env) || implementation.findExecutable('sh');
  if (!shellBin) throw new Error('A POSIX shell is required to restart the console');
  const child = spawnImpl(shellBin, ['-c', shell], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...pm2Env,
      PM2: pm2,
      CONFIG: configPath,
    },
  });
  child.unref();
}

export async function upgradeTarget(target, {
  releaseLink = process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink(),
  pm2Bin = process.env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  fetchImpl = globalThis.fetch,
  readyOptions,
  pm2Env = cleanPm2ControlEnv(),
  publishReleaseImpl = null,
  publishOptions = {},
  mode = upgradeMode(),
  republishPreviousImpl = republishPrevious,
  restartSelfImpl = null,
  updateRuntimes = async () => [],
  selfEntry = fileURLToPath(import.meta.url),
} = {}) {
  // The manifest is read on every request, so an instance added since the
  // console started is already a valid target.
  assertUpgradeTarget(target, loadTargets());
  const baseDir = path.dirname(path.resolve(releaseLink));
  const installerMode = mode === 'installer';
  // Windows publishes through the installer the release ships; it verifies,
  // unpacks and switches the release links itself (see windows-installer.mjs).
  const publish = publishReleaseImpl ?? (installerMode
    ? (options) => publishWithInstaller({ baseDir, env: process.env, execFileImpl, ...options })
    : publishLatestRelease);
  // The Windows installer takes the same lock itself and refuses to start while
  // it is held, so the console must not hold it for the publication.
  const unlock = installerMode ? async () => {} : await acquireDeployLock(baseDir);
  try {
    // Setup may remove an instance while this request is acquiring the lock.
    // Use only the configuration observed after we own it.
    const targets = loadTargets();
    assertUpgradeTarget(target, targets);
    const publication = await publish({
      baseDir,
      ...publishOptions,
    });
    const release = await resolveRelease(releaseLink);
    const publishedRelease = await realpath(publication.release);
    if (publishedRelease !== release) throw new Error('publisher did not activate the returned release');
    const configPath = await realpath(path.join(release, 'ecosystem.config.cjs'));
    if (!isInside(release, configPath)) throw new Error('ecosystem config resolves outside the release');

    const specs = getUpgradeTargets(target, targets).map(([, spec]) => spec);
    const runtimes = await updateRuntimes(target, { env: pm2Env }).catch(() => []);
    const renewed = new Set(runtimes.flatMap(({ instances }) => instances).map((id) => `superagent-${id}`));

    const startSpec = (appRelease, appConfig, spec) => upgradeApp(spec, {
      baseDir,
      release: appRelease,
      configPath: appConfig,
      pm2Bin,
      execFileImpl,
      fetchImpl,
      readyOptions,
      pm2Env,
      restart: renewed.has(spec.app),
    });

    const upgraded = [];
    const skipped = [];
    const previousReleases = {};
    try {
      for (const spec of specs) {
        const outcome = await startSpec(release, configPath, spec);
        if (outcome?.skipped) skipped.push(spec.app);
        else upgraded.push(spec);
        // The version the app ran before, as its release names it.
        if (outcome?.from) {
          previousReleases[spec.app] = (await readReleaseMetadata(path.join(baseDir, 'releases', outcome.from))
            .catch(() => null))?.version || outcome.from;
        }
      }
    } catch (error) {
      // A Windows publication has already moved `current` by the time the first
      // app starts, and the installer keeps the previous release on disk. Put the
      // publication back so a retry, or the next `ovsa restart`, does not
      // start a release that just failed, and move the apps that did start back.
      if (installerMode && publication.published && publication.previousRelease) {
        let note = 'the previous release could not be made current again';
        try {
          const reverted = await republishPreviousImpl({
            baseDir,
            previousVersion: publication.previousVersion,
            failedRelease: release,
            env: process.env,
            execFileImpl,
          });
          // A rollback that could not take the lock, or found `current` moved by
          // someone else, changed nothing: say so instead of pretending it did.
          if (reverted?.skipped) {
            throw new Error(`the previous release was not restored: ${reverted.reason}`);
          }
          const revertedRelease = await resolveRelease(releaseLink);
          if (await realpath(reverted.release) !== revertedRelease) {
            throw new Error('publisher did not activate the previous release');
          }
          const revertedConfig = await realpath(path.join(revertedRelease, 'ecosystem.config.cjs'));
          if (!isInside(revertedRelease, revertedConfig)) {
            throw new Error('ecosystem config resolves outside the previous release');
          }
          const back = reverted.version || publication.previousRelease;
          try {
            for (const spec of upgraded) await startSpec(revertedRelease, revertedConfig, spec);
            note = `rolled back to ${back}`;
          } catch (restartError) {
            note = `switched back to ${back}, but restarting ${upgraded.map((spec) => spec.app).join(', ')} `
              + `from it failed (${describeFailure(restartError)}); run ovsa restart`;
          }
        } catch (rollbackError) {
          note = `the previous release could not be made current again (${describeFailure(rollbackError)})`;
        }
        throw new Error(`${describeFailure(error)}; ${note}`, { cause: error });
      }
      throw error;
    }

    const upgradedApps = upgraded.map((spec) => spec.app);
    const readyApps = [...upgradedApps, ...skipped];
    const removedApps = target === 'all'
      ? await removeStaleManagedDaemonApps({ targets, release, pm2Bin, execFileImpl, pm2Env })
      : [];
    await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env });
    const realSelf = await realpath(selfEntry).catch(() => selfEntry);
    // The console follows the release it is running from, whatever the instances
    // did: a no-op for them must still move it forward, and one already inside
    // the release is never replaced.
    const restartsConsole = Boolean(restartSelfImpl) && !isInside(release, realSelf);
    if (restartsConsole) restartSelfImpl({ release, pm2Bin, pm2Env });

    return {
      target,
      ...(readyApps.length === 1 ? { app: readyApps[0] } : {}),
      apps: readyApps,
      skipped,
      upgraded: upgradedApps,
      previousReleases,
      removedApps,
      ...(runtimes.length ? { runtimes } : {}),
      release,
      commit: publication.commit,
      version: publication.version,
      published: publication.published === true,
      restartsConsole,
      status: 'ready',
    };
  } finally {
    await unlock();
  }
}

async function acquireDeployLock(baseDir) {
  const unlock = tryDeployLock(baseDir);
  if (!unlock) throw new Error('another ov-superagent deploy or upgrade is running');
  return unlock;
}

// The first, blocking half of `ovsa upgrade`: publish the latest release
// (move `current`) so the console can move itself onto it before it is asked
// to roll any app. Same download, checks and lock as an upgrade.
export async function publishLatest({
  releaseLink = process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink(),
  execFileImpl = execFile,
  mode = upgradeMode(),
  publishReleaseImpl = null,
} = {}) {
  const baseDir = path.dirname(path.resolve(releaseLink));
  const publication = publishReleaseImpl ? await publishReleaseImpl({ baseDir })
    : mode === 'installer' ? await publishWithInstaller({ baseDir, env: process.env, execFileImpl })
      : await publishLatestRelease({ baseDir, lock: acquireDeployLock });
  if (publication?.published === true) {
    await recordPublication(baseDir, {
      ...publication,
      previousVersion: publication.previousVersion ?? (await readReleaseMetadata(publication.previousRelease))?.version,
    });
  }
  return publication;
}

// What an upgrade job rolls the apps onto: the release `current` already names
// (the blocking step published it). Nothing is downloaded here. The record of
// that publication, when it names this release, says that `current` moved
// under the apps, which is what lets a Windows job put the publication back
// when the new release cannot start.
export function installedPublication(record) {
  return async ({ baseDir }) => {
    const release = await currentRelease(baseDir);
    if (!release) throw new Error('no release is installed');
    const recorded = record && await realpath(record.release).catch(() => null) === release;
    const previousRelease = recorded && record.previousRelease
      ? await realpath(record.previousRelease).catch(() => null) : null;
    const metadata = await readReleaseMetadata(release);
    return {
      release,
      version: metadata?.version,
      commit: metadata?.commit,
      published: Boolean(previousRelease && previousRelease !== release),
      previousRelease,
      previousVersion: recorded && record.previousVersion
        ? record.previousVersion : (await readReleaseMetadata(previousRelease))?.version,
    };
  };
}

// Codex and Claude Code are the owner's own installs, and an old one is refused
// the newer models: an upgrade brings the ones its instances run on up to date
// too. The CLI has what does it and is loaded only here, so that nothing about
// it can keep an upgrade from running.
async function updateTargetRuntimes(target, { env }) {
  // Targets that stand in for the manifest (targets.mjs) have no runtime.
  if (process.env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON) return [];
  const manifest = loadDeploymentManifest(process.env);
  const { updateRuntimesOf } = await import('../../cli/src/runtime-update.mjs');
  return updateRuntimesOf(manifest.agents.filter(({ id }) => target === 'all' || id === target), { env: { ...manifest.env, ...env } });
}

// An upgrade job. The publication record is consumed once the job has rolled
// onto it, whatever came of that; a job that never got that far (another
// deploy held the lock) leaves it for the retry.
export async function upgradeInstalled(target, {
  releaseLink = process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink(),
  updateRuntimes = updateTargetRuntimes,
  ...options
} = {}) {
  const baseDir = path.dirname(path.resolve(releaseLink));
  const record = await readPublication(baseDir);
  const current = await currentRelease(baseDir).catch(() => null);
  const targetVersion = (await readReleaseMetadata(current).catch(() => null))?.version
    ?? (current ? path.basename(current) : null);
  const publish = installedPublication(record);
  let used = false;
  try {
    return await upgradeTarget(target, {
      releaseLink,
      updateRuntimes,
      ...options,
      publishReleaseImpl: (publishOptions) => {
        used = true;
        return publish(publishOptions);
      },
    });
  } catch (error) {
    // The release this job meant to reach, for the owner's notice.
    if (error && typeof error === 'object') error.targetVersion ??= targetVersion;
    throw error;
  } finally {
    if (used && record) await clearPublication(baseDir, record).catch(() => {});
  }
}

// The apps a restart job replaces: one instance, or `all` (every
// instance). The console is never a job target: it is
// restarted by the blocking /v1/updater request instead.
export function restartSpecs(target, targets = loadTargets()) {
  if (target === 'all') return Object.values(targets);
  if (typeof target === 'string' && Object.hasOwn(targets, target)) return [targets[target]];
  throw new Error(`target must be one of: ${[...Object.keys(targets), 'all'].join(', ')}`);
}

// Restarts apps from the installed release: pm2 delete, start, wait for
// /ready. Every app is tried; the error names each one that did not come back,
// and carries, app by app, which came back (`restarted`) and why the others
// did not (`failed`), for each owner's notice. With `keepOnline` it is a
// start: an app pm2 has online is left alone and named in `skipped`.
export async function restartApps(target, {
  releaseLink = process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink(),
  pm2Bin = process.env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  fetchImpl = globalThis.fetch,
  readyOptions,
  pm2Env = cleanPm2ControlEnv(),
  keepOnline = false,
} = {}) {
  const specs = restartSpecs(target);
  const release = await resolveRelease(releaseLink);
  const configPath = await realpath(path.join(release, 'ecosystem.config.cjs'));
  if (!isInside(release, configPath)) throw new Error('ecosystem config resolves outside the release');
  const version = (await readReleaseMetadata(release).catch(() => null))?.version || path.basename(release);
  const restarted = [];
  const skipped = [];
  const failed = {};
  for (const spec of specs) {
    try {
      const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env });
      const previous = processes.find((processInfo) => processInfo?.name === spec.app);
      if (keepOnline && previous?.pm2_env?.status === 'online') {
        skipped.push(spec.app);
        continue;
      }
      // pm2 waits up to the app's kill_timeout for a graceful exit.
      const killTimeout = Number(previous?.pm2_env?.kill_timeout) || 30_000;
      if (previous) await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: killTimeout + 30_000, env: pm2Env });
      await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
      restarted.push(spec.app);
    } catch (error) {
      failed[spec.app] = describeFailure(error);
    }
  }
  try {
    await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env });
  } catch (error) {
    throw Object.assign(error, { restarted, failed, version });
  }
  if (Object.keys(failed).length > 0) {
    const message = Object.entries(failed).map(([app, reason]) => `${app}: ${reason}`).join('; ');
    throw Object.assign(new Error(message), { restarted, failed, version });
  }
  return { apps: specs.map((spec) => spec.app), ...(keepOnline ? { skipped } : {}), release, version, status: 'ready' };
}

// Stops apps and saves the list, so they stay stopped when pm2 comes back
// after a reboot: what `ovsa stop` does. pm2 keeps the entry; a start replaces it.
export async function stopApps(target, {
  pm2Bin = process.env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  pm2Env = cleanPm2ControlEnv(),
} = {}) {
  const specs = restartSpecs(target);
  const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env });
  const stopped = [];
  for (const spec of specs) {
    const previous = processes.find((processInfo) => processInfo?.name === spec.app);
    if (!previous) continue;
    // pm2 waits up to the app's kill_timeout for a graceful exit.
    const killTimeout = Number(previous.pm2_env?.kill_timeout) || 30_000;
    await execFileImpl(pm2Bin, ['stop', spec.app], { timeout: killTimeout + 30_000, env: pm2Env });
    stopped.push(spec.app);
  }
  await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env });
  return { apps: specs.map((spec) => spec.app), stopped, status: 'stopped' };
}

// What is on the other end of an endpoint, by asking it the one question it
// answers without doing anything: `answering` is a live console, `refused` is a
// name nobody holds, `silent` is a socket that accepts but never answers.
function probeConsole(socketPath, { timeoutMs = 500 } = {}) {
  return new Promise((resolve) => {
    const request = http.request({ socketPath, path: '/ready', method: 'GET', timeout: timeoutMs, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ state: 'answering', status: response.statusCode, body });
      });
    });
    request.once('timeout', () => { request.destroy(); resolve({ state: 'silent' }); });
    request.once('error', (error) => {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ENOENT') resolve({ state: 'refused', code: error.code });
      else resolve({ state: 'error', code: error?.code ?? String(error?.message) });
    });
    request.end();
  });
}

async function removeStaleSocket(socketPath) {
  const info = await lstat(socketPath).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return;
  if (!info.isSocket()) throw new Error(`refusing to replace non-socket path: ${socketPath}`);
  const answer = await probeConsole(socketPath);
  if (answer.state === 'answering') {
    // Name who is there: "already listening" alone sent whoever read it looking
    // through ps for a pid the message did not have.
    const pid = answer.body?.pid;
    throw new Error(`console is already listening on ${socketPath}`
      + `${pid ? ` (pid ${pid}${answer.body?.release ? `, ${answer.body.release}` : ''})` : ''}`);
  }
  if (answer.state === 'silent') throw new Error(`console socket is busy: ${socketPath}`);
  if (answer.state === 'error') throw new Error(`console socket cannot be checked (${answer.code}): ${socketPath}`);
  const confirmed = await lstat(socketPath).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!confirmed) return;
  if (
    !confirmed.isSocket()
    || confirmed.dev !== info.dev
    || confirmed.ino !== info.ino
    || (typeof process.getuid === 'function' && confirmed.uid !== process.getuid())
  ) {
    throw new Error(`console socket changed during stale check: ${socketPath}`);
  }
  await rm(socketPath);
}

// A named pipe cannot say who is on the other end, so the console keeps a token
// in the install directory (readable only by this account) and an upgrade
// request has to present it. A process that merely learns the pipe name is
// refused.
async function ensureConsoleToken(file = consoleTokenPath()) {
  const existing = String(await readFile(file, 'utf8').catch(() => '')).trim();
  if (/^[0-9a-f]{32,}$/i.test(existing)) return existing;
  const token = randomBytes(32).toString('hex');
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}

// The release this console runs from; /ready reports it so `ovsa` can tell
// when the console is on the release it expects.
const SELF_RELEASE = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const KEPT_JOBS = 50;
// How long a scheduled self-restart may take before this process, still
// alive, takes work again: a restart that never took (its helper did not
// start, pm2 failed) must not leave the console refusing every request.
const RESTART_GRACE_MS = 90_000;

const newJobId = () => `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

// The pm2 control environment a request carries (requestPm2Env keeps only the
// keys pm2 control allows); null when it carries none.
function requestEnvOf(body) {
  if (body.env === undefined || body.env === null) return null;
  if (typeof body.env !== 'object' || Array.isArray(body.env)
    || !Object.values(body.env).every((value) => typeof value === 'string')) {
    throw new Error('env must be an object of strings');
  }
  return body.env;
}

// The blocking half of restart / upgrade: optionally publish the latest
// release, then say which release the console should run from.
async function defaultUpdateSelf({ upgrade }) {
  const publication = upgrade ? await publishLatest() : null;
  const release = await resolveRelease(process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink());
  const metadata = await readReleaseMetadata(release);
  return {
    release,
    version: metadata?.version,
    commit: metadata?.commit,
    published: publication?.published === true,
    ...(publication?.skippedOlder ? { skippedOlder: true, staleVersion: publication.staleVersion } : {}),
  };
}

export async function createUpgradeServer({
  socketPath = process.env.OV_SUPERAGENT_CONSOLE_SOCKET || defaultConsoleEndpoint(),
  upgrade = (target, { pm2Env }) => upgradeInstalled(target, { pm2Env }),
  restart = (target, { pm2Env }) => restartApps(target, { pm2Env }),
  start = (target, { pm2Env }) => restartApps(target, { pm2Env, keepOnline: true }),
  stop = (target, { pm2Env }) => stopApps(target, { pm2Env }),
  updateSelf = defaultUpdateSelf,
  pageEnv = pagePm2Env,
  restartSelf = ({ release, pm2Env }) => scheduleConsoleRestart({ release, pm2Bin: process.env.PM2_BIN || 'pm2', pm2Env }),
  notifyOwners = notifyJobOwners,
  selfRelease = SELF_RELEASE,
  restartGraceMs = RESTART_GRACE_MS,
  requestBodyTimeoutMs = 5000,
  tokenPath = consoleTokenPath(),
  // How often this console checks that the endpoint path still names its own
  // socket, and how its own events reach the log (main.mjs writes JSON lines).
  socketCheckMs = 5_000,
  log = (event) => process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'warn', ...event })}\n`),
  upgradeAvailable = capabilities.upgrade,
} = {}) {
  const realSelfRelease = await realpath(selfRelease).catch(() => selfRelease);
  // One piece of work at a time: the blocking self-update or one job. Holding
  // it is also what keeps the console from restarting itself under a job.
  let active = null;
  // Set once a self-restart is scheduled: this process is about to go away.
  let restarting = false;
  let restartTimer = null;
  const jobs = new Map();
  // Filled in below for a named pipe; the handler only runs after listen.
  let pipeToken = '';

  function scheduleSelfRestart(release, pm2Env) {
    restarting = true;
    try {
      restartSelf({ release, pm2Env });
    } catch (error) {
      restarting = false;
      throw error;
    }
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { restarting = false; }, restartGraceMs);
    restartTimer.unref?.();
  }

  // The owner of each instance a job upgraded or restarted, or failed to,
  // hears how it ended (owner-notices.mjs). Telling them never fails the job.
  async function tellOwners(action, jobId, target, outcome) {
    try {
      return await notifyOwners({ action, jobId, target, ...outcome }) ?? [];
    } catch {
      return [];
    }
  }

  // Start and stop leave no notice: only upgrade and restart have one
  // (owner-notices.mjs), and a stopped instance has nobody to send it.
  const actions = { restart, upgrade, start, stop };

  async function runJob(action, jobId, target, options) {
    let result;
    try {
      result = await actions[action](target, options);
    } catch (error) {
      await tellOwners(action, jobId, target, { error });
      throw error;
    }
    const notified = await tellOwners(action, jobId, target, { result });
    return notified.length > 0 ? { ...result, notified } : result;
  }

  // A whole upgrade in one piece, for a caller that cannot come back after the
  // console restarts (a page, or an `ovsa` from before jobs): publish, roll the
  // apps, and say which release this console has to move onto afterwards.
  // `keepNewer`: a published preview older than what is installed rolls nothing.
  async function publishAndUpgrade(jobId, target, { pm2Env, keepNewer = false, onRolling = null }) {
    const state = await updateSelf({ upgrade: true });
    if (keepNewer && state.skippedOlder) {
      return { result: { target, apps: [], skipped: [], upgraded: [], version: state.version, skippedOlder: true, staleVersion: state.staleVersion }, moveSelf: null };
    }
    onRolling?.();
    const result = await runJob('upgrade', jobId, target, { pm2Env });
    const realRelease = await realpath(state.release).catch(() => state.release);
    return {
      result: { ...result, published: state.published === true || result?.published === true },
      moveSelf: realRelease !== realSelfRelease ? state.release : null,
    };
  }

  // `publish` (an upgrade a page asked for): the job publishes first, and the
  // console moves onto the release once the job has ended.
  function startJob(action, target, { publish = false, ...options }) {
    const job = {
      id: newJobId(),
      action,
      target,
      status: 'running',
      ...(publish ? { phase: 'publishing' } : {}),
      error: null,
      result: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    for (const [id, old] of jobs) {
      if (jobs.size < KEPT_JOBS) break;
      if (old.status !== 'running') jobs.delete(id);
    }
    jobs.set(job.id, job);
    let moveSelf = null;
    const run = publish
      ? () => publishAndUpgrade(job.id, target, { ...options, keepNewer: true, onRolling: () => { job.phase = 'rolling'; } })
        .then((outcome) => {
          moveSelf = outcome.moveSelf;
          return { ...outcome.result, restartsConsole: Boolean(moveSelf) };
        })
      : () => runJob(action, job.id, target, options);
    // Jobs live in memory only, so finishing one cannot fail: no write that
    // could throw and take the console down with an unhandled rejection.
    const done = Promise.resolve()
      .then(run)
      .then(
        (result) => Object.assign(job, { status: 'succeeded', result: result ?? null }),
        (error) => Object.assign(job, { status: 'failed', error: describeFailure(error) }),
      )
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        active = null;
        if (moveSelf) {
          try { scheduleSelfRestart(moveSelf, options.pm2Env); } catch {}
        }
      });
    active = { kind: 'job', id: job.id, done };
    return job;
  }

  // What the console's own pages ask for (console/service.mjs), without the
  // socket: the same jobs, under the same one-at-a-time rule. No caller sends
  // an environment here, so pm2 runs in the console's own (pagePm2Env).
  const pageJobs = {
    upgradeAvailable,
    // { job }, or { refused: 'upgrade_unavailable' | 'restarting' | 'busy' }.
    start(action, target, { beforeStart } = {}) {
      if (action === 'upgrade' && !upgradeAvailable) return { refused: 'upgrade_unavailable' };
      if (restarting) return { refused: 'restarting' };
      if (active) return { refused: 'busy' };
      if (!Object.hasOwn(actions, action)) throw new Error('action must be start, stop, restart or upgrade');
      if (action === 'upgrade') assertUpgradeTarget(target);
      else restartSpecs(target);
      const options = { pm2Env: pageEnv(), publish: action === 'upgrade' };
      beforeStart?.();
      return { job: startJob(action, target, options) };
    },
    list: () => [...jobs.values()],
    // What keeps a new job from starting: a job's id, `updating`, `restarting`, or null.
    busy: () => (restarting ? 'restarting' : active?.kind === 'job' ? active.id : active ? 'updating' : null),
  };

  const server = http.createServer(async (request, response) => {
    request.setTimeout(requestBodyTimeoutMs, () => request.destroy(new Error('request body timed out')));
    const url = String(request.url || '');
    if (request.method === 'GET' && url === '/ready') {
      writeJson(response, 200, {
        status: restarting ? 'restarting' : 'ready',
        pid: process.pid,
        release: realSelfRelease,
        activeJob: active?.kind === 'job' ? active.id : null,
      });
      return;
    }
    const jobId = request.method === 'GET' ? /^\/v1\/jobs\/([0-9a-z]+-[0-9a-f]{8})$/.exec(url)?.[1] : null;
    const post = request.method === 'POST' && ['/v1/updater', '/v1/jobs', '/v1/upgrade'].includes(url) ? url : null;
    if (!jobId && !post) {
      writeJson(response, 404, { error: 'not found' });
      return;
    }
    if (pipeToken && request.headers['x-superagent-token'] !== pipeToken) {
      writeJson(response, 403, { error: 'console token mismatch' });
      return;
    }
    if (jobId) {
      const job = jobs.get(jobId);
      writeJson(response, job ? 200 : 404, job ?? { error: `no job ${jobId}` });
      return;
    }
    if (restarting) {
      writeJson(response, 503, { error: 'the console is restarting; try again in a moment', pid: process.pid });
      return;
    }
    if (active) {
      writeJson(response, 409, {
        error: active.kind === 'job' ? `job ${active.id} is still running`
          : active.kind === 'legacy' ? 'an upgrade is already running' : 'the console is updating itself',
        ...(active.kind === 'job' ? { jobId: active.id } : {}),
      });
      return;
    }
    // Claimed before the body is read, so two requests cannot both start.
    active = { kind: 'pending' };
    let body;
    let pm2Env;
    try {
      body = await readJsonBody(request);
      request.setTimeout(0);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('request body must be a JSON object');
      if (!upgradeAvailable && (post === '/v1/upgrade' || body.action === 'upgrade' || body.upgrade === true)) {
        active = null;
        writeJson(response, 403, { error: 'upgrade_unavailable' });
        return;
      }
      if (post === '/v1/jobs') {
        if (body.action === 'restart') restartSpecs(body.target);
        else if (body.action === 'upgrade') assertUpgradeTarget(body.target);
        else throw new Error('action must be restart or upgrade');
      }
      if (post === '/v1/upgrade') assertUpgradeTarget(body.target);
      pm2Env = requestPm2Env(requestEnvOf(body));
    } catch (error) {
      active = null;
      writeJson(response, 400, { error: error.message });
      return;
    }

    if (post === '/v1/jobs') {
      // The environment stays out of the job record: GET /v1/jobs/<id> shows
      // the record, and the environment carries secrets.
      const job = startJob(body.action, body.target, { pm2Env });
      writeJson(response, 202, { jobId: job.id, status: job.status });
      return;
    }

    if (post === '/v1/upgrade') {
      // An `ovsa` from before jobs (one running from an older `current`, as
      // after a Windows rollback) asks for the whole upgrade in one request and
      // waits for it, as that version's console did it: publish, roll the
      // apps, answer, then move the console onto `current`.
      active = { kind: 'legacy' };
      let moveSelf = null;
      try {
        const outcome = await publishAndUpgrade(newJobId(), body.target, { pm2Env });
        moveSelf = outcome.moveSelf;
        writeJson(response, 200, outcome.result);
      } catch (error) {
        writeJson(response, 502, { error: describeFailure(error) });
      } finally {
        active = null;
      }
      if (moveSelf) {
        try { scheduleSelfRestart(moveSelf, pm2Env); } catch {}
      }
      return;
    }

    // POST /v1/updater: blocking. Publish when asked, then restart this
    // console if it is not on `current` (or when asked to). The caller waits
    // for /ready to report a new pid on that release.
    active = { kind: 'self' };
    try {
      const state = await updateSelf({ upgrade: body.upgrade === true });
      const realRelease = await realpath(state.release).catch(() => state.release);
      const restart = body.restart === true || realRelease !== realSelfRelease;
      if (restart) scheduleSelfRestart(state.release, pm2Env);
      writeJson(response, 200, { ...state, release: realRelease, pid: process.pid, restarting: restart });
    } catch (error) {
      writeJson(response, 502, { error: describeFailure(error) });
    } finally {
      active = null;
    }
  });

  // A Windows endpoint is a named pipe: nothing to create, check or remove on
  // disk, and the name belongs to this user alone.
  const namedPipe = platform.isNamedPipe(socketPath);
  pipeToken = namedPipe ? await ensureConsoleToken(tokenPath) : '';
  const resolvedSocketPath = namedPipe ? socketPath : path.resolve(socketPath);
  let socketIdentity = null;
  let closing = false;

  const listen = (where) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(where, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const stopListening = () => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });

  // Node removes the path a server listened on when it closes, whatever that
  // path names by then: a console listening on the endpoint itself, closing
  // after another console took the endpoint, deleted the other's socket and
  // left it online and unreachable. So listen on a name of this process, link
  // the endpoint to that socket (link() refuses an endpoint that exists) and
  // remove the private name: closing then removes nothing, and close() below
  // removes the endpoint only while it is still this socket.
  async function bind() {
    if (namedPipe) return listen(resolvedSocketPath);
    const privatePath = `${resolvedSocketPath}.${process.pid}~`;
    await rm(privatePath, { force: true });
    await listen(privatePath);
    try {
      await chmod(privatePath, 0o600);
      socketIdentity = await lstat(privatePath);
      // Where the filesystem has no hard links, a rename leaves no name behind
      // either; it is only tried once the endpoint is known to be free.
      const take = () => link(privatePath, resolvedSocketPath).catch((error) => {
        if (error?.code === 'EEXIST') throw error;
        return rename(privatePath, resolvedSocketPath);
      });
      await take().catch(async (error) => {
        if (error?.code !== 'EEXIST') throw error;
        await removeStaleSocket(resolvedSocketPath);
        await take();
      });
    } catch (error) {
      await stopListening();
      throw error;
    } finally {
      await rm(privatePath, { force: true });
    }
  }

  if (!namedPipe) {
    await mkdir(path.dirname(resolvedSocketPath), { recursive: true, mode: 0o700 });
    await removeStaleSocket(resolvedSocketPath);
  }
  await bind();

  // Whoever removes the endpoint file leaves this process listening on a
  // socket no client can find, while pm2 still shows it online: take the name
  // back when it is free. A name another console answers on is that console's
  // (taking it would have the two take it from each other on every check), so
  // this one stays up for the job it may be running and waits for the name.
  let lastEvent = null; // said once until the endpoint is this socket again
  const report = (event, detail = {}) => {
    if (event !== lastEvent) log({ event, path: resolvedSocketPath, ...detail });
    lastEvent = event;
  };
  let checking = false;
  async function checkEndpoint() {
    if (namedPipe || closing || checking) return;
    checking = true;
    try {
      const current = await lstat(resolvedSocketPath).catch(() => null);
      if (current?.dev === socketIdentity?.dev && current?.ino === socketIdentity?.ino && server.listening) {
        lastEvent = null;
        return;
      }
      const answer = current?.isSocket() ? await probeConsole(resolvedSocketPath) : null;
      if (answer?.state === 'answering' || answer?.state === 'silent') {
        report('console_socket_taken', { by: answer.body?.pid ?? null });
        return;
      }
      if (closing) return;
      await stopListening();
      await bind();
      report('console_socket_rebound', { ino: socketIdentity.ino });
    } catch (error) {
      // Not ours to replace (not a socket, say): stay up for the jobs and try
      // again on the next check.
      report('console_socket_rebind_failed', { error: String(error?.message ?? error) });
    } finally {
      checking = false;
    }
  }
  const socketCheck = namedPipe ? null : setInterval(() => { void checkEndpoint(); }, socketCheckMs);
  socketCheck?.unref();

  return {
    server,
    socketPath: resolvedSocketPath,
    jobs: pageJobs,
    // What the timer runs every socketCheckMs; tests call it directly.
    checkEndpoint,
    // Resolves when no job is running.
    async idle() {
      await active?.done;
    },
    async close() {
      clearTimeout(restartTimer);
      closing = true;
      if (socketCheck) clearInterval(socketCheck);
      await new Promise((resolve, reject) => (server.listening
        ? server.close((error) => (error ? reject(error) : resolve()))
        : resolve()));
      if (namedPipe) return;
      const current = await lstat(resolvedSocketPath).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (current?.isSocket() && current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) {
        await rm(resolvedSocketPath);
      }
    },
  };
}
