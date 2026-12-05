// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as platform from '../../daemon/src/platform/index.mjs';
import {
  SHARED_WEB,
  assertUpgradeTarget,
  defaultReleaseLink,
  defaultUpdaterEndpoint,
  getUpgradeTargets,
  loadTargets,
  shouldUpgradeSharedWeb,
  updaterTokenPath,
} from './targets.mjs';
import { publishLatestRelease, publishPreparedRelease } from './publisher.mjs';
import { acquireDeployLock } from './deploy-lock.mjs';
import {
  assertRequestId,
  createJob,
  defaultJobsDir,
  failInterruptedJobs,
  findJobByRequestId,
  isJobId,
  readJob,
  recordAppResult,
  updateJob,
} from './jobs.mjs';
import { assertVersion, updaterMode } from './artifacts.mjs';
import { pm2Bin as releasePm2Bin } from './pm2-platform.mjs';
import { publishWithInstaller, republishPrevious } from './windows-installer.mjs';
import {
  appControlEnv,
  cleanPm2ControlEnv,
  isInside,
  pm2Processes,
  pm2StopTimeout,
  resolveRelease,
  startApp,
  waitUntilReady,
} from './pm2.mjs';

export { cleanPm2ControlEnv, cleanWebPm2ControlEnv, resolveRelease, verifyPm2App } from './pm2.mjs';

// pm2 is a shell shim on POSIX and a batch file on Windows; the platform adapter
// runs the Node entrypoint behind either one.
const execFile = promisify(platform.execFile);
const MAX_BODY_BYTES = 4096;
// superagent-<instance>; superagent-web and superagent-updater share the prefix but are never pruned.
const MANAGED_DAEMON_APP = /^superagent-(?!(?:web|updater)$)[a-z][a-z0-9-]{0,31}$/;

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
    await execFileImpl(pm2Bin, ['delete', app], { timeout: 30_000, env: pm2Env });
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

async function upgradeApp(spec, {
  baseDir,
  release,
  configPath,
  pm2Bin,
  execFileImpl,
  fetchImpl,
  readyOptions,
  pm2Env,
}) {
  const appPm2Env = appControlEnv(spec.app, pm2Env);
  const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env: appPm2Env });
  const previous = processes.find((processInfo) => processInfo?.name === spec.app) || null;
  const previousWasOnline = previous?.pm2_env?.status === 'online';
  // Already on the release being published and answering: restarting it would
  // only take a working instance down, which is what makes `upgrade` on the
  // installed version a no-op. An instance still behind keeps its restart.
  if (previousWasOnline && releaseOfProcess(baseDir, previous) === path.basename(release)) {
    const ready = await waitUntilReady(spec.readyUrl, fetchImpl, { ...(readyOptions ?? {}), attempts: 2, intervalMs: 500 })
      .then(() => true, () => false);
    if (ready) return { skipped: true };
  }
  const previousConfig = previous ? await previousConfigForProcess(previous, release) : null;
  if (previous) {
    await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: 30_000, env: appPm2Env });
  }

  try {
    await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
  } catch (error) {
    await restoreApp(spec, { previousConfig, previousWasOnline, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env: appPm2Env });
    throw error;
  }
  return { skipped: false };
}

// Puts an app whose new start failed back on the ecosystem file it ran from
// before, in the state it was in. Resolves to whether it answers /ready again.
async function restoreApp(spec, { previousConfig, previousWasOnline, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env }) {
  await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: 30_000, env: pm2Env }).catch(() => {});
  if (!previousConfig) return false;
  const started = await execFileImpl(pm2Bin, [
    'start',
    previousConfig,
    '--only',
    spec.app,
    '--update-env',
  ], { timeout: 60_000, env: pm2Env }).then(() => true, () => false);
  if (previousWasOnline) {
    return waitUntilReady(spec.readyUrl, fetchImpl, readyOptions).then(() => started, () => false);
  }
  await execFileImpl(pm2Bin, ['stop', spec.app], { timeout: 30_000, env: pm2Env }).catch(() => {});
  return false;
}

function describeFailure(error) {
  return String(error?.message || error);
}

// The release an app is actually running from. pm2 keeps the script path it was
// given; only a path under releases/<version>/ names the code the live process
// loaded, because a path through `current` resolves to whatever the link names
// now.
function releaseOfProcess(baseDir, processInfo) {
  const execPath = processInfo?.pm2_env?.pm_exec_path;
  if (typeof execPath !== 'string' || execPath === '') return null;
  const relative = path.relative(path.join(baseDir, 'releases'), path.resolve(execPath));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep)[0];
}



// On macOS / Linux the updater never replaces itself: the `ovsa upgrade`
// command, a separate process, moves it to the target release before it posts
// the upgrade (cli/src/upgrade.mjs).
//
// Windows is the exception, because its release is only on disk once the
// packaged installer has run inside the upgrade. There the updater still runs
// the old release afterwards and cannot replace itself from inside its own pm2
// process (pm2 deletes an app as a process tree), so the restart runs from a
// batch file that `start` hands to a new process and that outlives the updater.
// It is written with the paths it needs, so no environment has to survive.
export function scheduleUpdaterRestart({
  release,
  pm2Bin,
  pm2Env,
  spawnImpl = spawn,
  implementation = platform,
}) {
  if (implementation.supportsShellScripts) {
    throw new Error('the updater does not replace itself on this platform; ovsa upgrade does it before the upgrade');
  }
  const configPath = path.join(release, 'ecosystem.config.cjs');
  const releasePm2 = releasePm2Bin(release, implementation);
  const pm2 = fs.existsSync(releasePm2) ? releasePm2 : pm2Bin;
  const helper = path.join(os.tmpdir(), `superagent-updater-restart-${process.pid}-${Date.now()}.cmd`);
  const script = [
    '@echo off',
    'rem Restart the updater from the release that was just installed.',
    'ping -n 3 127.0.0.1 >nul',
    // `call` is what keeps this batch going: without it cmd hands control to
    // bin\pm2.cmd and the remaining lines never run.
    `call "${pm2}" delete superagent-updater >nul 2>&1`,
    `call "${pm2}" start "${configPath}" --only superagent-updater --update-env >nul 2>&1`,
    `call "${pm2}" save >nul 2>&1`,
    'del "%~f0" >nul 2>&1',
  ].join('\r\n');
  fs.writeFileSync(helper, `${script}\r\n`);
  const child = spawnImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "" /b "${helper}"`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    // Node quotes the command string itself, which turns `start "" /b "<path>"`
    // into something cmd cannot parse: the helper is then never launched and the
    // updater keeps running the release it just replaced. Hand cmd the line as
    // written.
    windowsVerbatimArguments: true,
    env: { ...pm2Env },
  });
  child.unref();
}

// The apps a restart request names: `target` (an instance, `web`, or `all` for
// every instance and the shared Web) or `apps`, a list of PM2 app names. The
// updater is never among them; `ovsa restart updater` replaces it from the CLI.
export function restartSpecs({ target, apps } = {}, targets = loadTargets()) {
  const byApp = new Map([...Object.values(targets), SHARED_WEB].map((spec) => [spec.app, spec]));
  const allowed = `one of: ${[...Object.keys(targets), 'web', 'all'].join(', ')}`;
  if (apps !== undefined) {
    if (target !== undefined) throw new Error('give either target or apps, not both');
    if (!Array.isArray(apps) || apps.length === 0 || apps.length > 64) throw new Error('apps must be a non-empty list of app names');
    return [...new Set(apps)].map((app) => {
      if (app === 'superagent-updater') throw new Error('the updater cannot restart itself; run ovsa restart updater');
      if (typeof app !== 'string' || !byApp.has(app)) throw new Error(`unknown app ${JSON.stringify(app)}; apps must be among: ${[...byApp.keys()].join(', ')}`);
      return byApp.get(app);
    });
  }
  if (target === 'updater') throw new Error('the updater cannot restart itself; run ovsa restart updater');
  if (target === 'all') return [...byApp.values()];
  if (target === 'web') return [SHARED_WEB];
  if (typeof target !== 'string' || !Object.hasOwn(targets, target)) throw new Error(`target must be ${allowed}`);
  return [targets[target]];
}

// Restarts apps from the installed release, one at a time, under the deploy
// lock. Every app is tried: one that cannot come back does not keep the others
// down, and the error names each app that failed.
export async function restartApps(request, {
  releaseLink = process.env.OV_SUPERAGENT_UPDATER_RELEASE_LINK || defaultReleaseLink(),
  pm2Bin = process.env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  fetchImpl = globalThis.fetch,
  readyOptions,
  pm2Env = cleanPm2ControlEnv(),
  onAppResult = () => {},
} = {}) {
  restartSpecs(request, loadTargets());
  const baseDir = path.dirname(path.resolve(releaseLink));
  const unlock = await acquireDeployLock(baseDir);
  try {
    // The manifest may have changed while the lock was being taken.
    const specs = restartSpecs(request, loadTargets());
    const release = await resolveRelease(releaseLink);
    const configPath = await realpath(path.join(release, 'ecosystem.config.cjs'));
    if (!isInside(release, configPath)) throw new Error('ecosystem config resolves outside the release');
    const failures = [];
    const restarted = [];
    for (const spec of specs) {
      const appPm2Env = appControlEnv(spec.app, pm2Env);
      let previous = null;
      try {
        const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env: appPm2Env });
        previous = processes.find((processInfo) => processInfo?.name === spec.app) ?? null;
        if (previous) {
          await execFileImpl(pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(previous), env: appPm2Env });
        }
        await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
        restarted.push(spec.app);
        await onAppResult({ app: spec.app, status: 'restarted' });
      } catch (error) {
        // The app was deleted before the start that failed. One that ran from
        // an older release (a restart is what moves it to the installed one)
        // goes back to that release; otherwise it is down, and the error says
        // how to bring it up.
        const previousRelease = releaseOfProcess(baseDir, previous);
        const previousConfig = previousRelease && previousRelease !== path.basename(release)
          ? await realpath(path.join(baseDir, 'releases', previousRelease, 'ecosystem.config.cjs')).catch(() => null)
          : null;
        const restored = previousConfig && previous?.pm2_env?.status === 'online'
          ? await restoreApp(spec, { previousConfig, previousWasOnline: true, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env: appPm2Env })
          : false;
        const hint = restored
          ? `it is running again from the release it was on (${previousRelease})`
          : `it may not be running: run ovsa start ${spec.app.replace(/^superagent-/, '')}`;
        const message = `${describeFailure(error)}; ${hint}`;
        failures.push(`${spec.app}: ${message}`);
        await onAppResult({ app: spec.app, status: 'failed', error: message });
      }
    }
    await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env });
    if (failures.length > 0) throw new Error(failures.join('; '));
    return { apps: restarted, release, status: 'ready' };
  } finally {
    await unlock();
  }
}

export async function upgradeTarget(target, {
  releaseLink = process.env.OV_SUPERAGENT_UPDATER_RELEASE_LINK || defaultReleaseLink(),
  pm2Bin = process.env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  fetchImpl = globalThis.fetch,
  readyOptions,
  pm2Env = cleanPm2ControlEnv(),
  publishReleaseImpl = null,
  publishOptions = {},
  mode = updaterMode(),
  republishPreviousImpl = republishPrevious,
  restartSelfImpl = null,
  selfEntry = fileURLToPath(import.meta.url),
  // A release already under releases/ (its directory name or path) to make
  // current instead of asking the release host; or a published version to
  // install instead of the latest.
  release: preparedRelease = null,
  version = null,
  onAppResult = () => {},
} = {}) {
  // The manifest is read on every request, so an instance added since the
  // updater started is already a valid target.
  assertUpgradeTarget(target, loadTargets());
  if (preparedRelease && version) throw new Error('give either release or version, not both');
  if (version) assertVersion(version);
  const baseDir = path.dirname(path.resolve(releaseLink));
  // A prepared release is only switched to, on every platform; the installer
  // is not involved.
  const installerMode = mode === 'installer' && !preparedRelease;
  // Windows publishes through the installer the release ships; it verifies,
  // unpacks and switches the release links itself (see windows-installer.mjs).
  const publish = publishReleaseImpl ?? (preparedRelease
    ? (options) => publishPreparedRelease({ ...options, release: preparedRelease })
    : installerMode
      ? (options) => publishWithInstaller({ baseDir, env: process.env, execFileImpl, ...options, ...(version ? { version } : {}) })
      : (options) => publishLatestRelease({ ...options, ...(version ? { version } : {}) }));
  // The Windows installer takes the same lock itself and refuses to start while
  // it is held, so the updater must not hold it for the publication.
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
    // Single-instance installations roll their shared Activity Web with their
    // only daemon. Multi-instance installs keep the explicit `all` boundary.
    if (shouldUpgradeSharedWeb(target, targets)) specs.push(SHARED_WEB);

    const startSpec = (appRelease, appConfig, spec) => upgradeApp(spec, {
      baseDir,
      release: appRelease,
      configPath: appConfig,
      pm2Bin,
      execFileImpl,
      fetchImpl,
      readyOptions,
      pm2Env,
    });

    const upgraded = [];
    const skipped = [];
    try {
      for (const spec of specs) {
        let outcome;
        try {
          outcome = await startSpec(release, configPath, spec);
        } catch (error) {
          await onAppResult({ app: spec.app, status: 'failed', error: describeFailure(error) });
          throw error;
        }
        if (outcome?.skipped) skipped.push(spec.app);
        else upgraded.push(spec);
        await onAppResult({ app: spec.app, status: outcome?.skipped ? 'skipped' : 'restarted' });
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
    // The updater follows the release it is running from, whatever the instances
    // did: a no-op for them must still move it forward, and one already inside
    // the release is never replaced.
    const restartsUpdater = Boolean(restartSelfImpl) && !isInside(release, realSelf);
    if (restartsUpdater) restartSelfImpl({ release, pm2Bin, pm2Env });

    return {
      target,
      ...(readyApps.length === 1 ? { app: readyApps[0] } : {}),
      apps: readyApps,
      skipped,
      upgraded: upgradedApps,
      removedApps,
      release,
      commit: publication.commit,
      version: publication.version,
      published: publication.published === true,
      restartsUpdater,
      status: 'ready',
    };
  } finally {
    await unlock();
  }
}

// The apps an upgrade of `target` means to touch, for the job record.
function upgradeApps(target, targets = loadTargets()) {
  const apps = getUpgradeTargets(target, targets).map(([, spec]) => spec.app);
  if (shouldUpgradeSharedWeb(target, targets)) apps.push(SHARED_WEB.app);
  return apps;
}

async function removeStaleSocket(socketPath) {
  const info = await lstat(socketPath).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return;
  if (!info.isSocket()) throw new Error(`refusing to replace non-socket path: ${socketPath}`);
  const stale = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`updater is already listening on ${socketPath}`));
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error(`updater socket is busy: ${socketPath}`));
    });
    socket.once('error', (error) => {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ENOENT') resolve(true);
      else reject(error);
    });
  });
  if (!stale) return;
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
    throw new Error(`updater socket changed during stale check: ${socketPath}`);
  }
  await rm(socketPath);
}

// A named pipe cannot say who is on the other end, so the updater keeps a token
// in the install directory (readable only by this account) and an upgrade
// request has to present it. A process that merely learns the pipe name is
// refused.
async function ensureUpdaterToken(file = updaterTokenPath()) {
  const existing = String(await readFile(file, 'utf8').catch(() => '')).trim();
  if (/^[0-9a-f]{32,}$/i.test(existing)) return existing;
  const token = randomBytes(32).toString('hex');
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}

// This updater's own release directory (packages/updater/src/server.mjs is
// three levels below it). `ovsa upgrade` compares it with the release it is
// about to install to decide whether the updater has to be replaced first.
const SELF_RELEASE = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));

export async function createUpdaterServer({
  socketPath = process.env.OV_SUPERAGENT_UPDATER_SOCKET || defaultUpdaterEndpoint(),
  upgrade = (target, options) => upgradeTarget(target, {
    ...options,
    restartSelfImpl: updaterMode() === 'installer' ? scheduleUpdaterRestart : null,
  }),
  restart = (request, options) => restartApps(request, options),
  jobsDir = defaultJobsDir(),
  requestBodyTimeoutMs = 5000,
  tokenPath = updaterTokenPath(),
} = {}) {
  // The job in progress, if any: restarts and upgrades never overlap.
  let activeJob = null;
  const running = new Set();
  // Filled in below for a named pipe; the handler only runs after listen.
  let pipeToken = '';

  // What a request asks for, checked before a job exists for it.
  function describeRequest(kind, body) {
    if (kind === 'restart') {
      const request = body.apps !== undefined ? { apps: body.apps } : { target: body.target };
      const specs = restartSpecs({ target: body.target, apps: body.apps });
      return { target: body.apps !== undefined ? null : body.target, apps: specs.map((spec) => spec.app), request };
    }
    assertUpgradeTarget(body.target);
    if (body.release !== undefined && (typeof body.release !== 'string' || !body.release)) throw new Error('release must be a non-empty string');
    if (body.version !== undefined) assertVersion(body.version);
    if (body.release !== undefined && body.version !== undefined) throw new Error('give either release or version, not both');
    return {
      target: body.target,
      apps: upgradeApps(body.target),
      request: {
        target: body.target,
        ...(body.release !== undefined ? { release: body.release } : {}),
        ...(body.version !== undefined ? { version: body.version } : {}),
      },
    };
  }

  async function runJob(job) {
    updateJob(jobsDir, job, { status: 'running', startedAt: new Date().toISOString() });
    const onAppResult = (result) => { recordAppResult(jobsDir, job, result); };
    try {
      const result = job.kind === 'restart'
        ? await restart(job.request, { onAppResult })
        : await upgrade(job.target, { release: job.request.release ?? null, version: job.request.version ?? null, onAppResult });
      // An implementation that reports no per-app progress still leaves every
      // app of a finished job with an outcome.
      const skipped = new Set(Array.isArray(result?.skipped) ? result.skipped : []);
      for (const entry of job.apps) {
        if (entry.status === 'pending') entry.status = skipped.has(entry.app) ? 'skipped' : 'restarted';
      }
      updateJob(jobsDir, job, { status: 'succeeded', result: result ?? null, finishedAt: new Date().toISOString() });
    } catch (error) {
      updateJob(jobsDir, job, { status: 'failed', error: describeFailure(error), finishedAt: new Date().toISOString() });
    }
  }

  const server = http.createServer(async (request, response) => {
    request.setTimeout(requestBodyTimeoutMs, () => request.destroy(new Error('request body timed out')));
    const url = String(request.url || '');
    if (request.method === 'GET' && url === '/ready') {
      writeJson(response, 200, {
        status: 'ready',
        activeTarget: activeJob?.target ?? null,
        activeJob: activeJob?.id ?? null,
        release: SELF_RELEASE,
        // The job API below. An updater from before it has no such field.
        jobs: true,
      });
      return;
    }
    const jobMatch = request.method === 'GET' ? /^\/v1\/jobs\/([^/?#]+)$/.exec(url) : null;
    const kind = request.method === 'POST' && url === '/v1/upgrade' ? 'upgrade'
      : request.method === 'POST' && url === '/v1/restart' ? 'restart' : null;
    if (!jobMatch && !kind) {
      writeJson(response, 404, { error: 'not found' });
      return;
    }
    if (pipeToken && request.headers['x-superagent-token'] !== pipeToken) {
      writeJson(response, 403, { error: 'updater token mismatch' });
      return;
    }
    if (jobMatch) {
      const job = isJobId(jobMatch[1]) ? readJob(jobsDir, jobMatch[1]) : null;
      if (job) writeJson(response, 200, job);
      else writeJson(response, 404, { error: 'no such job' });
      return;
    }
    let job;
    try {
      const body = await readJsonBody(request);
      request.setTimeout(0);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('request body must be a JSON object');
      const requestId = body.requestId === undefined ? null : assertRequestId(body.requestId);
      // The same request sent again (a retry, a caller that was restarted
      // mid-request) gets the job it already has; nothing runs twice. No await
      // separates this lookup from the job's creation, so two copies of one
      // request cannot both miss it.
      const existing = requestId === null ? null : findJobByRequestId(jobsDir, requestId);
      if (existing) {
        writeJson(response, 202, { jobId: existing.id, kind: existing.kind, status: existing.status, existing: true });
        return;
      }
      if (activeJob) {
        writeJson(response, 409, { error: `${activeJob.kind} job ${activeJob.id} is already running`, jobId: activeJob.id });
        return;
      }
      job = createJob(jobsDir, { kind, requestId, ...describeRequest(kind, body) });
    } catch (error) {
      writeJson(response, 400, { error: error.message });
      return;
    }
    activeJob = job;
    writeJson(response, 202, { jobId: job.id, kind: job.kind, status: job.status });
    const work = runJob(job).finally(() => {
      if (activeJob === job) activeJob = null;
      running.delete(work);
    });
    running.add(work);
  });

  // A Windows endpoint is a named pipe: nothing to create, check or remove on
  // disk, and the name belongs to this user alone.
  const namedPipe = platform.isNamedPipe(socketPath);
  pipeToken = namedPipe ? await ensureUpdaterToken(tokenPath) : '';
  const resolvedSocketPath = namedPipe ? socketPath : path.resolve(socketPath);
  if (!namedPipe) {
    await mkdir(path.dirname(resolvedSocketPath), { recursive: true, mode: 0o700 });
    await removeStaleSocket(resolvedSocketPath);
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(resolvedSocketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!namedPipe) await chmod(resolvedSocketPath, 0o600);
  // Only once the endpoint is ours: a second updater that fails to listen must
  // not close the jobs of the one that is running.
  failInterruptedJobs(jobsDir);
  const socketIdentity = namedPipe ? null : await lstat(resolvedSocketPath);

  return {
    server,
    socketPath: resolvedSocketPath,
    jobsDir,
    // Resolves when no job is running: for tests, and for a clean shutdown.
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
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
