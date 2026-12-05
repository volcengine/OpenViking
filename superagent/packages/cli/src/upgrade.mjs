// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { capabilities } from '../../daemon/src/capabilities.mjs';
import { execFile as execFileCallback, homeDir } from '../../daemon/src/platform/index.mjs';

import { cp, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { updaterMode } from '../../updater/src/artifacts.mjs';
import { acquireDeployLock } from '../../updater/src/deploy-lock.mjs';
import { pm2Processes, pm2StopTimeout, resolveRelease } from '../../updater/src/pm2.mjs';
import {
  UPDATER_JOBS_MARKER, prepareRelease, supportsUpdaterJobs, validateReleaseDir,
} from '../../updater/src/publisher.mjs';
import {
  assertUpgradeTarget, defaultReleaseLink, defaultUpdaterEndpoint, readUpdaterToken, upgradeTargetNames,
} from '../../updater/src/targets.mjs';
import { pm2Defaults } from './control.mjs';
import { t } from './i18n.mjs';
import { reportJob, submitJob, updaterStatus, waitForJob } from './updater-client.mjs';

// `ovsa upgrade [target] [--version <x.y.z> | --release <dir>] [--wait]`
//
// The updater rolls the instances but never replaces itself, so on macOS and
// Linux this command, a process the updater does not own, does that part:
//   1. put the target release under releases/ (download it, or copy a local
//      build), without the deploy lock, so a slow download blocks nothing;
//   2. under the lock, move the updater onto that release;
//   3. post the upgrade job and return its id (--wait follows it).
// On Windows the packaged installer installs the release inside the job, so
// the command only posts it and the updater replaces itself afterwards.

const execFile = promisify(execFileCallback);
const UPDATER_APP = 'superagent-updater';

export function parseUpgradeArgs(args) {
  const options = { target: 'all', release: null, version: null, wait: false };
  let named = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--wait') options.wait = true;
    else if (arg === '--release' || arg === '--version') {
      const value = args[index += 1];
      if (!value || value.startsWith('-')) return null;
      options[arg.slice(2)] = value;
    } else if (arg.startsWith('-') || named) return null;
    else [options.target, named] = [arg, true];
  }
  return options.release && options.version ? null : options;
}

// Copies a local build to releases/, where PM2 and the updater take releases
// from. A build already directly under releases/ is used in place.
export async function installLocalRelease(directory, baseDir, { now = new Date() } = {}) {
  const source = await realpath(path.resolve(directory)).catch(() => {
    throw new Error(`release directory does not exist: ${directory}`);
  });
  const { version } = await validateReleaseDir(source);
  const root = path.join(baseDir, 'releases');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const releasesRoot = await realpath(root);
  if (path.dirname(source) === releasesRoot) return source;
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // A version that is already there may be running: the copy is named apart.
  const name = (await stat(path.join(releasesRoot, version)).catch(() => null)) ? `${version}-local-${stamp}` : version;
  const pending = await mkdtemp(path.join(releasesRoot, '.pending-'));
  try {
    await cp(source, path.join(pending, 'release'), { recursive: true, verbatimSymlinks: true });
    await rename(path.join(pending, 'release'), path.join(releasesRoot, name));
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
  return path.join(releasesRoot, name);
}

async function sameDirectory(left, right) {
  const [a, b] = await Promise.all([left, right].map((value) => realpath(value).catch(() => path.resolve(value))));
  return a === b;
}

async function startUpdater(release, { socketPath, pm2Bin, pm2Env, execFileImpl, readyOptions: { attempts = 30, intervalMs = 1000 } = {} }) {
  await execFileImpl(pm2Bin, ['start', path.join(release, 'ecosystem.config.cjs'), '--only', UPDATER_APP, '--update-env'], { timeout: 60_000, env: pm2Env });
  for (let attempt = 1; ; attempt += 1) {
    const status = await updaterStatus(socketPath);
    // The old updater was deleted first, so whatever answers is the new one;
    // an updater from before the job API does not name its release.
    if (status && (!status.release || await sameDirectory(status.release, release))) return;
    if (attempt >= attempts) throw new Error(`updater did not become ready on ${socketPath}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Moves the updater onto `release` unless it already runs from there. If it
// does not come up, it is started again from the installed release and the
// upgrade stops. The caller holds the deploy lock, so no job is running.
export async function moveUpdater(release, { releaseLink, ...context }) {
  const { socketPath, pm2Bin, pm2Env, execFileImpl } = context;
  const status = await updaterStatus(socketPath);
  if (status?.release && await sameDirectory(status.release, release)) return false;
  const running = (await pm2Processes({ pm2Bin, execFileImpl, pm2Env })).find((processInfo) => processInfo?.name === UPDATER_APP);
  if (running) await execFileImpl(pm2Bin, ['delete', UPDATER_APP], { timeout: pm2StopTimeout(running), env: pm2Env });
  try {
    await startUpdater(release, context);
  } catch (error) {
    await execFileImpl(pm2Bin, ['delete', UPDATER_APP], { timeout: 30_000, env: pm2Env }).catch(() => {});
    const installed = await resolveRelease(releaseLink).catch(() => null);
    const restored = installed && !await sameDirectory(installed, release)
      ? await startUpdater(installed, context).then(() => true, () => false)
      : false;
    throw new Error(t(
      `升级服务没能从 ${release} 启动：${error.message}；${restored ? `已从 ${installed} 恢复` : '运行 ovsa restart updater 恢复'}。没有升级任何实例。`,
      `the updater did not start from ${release}: ${error.message}; ${restored ? `it runs from ${installed} again` : 'run ovsa restart updater'}. No instance was upgraded.`,
    ), { cause: error });
  } finally {
    await execFileImpl(pm2Bin, ['save'], { timeout: 30_000, env: pm2Env }).catch(() => {});
  }
  return true;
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
  pollIntervalMs,
} = {}) {
  if (!capabilities.updater) {
    stderr.write('Automatic release upgrades are not available on this platform. Stop OpenViking SuperAgent and update the installation manually.\n');
    return 1;
  }
  const options = parseUpgradeArgs(args);
  if (!options) {
    stderr.write(`usage: ovsa upgrade [${upgradeTargetNames().join('|')}] [--version <x.y.z> | --release <dir>] [--wait]\n`);
    return 2;
  }
  assertUpgradeTarget(options.target);
  const body = { target: options.target };
  if (mode === 'installer') {
    if (options.release) {
      stderr.write(t('Windows 上不支持 --release：Windows 版本只能由安装器安装。\n',
        '--release is not available on Windows: a Windows release is installed by its installer only.\n'));
      return 2;
    }
    if (options.version) body.version = options.version;
  } else {
    const baseDir = path.dirname(path.resolve(releaseLink));
    const release = options.release
      ? await installLocalRelease(options.release, baseDir)
      : (await prepareReleaseImpl({ baseDir, env, version: options.version })).release;
    // Its updater could not take the job this command is about to post.
    if (!await supportsUpdaterJobs(release)) {
      throw new Error(t(`${release} 早于升级服务任务机制（缺少 ${UPDATER_JOBS_MARKER}），ovsa upgrade 不能切到它；请用安装脚本安装它。`,
        `${release} predates updater jobs (it has no ${UPDATER_JOBS_MARKER}), so ovsa upgrade cannot move to it; install it with the installer instead.`));
    }
    const unlock = await acquireDeployLock(baseDir);
    try {
      if (await moveUpdater(release, { socketPath, pm2Bin, pm2Env, execFileImpl, readyOptions, releaseLink })) {
        stdout.write(t(`升级服务已切换到 ${release}\n`, `The updater now runs from ${release}\n`));
      }
    } finally {
      await unlock();
    }
    body.release = path.basename(release);
  }
  const token = await readUpdaterToken(homeDir(env)).catch(() => '');
  const { jobId } = await submitJob({ socketPath, kind: 'upgrade', body, token }).catch((error) => {
    // The updater runs from the target release but no instance was upgraded.
    // Running the command again posts the job to the updater that is up now.
    throw body.release
      ? new Error(t(`升级任务没有提交成功：${error.message}。升级服务已在 ${body.release}，没有升级任何实例；重新运行一次即可。`,
        `The upgrade was not accepted: ${error.message}. The updater runs from ${body.release} but no instance was upgraded; run the command again.`), { cause: error })
      : error;
  });
  stdout.write(t(`升级任务 ${jobId} 已提交给升级服务：${options.target}\n`, `Upgrade job ${jobId} accepted by the updater: ${options.target}\n`));
  if (!options.wait) {
    stdout.write(t('升级在后台进行；加 --wait 可等待结果。被重启的实例启动后会收到结果。\n',
      'The upgrade runs in the background; pass --wait to follow it. A restarted instance is told the result once it is back.\n'));
    return 0;
  }
  return reportJob(await waitForJob({ socketPath, jobId, token, ...(pollIntervalMs ? { intervalMs: pollIntervalMs } : {}) }), { stdout, stderr });
}
