// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { capabilities } from '../../daemon/src/capabilities.mjs';
import { execFile as execFileCallback, homeDir } from '../../daemon/src/platform/index.mjs';

import { cp, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { updaterMode } from '../../updater/src/artifacts.mjs';
import { acquireDeployLock } from '../../updater/src/deploy-lock.mjs';
import { newRequestId } from '../../updater/src/jobs.mjs';
import { isInside, pm2Processes, pm2StopTimeout } from '../../updater/src/pm2.mjs';
import { prepareRelease, validateReleaseDir } from '../../updater/src/publisher.mjs';
import {
  assertUpgradeTarget, defaultReleaseLink, defaultUpdaterEndpoint, readUpdaterToken, upgradeTargetNames,
} from '../../updater/src/targets.mjs';
import { pm2Defaults } from './control.mjs';
import { t } from './i18n.mjs';
import { reportJob, submitJob, updaterStatus, waitForJob } from './updater-client.mjs';

// `ovsa upgrade [target] [--release <dir>] [--version <x.y.z>] [--wait]`.
//
// The updater rolls the instances, but it never replaces itself. So on macOS
// and Linux this command, a separate process the updater does not own, first
// puts the target release under releases/ (a download, or a copy of a local
// build) and moves the updater onto it, both under the deploy lock. Only then
// does it post the upgrade, which the updater runs as a job: the command
// returns with the job id unless --wait asks it to follow the job.
//
// Windows releases are installed by the packaged installer inside the job, so
// there is no release to move the updater to beforehand: this command only
// posts the job and the Windows updater keeps replacing itself afterwards.

const execFile = promisify(execFileCallback);
const UPDATER_APP = 'superagent-updater';

const usage = () => `usage: ovsa upgrade [${upgradeTargetNames().join('|')}] [--version <x.y.z> | --release <dir>] [--wait]\n`;

export function parseUpgradeArgs(args) {
  const options = { target: null, release: null, version: null, wait: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--wait') options.wait = true;
    else if (arg === '--release' || arg === '--version') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) return null;
      options[arg.slice(2)] = value;
      index += 1;
    } else if (arg.startsWith('-') || options.target !== null) return null;
    else options.target = arg;
  }
  if (options.release && options.version) return null;
  options.target ??= 'all';
  return options;
}

// Puts a local build under releases/, which is where the updater and PM2 take
// releases from (a release must resolve inside it, so a link is not enough).
// A build that is already there is used in place.
export async function installLocalRelease(directory, baseDir, { now = () => new Date() } = {}) {
  const source = await realpath(path.resolve(directory)).catch(() => {
    throw new Error(`release directory does not exist: ${directory}`);
  });
  const { version } = await validateReleaseDir(source);
  const releasesRoot = path.join(baseDir, 'releases');
  await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(releasesRoot);
  if (path.dirname(source) === root) return source;
  if (isInside(root, source) || isInside(source, root) || source === root) {
    throw new Error(`--release must be a release directory, not part of ${root}`);
  }
  // The version's own directory when it is free; otherwise the copy is named
  // apart, so a release that may be running is never overwritten.
  const stamp = now().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const name = (await stat(path.join(root, version)).catch(() => null)) ? `${version}-local-${stamp}` : version;
  const target = path.join(root, name);
  if (await stat(target).catch(() => null)) throw new Error(`release ${name} already exists under ${root}`);
  const pending = await mkdtemp(path.join(root, '.pending-'));
  try {
    await cp(source, path.join(pending, name), { recursive: true, verbatimSymlinks: true });
    await rename(path.join(pending, name), target);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
  return target;
}

async function waitForUpdater(socketPath, release, { attempts = 30, intervalMs = 1000 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const status = await updaterStatus(socketPath);
    // The updater on the other release may still be answering for a moment.
    if (status && (!release || !status.release || await sameDirectory(status.release, release))) return;
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`updater did not become ready on ${socketPath}`);
}

async function sameDirectory(left, right) {
  const [a, b] = await Promise.all([left, right].map((value) => realpath(value).catch(() => path.resolve(value))));
  return a === b;
}

// The release a PM2 entry of the updater runs from: its script is
// <release>/packages/updater/src/main.mjs.
async function releaseOfUpdaterProcess(processInfo) {
  const execPath = processInfo?.pm2_env?.pm_exec_path;
  if (typeof execPath !== 'string' || !execPath) return null;
  const resolved = await realpath(execPath).catch(() => null);
  return resolved ? path.resolve(resolved, '..', '..', '..', '..') : null;
}

// Moves the updater onto `release` when it runs from another one (or is not
// running): pm2 delete, start from the target's ecosystem file, wait for
// /ready. If it does not come up there, it is started once more from the
// release it ran before, and the upgrade is refused either way. The caller
// holds the deploy lock, so the updater has no job in progress.
export async function upgradeUpdater({
  release, socketPath, pm2Bin, pm2Env, execFileImpl = execFile, readyOptions,
}) {
  const status = await updaterStatus(socketPath);
  if (status?.release && await sameDirectory(status.release, release)) return { replaced: false };
  const processes = await pm2Processes({ pm2Bin, execFileImpl, pm2Env });
  const previous = processes.find((processInfo) => processInfo?.name === UPDATER_APP) ?? null;
  const previousRelease = status?.release ?? await releaseOfUpdaterProcess(previous);
  // An updater from before /ready named its release: PM2 knows where it runs.
  if (status && previousRelease && await sameDirectory(previousRelease, release)) return { replaced: false };

  const start = async (from) => {
    await execFileImpl(pm2Bin, ['start', path.join(from, 'ecosystem.config.cjs'), '--only', UPDATER_APP, '--update-env'], { timeout: 60_000, env: pm2Env });
    await waitForUpdater(socketPath, from, readyOptions);
  };
  if (previous) await execFileImpl(pm2Bin, ['delete', UPDATER_APP], { timeout: pm2StopTimeout(previous), env: pm2Env });
  try {
    await start(release);
  } catch (error) {
    await execFileImpl(pm2Bin, ['delete', UPDATER_APP], { timeout: 30_000, env: pm2Env }).catch(() => {});
    let outcome = t('之前没有可恢复的升级服务', 'there was no earlier updater to restore');
    if (previousRelease && !await sameDirectory(previousRelease, release)) {
      outcome = await start(previousRelease).then(
        () => t(`已从 ${previousRelease} 恢复升级服务`, `the updater was restored from ${previousRelease}`),
        (restoreError) => t(`从 ${previousRelease} 恢复升级服务也失败了（${restoreError.message}）；运行 ovsa restart updater`,
          `restoring the updater from ${previousRelease} failed too (${restoreError.message}); run ovsa restart updater`),
      );
    }
    await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env }).catch(() => {});
    throw new Error(t(`升级服务没能从 ${release} 启动：${error.message}；${outcome}。没有升级任何实例。`,
      `the updater did not start from ${release}: ${error.message}; ${outcome}. No instance was upgraded.`), { cause: error });
  }
  await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env });
  return { replaced: true, previousRelease };
}

// What the finished job did, in one line.
function summary(result) {
  const apps = Array.isArray(result?.apps) && result.apps.length > 0 ? result.apps : [result?.app].filter(Boolean);
  const commit = typeof result?.commit === 'string' ? ` at ${result.commit.slice(0, 12)}` : '';
  const publication = result?.published ? 'published and ' : '';
  const skipped = new Set(Array.isArray(result?.skipped) ? result.skipped : []);
  const restarted = apps.filter((app) => !skipped.has(app));
  const unchanged = apps.filter((app) => skipped.has(app));
  // The updater leaves an app that already runs this release alone, so it is
  // reported apart from the apps it restarted.
  const ready = restarted.length > 0
    ? `${restarted.join(', ')} ${restarted.length === 1 ? 'is' : 'are'} ready`
    : 'nothing was restarted';
  const kept = unchanged.length > 0
    ? `; ${unchanged.join(', ')} already ${unchanged.length === 1 ? 'runs' : 'run'} it and ${unchanged.length === 1 ? 'was' : 'were'} not restarted`
    : '';
  return `${publication}${ready}${commit} (${result?.release})${kept}\n`;
}

export async function upgradeCommand(args, {
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  mode = capabilities.updater ? updaterMode() : null,
  socketPath = env.OV_SUPERAGENT_UPDATER_SOCKET || defaultUpdaterEndpoint(homeDir(env)),
  releaseLink = env.OV_SUPERAGENT_UPDATER_RELEASE_LINK || defaultReleaseLink(homeDir(env)),
  pm2Bin = pm2Defaults(env).pm2Bin,
  pm2Env = pm2Defaults(env).pm2Env,
  execFileImpl = execFile,
  readyOptions,
  prepareReleaseImpl = prepareRelease,
  requestId = newRequestId(),
  pollIntervalMs,
} = {}) {
  if (!capabilities.updater) {
    stderr.write('Automatic release upgrades are not available on this platform. Stop OpenViking SuperAgent and update the installation manually.\n');
    return 1;
  }
  const options = parseUpgradeArgs(args);
  if (!options) {
    stderr.write(usage());
    return 2;
  }
  const { target, wait } = options;
  assertUpgradeTarget(target);
  const body = { target, requestId };
  if (mode === 'installer') {
    if (options.release) {
      stderr.write(t('Windows 上不支持 --release：Windows 版本只能由安装器安装。\n',
        '--release is not available on Windows: a Windows release is installed by its installer only.\n'));
      return 2;
    }
    if (options.version) body.version = options.version;
  } else {
    const baseDir = path.dirname(path.resolve(releaseLink));
    const unlock = await acquireDeployLock(baseDir);
    try {
      const release = options.release
        ? await installLocalRelease(options.release, baseDir)
        : (await prepareReleaseImpl({ baseDir, env, ...(options.version ? { version: options.version } : {}) })).release;
      const { replaced } = await upgradeUpdater({ release, socketPath, pm2Bin, pm2Env, execFileImpl, readyOptions });
      if (replaced) stdout.write(t(`升级服务已切换到 ${release}\n`, `The updater now runs from ${release}\n`));
      body.release = path.basename(release);
    } finally {
      await unlock();
    }
  }
  const token = await readUpdaterToken(homeDir(env)).catch(() => '');
  const submitted = await submitJob({ socketPath, kind: 'upgrade', body, token });
  stdout.write(t(`升级任务 ${submitted.jobId} 已提交给升级服务：${target}\n`,
    `Upgrade job ${submitted.jobId} accepted by the updater: ${target}\n`));
  if (!wait) {
    stdout.write(t('升级在后台进行；加 --wait 可等待结果。被重启的实例启动后会收到这次任务的结果。\n',
      'The upgrade runs in the background; pass --wait to follow it. A restarted instance is told the result once it is back.\n'));
    return 0;
  }
  const job = await waitForJob({ socketPath, jobId: submitted.jobId, token, ...(pollIntervalMs ? { intervalMs: pollIntervalMs } : {}) });
  const code = reportJob(job, { stdout, stderr });
  if (code === 0) stdout.write(summary(job.result));
  return code;
}
