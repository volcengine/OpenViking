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
import {
  UPDATER_JOBS_MARKER, removeStaleStaging, stageRelease, stagingPrefix, supportsUpdaterJobs, validateReleaseDir,
} from '../../updater/src/publisher.mjs';
import {
  assertUpgradeTarget, defaultReleaseLink, defaultUpdaterEndpoint, readUpdaterToken, upgradeTargetNames,
} from '../../updater/src/targets.mjs';
import { pm2Defaults, submitUpdaterJob } from './control.mjs';
import { t } from './i18n.mjs';
import { reportJob, submitJob, updaterStatus, waitForJob } from './updater-client.mjs';

// `ovsa upgrade [target] [--release <dir>] [--version <x.y.z>] [--wait]`.
//
// The updater rolls the instances, but it never replaces itself. So on macOS
// and Linux this command, a separate process the updater does not own, first
// downloads the target release (or copies a local build) into a temporary
// directory, then, under the deploy lock, moves it into releases/ and moves
// the updater onto it. Only then does it post the upgrade, which the updater
// runs as a job: the command returns with the job id unless --wait asks it to
// follow the job. If the job is not accepted, the updater is moved back.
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

// Readies a local build for releases/, which is where the updater and PM2 take
// releases from (a release must resolve inside it, so a link is not enough).
// The copy is made here, without the deploy lock; `install()` (under the lock)
// only renames it into place, and `discard()` drops it. A build that already
// is under releases/ is used in place.
export async function stageLocalRelease(directory, baseDir, { now = () => new Date() } = {}) {
  const source = await realpath(path.resolve(directory)).catch(() => {
    throw new Error(`release directory does not exist: ${directory}`);
  });
  const { version } = await validateReleaseDir(source);
  const releasesRoot = path.join(baseDir, 'releases');
  await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(releasesRoot);
  if (path.dirname(source) === root) {
    return { path: source, version, install: async () => source, discard: async () => {} };
  }
  if (isInside(root, source) || isInside(source, root) || source === root) {
    throw new Error(`--release must be a release directory, not part of ${root}`);
  }
  const pending = await mkdtemp(stagingPrefix(root));
  const copy = path.join(pending, 'release');
  const discard = () => rm(pending, { recursive: true, force: true });
  try {
    await cp(source, copy, { recursive: true, verbatimSymlinks: true });
  } catch (error) {
    await discard();
    throw error;
  }
  return {
    path: copy,
    version,
    discard,
    async install() {
      try {
        // The version's own directory when it is free; otherwise the copy is
        // named apart, so a release that may be running is never overwritten.
        const stamp = now().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const name = (await stat(path.join(root, version)).catch(() => null)) ? `${version}-local-${stamp}` : version;
        const target = path.join(root, name);
        if (await stat(target).catch(() => null)) throw new Error(`release ${name} already exists under ${root}`);
        await rename(copy, target);
        return target;
      } finally {
        await discard();
      }
    },
  };
}

export async function installLocalRelease(directory, baseDir, options) {
  return (await stageLocalRelease(directory, baseDir, options)).install();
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
  stageReleaseImpl = stageRelease,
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
  let swap = null;
  if (mode === 'installer') {
    if (options.release) {
      stderr.write(t('Windows 上不支持 --release：Windows 版本只能由安装器安装。\n',
        '--release is not available on Windows: a Windows release is installed by its installer only.\n'));
      return 2;
    }
    if (options.version) body.version = options.version;
  } else {
    const baseDir = path.dirname(path.resolve(releaseLink));
    // Downloading (or copying) and checking need no lock; only moving the
    // release into place and moving the updater do.
    const staged = options.release
      ? await stageLocalRelease(options.release, baseDir)
      : await stageReleaseImpl({ baseDir, env, ...(options.version ? { version: options.version } : {}) });
    try {
      if (!await supportsUpdaterJobs(staged.path)) {
        throw new Error(t(
          `版本 ${staged.version} 早于“升级服务任务”机制（缺少 ${UPDATER_JOBS_MARKER}），这个 ovsa 不能升级或降级到它：它的升级服务接不了任务。要用这个版本，请用安装脚本安装它，再运行 ovsa restart。`,
          `Release ${staged.version} predates updater jobs (it has no ${UPDATER_JOBS_MARKER}), so this ovsa cannot upgrade or downgrade to it: its updater could not take the job. To run that release, install it with the installer, then run ovsa restart.`,
        ));
      }
      const unlock = await acquireDeployLock(baseDir);
      try {
        // What killed runs left behind; a run still readying its release is not touched.
        await removeStaleStaging(path.join(baseDir, 'releases')).catch(() => {});
        const release = await staged.install();
        swap = { release, ...await upgradeUpdater({ release, socketPath, pm2Bin, pm2Env, execFileImpl, readyOptions }) };
        if (swap.replaced) stdout.write(t(`升级服务已切换到 ${release}\n`, `The updater now runs from ${release}\n`));
        body.release = path.basename(release);
      } finally {
        await unlock();
      }
    } catch (error) {
      await staged.discard().catch(() => {});
      throw error;
    }
  }
  const token = await readUpdaterToken(homeDir(env)).catch(() => '');
  let submitted;
  try {
    // On Windows the updater is whatever release was installed last; one from
    // before the job API is replaced from the installed release and asked again.
    submitted = mode === 'installer'
      ? await submitUpdaterJob({ env, socketPath, releaseLink, pm2Bin, pm2Env, execFileImpl, readyOptions, stdout, stderr }, { kind: 'upgrade', body, token })
      : await submitJob({ socketPath, kind: 'upgrade', body, token });
  } catch (error) {
    // The updater was moved for an upgrade that was never accepted: put it
    // back on the release it ran from, so it matches the instances again.
    if (!swap?.replaced || !swap.previousRelease) throw error;
    const baseDir = path.dirname(path.resolve(releaseLink));
    const back = await acquireDeployLock(baseDir).then(async (unlock) => {
      try {
        await upgradeUpdater({ release: swap.previousRelease, socketPath, pm2Bin, pm2Env, execFileImpl, readyOptions });
        return t(`升级服务已换回 ${swap.previousRelease}`, `the updater was moved back to ${swap.previousRelease}`);
      } finally {
        await unlock();
      }
    }).catch((restoreError) => t(
      `升级服务没能换回 ${swap.previousRelease}（${restoreError.message}）；运行 ovsa restart updater`,
      `the updater could not be moved back to ${swap.previousRelease} (${restoreError.message}); run ovsa restart updater`,
    ));
    throw new Error(t(`升级任务没有提交成功：${error.message}；${back}。没有升级任何实例。`,
      `The upgrade was not accepted: ${error.message}; ${back}. No instance was upgraded.`), { cause: error });
  }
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
