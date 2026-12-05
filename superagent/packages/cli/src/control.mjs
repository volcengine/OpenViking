// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { pm2Bin as platformPm2Bin } from '../../updater/src/pm2-platform.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { homeDir } from '../../daemon/src/platform/index.mjs';

import { execFile as execFileCallback, spawn } from '../../daemon/src/platform/index.mjs';
import fs from 'node:fs';
import { realpath } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  appControlEnv,
  cleanPm2ControlEnv,
  isInside,
  pm2Processes,
  pm2StopTimeout,
  resolveRelease,
  startApp,
  verifyPm2App,
  waitUntilReady,
} from '../../updater/src/pm2.mjs';
import { SHARED_WEB, defaultReleaseLink, defaultUpdaterEndpoint, loadTargets, readUpdaterToken } from '../../updater/src/targets.mjs';
import { acquireDeployLock } from '../../updater/src/deploy-lock.mjs';
import { newRequestId } from '../../updater/src/jobs.mjs';
import { reportJob, submitJob, updaterStatus, waitForJob } from './updater-client.mjs';
import { ignoredFieldsNotice, imList, loadInstances } from './instances.mjs';
import { manifestPath } from './manifest.mjs';
import { t } from './i18n.mjs';
import { consentOutdated, consentShown } from './privacy-consent.mjs';
import { padEnd, spinner, styler } from './ui.mjs';

// start / stop / restart / status / logs run the release already installed
// under ~/.ov-superagent/current. Nothing here fetches code or publishes a release.

const execFile = promisify(execFileCallback);

export { pm2StopTimeout };
const UPDATER_APP = 'superagent-updater';
// This command's own release (or source checkout); bin/pm2 runs its pinned pm2.
const RELEASE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function pm2Defaults(env = process.env) {
  const releasePm2 = platformPm2Bin(RELEASE_ROOT);
  return {
    pm2Bin: env.PM2_BIN || (fs.existsSync(releasePm2) ? releasePm2 : 'pm2'),
    // OpenViking SuperAgent's own pm2 daemon, apart from any pm2 the user runs.
    pm2Env: cleanPm2ControlEnv({ ...env, PM2_HOME: env.PM2_HOME || path.join(homeDir(env) || '', '.ov-superagent', 'pm2') }),
  };
}

function defaults(options = {}) {
  const env = options.env ?? process.env;
  const pm2 = pm2Defaults(env);
  return {
    env,
    pm2Bin: options.pm2Bin ?? pm2.pm2Bin,
    execFileImpl: options.execFileImpl ?? execFile,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    readyOptions: options.readyOptions,
    releaseLink: options.releaseLink ?? env.OV_SUPERAGENT_UPDATER_RELEASE_LINK ?? defaultReleaseLink(homeDir(env)),
    socketPath: options.socketPath ?? env.OV_SUPERAGENT_UPDATER_SOCKET ?? defaultUpdaterEndpoint(homeDir(env)),
    pm2Env: options.pm2Env ?? pm2.pm2Env,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
  };
}

// The apps a target names: one instance, `web`, `updater`, or (no target)
// every instance plus the shared Web and the updater.
export function appsFor(target, targets = loadTargets()) {
  const instances = Object.entries(targets).map(([id, spec]) => ({ id, ...spec }));
  const web = { id: 'web', ...SHARED_WEB };
  const updater = { id: 'updater', app: UPDATER_APP };
  if (target === undefined) return [...instances, web, ...(capabilities.updater ? [updater] : [])];
  if (target === 'updater' && !capabilities.updater) throw new Error('The release updater is not available on this platform.');
  if (target === 'web') return [web];
  if (target === 'updater') return [updater];
  const instance = instances.find((spec) => spec.id === target);
  if (!instance) {
    throw new Error(`unknown instance ${target}; configured: ${[...instances.map((spec) => spec.id), 'web', 'updater'].join(', ')}`);
  }
  return [instance];
}

async function installedRelease(releaseLink) {
  if (!fs.existsSync(releaseLink)) {
    throw new Error(`no OpenViking SuperAgent release is installed at ${releaseLink}; run the installer first (install.sh)`);
  }
  const release = await resolveRelease(releaseLink);
  const configPath = await realpath(path.join(release, 'ecosystem.config.cjs'));
  if (!isInside(release, configPath)) throw new Error('ecosystem config resolves outside the release');
  return { release, configPath };
}

function updaterReady(socketPath) {
  return new Promise((resolve) => {
    const request = http.get({ socketPath, path: '/ready', timeout: 1500 }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.once('timeout', () => request.destroy());
    request.once('error', () => resolve(false));
  });
}

async function waitForUpdater(socketPath, { attempts = 30, intervalMs = 1000 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await updaterReady(socketPath)) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`updater did not become ready on ${socketPath}`);
}

async function startOne(spec, context) {
  const { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env, socketPath } = context;
  if (spec.app !== UPDATER_APP) {
    await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
    return;
  }
  await execFileImpl(pm2Bin, ['start', configPath, '--only', spec.app, '--update-env'], { timeout: 60_000, env: pm2Env });
  await verifyPm2App({ app: spec.app, release, pm2Bin, execFileImpl, pm2Env });
  await waitForUpdater(socketPath, readyOptions);
}

// One app's start, with a spinner on a terminal; the line says how it ended.
async function step(context, label, done, run) {
  const spinning = spinner(context.stdout, label, { env: context.env });
  try {
    await run();
    spinning.succeed(done);
  } catch (error) {
    spinning.fail(t(`${label}：没有成功`, `${label}: failed`));
    throw error;
  }
}

// Registers one app with PM2 and returns as soon as PM2 has the entry: `pm2
// start` creates it before the command returns, and waiting for anything more
// here would let a slow instance hold back the shared Web. Readiness is
// reported after every app is registered; PM2 retries a failing one on its own.
async function launchApp(spec, context) {
  await context.execFileImpl(context.pm2Bin, ['start', context.configPath, '--only', spec.app, '--update-env'], {
    timeout: 60_000, env: appControlEnv(spec.app, context.pm2Env),
  });
}

// Readiness after every app is registered: used for the report only.
async function awaitAppReady(spec, context) {
  if (spec.app === UPDATER_APP) await waitForUpdater(context.socketPath, context.readyOptions);
  else await waitUntilReady(spec.readyUrl, context.fetchImpl, context.readyOptions);
}


// Starts every app without waiting for readiness, snapshots the whole list, and
// only then reports readiness. An instance that cannot come up must not keep the
// shared Web out of PM2, and must not stop this command from saving the list.
// The Feishu/Lark instances among `apps` whose owner has not confirmed the
// current privacy notice (agents[].privacyConsent): `setup` asks them.
function consentLines(apps, env) {
  let deployment = null;
  try { deployment = loadInstances(env); } catch { return []; }
  const names = new Set(apps.map(({ app }) => app));
  return (deployment?.agents ?? [])
    .filter((agent) => agent.connectors.includes('lark') && names.has(`superagent-${agent.id}`) && consentOutdated(agent.privacyConsent))
    .map((agent) => t(`${agent.id} 的隐私授权${agent.privacyConsent ? '说明已更新' : '还没确认'}：运行 setup，修改 ${agent.id} 时会先确认`,
      `${agent.id}: ${agent.privacyConsent ? 'the privacy notice changed' : 'privacy consent is not confirmed yet'}; run setup and change ${agent.id} to confirm it`));
}

export async function startCommand(target, options) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  Object.assign(context, await installedRelease(context.releaseLink));
  const running = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  const s = styler(context.stdout, context.env);
  const failures = [];
  const record = (app, error) => failures.push({ app, reason: String(error?.message ?? error) });

  // 1. Register everything that is not online yet: every instance first, then
  // the shared Web, without waiting for any of them to become ready.
  for (const spec of apps) {
    const current = running.get(spec.app);
    if (current?.pm2_env?.status === 'online') {
      try {
        await verifyPm2App({ ...context, app: spec.app });
      } catch (error) {
        record(spec.app, error);
      }
      continue;
    }
    try {
      await step(context, t(`启动 ${spec.app}`, `Starting ${spec.app}`), t(`${spec.app} 已启动`, `${spec.app} started`), async () => {
        if (current) {
          await context.execFileImpl(context.pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(current), env: appControlEnv(spec.app, context.pm2Env) });
        }
        await launchApp(spec, context);
      });
    } catch (error) {
      record(spec.app, error);
    }
  }

  // 2. Snapshot before reporting: the dump has to contain the shared Web even
  // when an instance failed, or a later resurrect cannot bring the Web back.
  await context.execFileImpl(context.pm2Bin, ['save'], { timeout: 30_000, env: context.pm2Env });

  // 3. Readiness is the report, not a gate. A failed app stays registered for
  // PM2 to retry; nothing here stops or deletes it.
  for (const spec of apps) {
    if (failures.some(({ app }) => app === spec.app)) continue;
    try {
      await awaitAppReady(spec, context);
      context.stdout.write(`${s.green('●')} ${spec.app} ${t('已就绪', 'is ready')}\n`);
    } catch (error) {
      record(spec.app, error);
    }
  }

  for (const line of consentLines(apps, context.env)) context.stdout.write(`${s.yellow('⚠')} ${line}\n`);
  if (failures.length === 0) return 0;
  for (const { app, reason } of failures) context.stderr.write(`${app}: ${reason}\n`);
  return 1;
}

// Restarts apps in this process: pm2 delete, start, wait for readiness. pm2
// deletes an app as a process tree, so this must never run for an app the
// caller lives under (an agent restarting its own instance would be killed
// between the delete and the start). It is what `restart updater` uses (the
// updater is never the caller's parent), what platforms without an updater
// use, and what setup falls back to on a terminal when no updater is up yet.
// A run that includes the updater holds the deploy lock, so it cannot cut a
// job the updater is working on.
export async function restartDirect(target, options) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  const unlock = apps.some((spec) => spec.app === UPDATER_APP)
    ? await acquireDeployLock(path.dirname(path.resolve(context.releaseLink)))
    : async () => {};
  try {
    Object.assign(context, await installedRelease(context.releaseLink));
    const running = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
    for (const spec of apps) {
      await step(context, t(`重启 ${spec.app}`, `Restarting ${spec.app}`), t(`${spec.app} 已就绪`, `${spec.app} is ready`), async () => {
        if (running.has(spec.app)) {
          await context.execFileImpl(context.pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(running.get(spec.app)), env: appControlEnv(spec.app, context.pm2Env) });
        }
        await startOne(spec, context);
      });
    }
    await context.execFileImpl(context.pm2Bin, ['save'], { timeout: 30_000, env: context.pm2Env });
    return 0;
  } finally {
    await unlock();
  }
}

// Posts a job to the updater. An updater left running from a release before
// the job API (it answers 404) is replaced once, in this process and under the
// deploy lock, from the installed release, and then asked again. If that one
// does not take the job either, the error says what to run.
export async function submitUpdaterJob(options, { kind, body, token }) {
  const context = defaults(options);
  const request = { socketPath: context.socketPath, kind, body, token };
  try {
    return await submitJob(request);
  } catch (error) {
    if (error?.code !== 'EUPDATEROLD') throw error;
    context.stdout.write(t('正在运行的升级服务来自旧版本，先把它换到已安装的版本。\n',
      'The running updater is from an older release; moving it to the installed release first.\n'));
    await restartDirect('updater', options);
    return submitJob(request);
  }
}

// `ovsa restart [target] [--wait]`: the updater does the restart. The command
// posts a job and returns once the updater has accepted it, so an agent can
// restart its own instance; with `wait` it follows the job to its end. An
// updater that does not answer is an error: there is no in-process fallback.
// Only the updater itself is restarted from here, since it cannot do that.
export async function restartCommand(target, options = {}) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  // Without an updater on this platform there is nobody to hand the restart to.
  if (!capabilities.updater) return restartDirect(target, options);
  const updater = apps.filter((spec) => spec.app === UPDATER_APP);
  const others = apps.filter((spec) => spec.app !== UPDATER_APP);
  // First, so that a plain `ovsa restart` hands the other apps to the updater
  // it has just brought up.
  if (updater.length > 0) await restartDirect('updater', options);
  if (others.length === 0) return 0;

  const token = await readUpdaterToken(homeDir(context.env)).catch(() => '');
  const names = others.map((spec) => spec.app);
  const submitted = await submitUpdaterJob(options, {
    kind: 'restart',
    body: { apps: names, requestId: options.requestId ?? newRequestId() },
    token,
  });
  context.stdout.write(t(
    `重启任务 ${submitted.jobId} 已提交给升级服务：${names.join('、')}\n`,
    `Restart job ${submitted.jobId} accepted by the updater: ${names.join(', ')}\n`,
  ));
  if (!options.wait) {
    context.stdout.write(t(
      '重启在后台进行；加 --wait 可等待结果。被重启的实例启动后会收到这次任务的结果。\n',
      'The restart runs in the background; pass --wait to follow it. A restarted instance is told the result once it is back.\n',
    ));
    return 0;
  }
  const job = await waitForJob({
    socketPath: context.socketPath, jobId: submitted.jobId, token,
    ...(options.pollIntervalMs ? { intervalMs: options.pollIntervalMs } : {}),
    ...(options.waitTimeoutMs ? { timeoutMs: options.waitTimeoutMs } : {}),
  });
  return reportJob(job, context);
}

// Restart for setup, login and `web auth`, which need the app back before they
// go on. They run on a terminal, never under the app they restart: through the
// updater when one with the job API answers; in this process when none is up
// yet (first setup restarts the Web before the updater has ever been started)
// or the one running is from a release before the job API.
export async function restartManaged(target, options = {}) {
  const context = defaults(options);
  if (capabilities.updater && target !== undefined && target !== 'updater'
    && (await updaterStatus(context.socketPath))?.jobs === true) {
    let errors = '';
    const code = await restartCommand(target, { ...options, wait: true, stderr: { write: (chunk) => { errors += chunk; } } });
    if (code !== 0) throw new Error(errors.trim() || t(`${target} 没有重启成功`, `${target} did not restart`));
    return code;
  }
  return restartDirect(target, options);
}

export async function stopCommand(target, options) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  const running = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  for (const spec of apps) {
    if (!running.has(spec.app)) continue;
    await step(context, t(`停止 ${spec.app}`, `Stopping ${spec.app}`), t(`${spec.app} 已停止`, `${spec.app} is stopped`), () => context.execFileImpl(context.pm2Bin, ['stop', spec.app], { timeout: pm2StopTimeout(running.get(spec.app)), env: context.pm2Env }));
  }
  await context.execFileImpl(context.pm2Bin, ['save'], { timeout: 30_000, env: context.pm2Env });
  return 0;
}

// Setup removes exact managed processes, including stopped ones. Check every
// app before deleting any, and use PM2 ids so a same-name app is never swept up.
export async function removeManagedApps(targets, options = {}) {
  const context = defaults(options);
  const processes = await pm2Processes(context);
  const selected = [];
  // The shared Web is checked too before setup refreshes its routes.
  for (const target of new Set([...targets, ...(options.checkTargets ?? [])])) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(target) || target === 'all') throw new Error(`invalid removal target: ${target}`);
    const app = `superagent-${target}`;
    const matches = processes.filter((info) => info?.name === app);
    if (!matches.length) continue;
    if (matches.length !== 1) throw new Error(`expected exactly one PM2 app named ${app}`);
    const [info] = matches;
    const releasesRoot = await realpath(path.join(path.dirname(context.releaseLink), 'releases'));
    const execPath = await realpath(info.pm2_env?.pm_exec_path || '');
    const component = ['web', 'updater'].includes(target) ? target : 'daemon';
    const relative = path.relative(releasesRoot, execPath).split(path.sep);
    if (!isInside(releasesRoot, execPath) || relative.length !== 5
      || relative.slice(1).join('/') !== `packages/${component}/src/main.mjs`) {
      throw new Error(`${app} is outside the managed releases or has an unexpected executable; refusing to remove it`);
    }
    if (component !== 'web') {
      const configured = info.pm2_env?.OV_SUPERAGENT_CONFIG;
      if (!configured || await realpath(configured) !== await realpath(manifestPath(context.env))) {
        throw new Error(`${app} belongs to a different manifest; refusing to remove it`);
      }
      if (component === 'daemon' && info.pm2_env?.OV_SUPERAGENT_INSTANCE_ID !== target) {
        throw new Error(`${app} belongs to a different instance; refusing to remove it`);
      }
    }
    if (!Number.isSafeInteger(info.pm_id) || info.pm_id < 0) throw new Error(`${app} has no valid PM2 id`);
    if (targets.includes(target)) selected.push(info);
  }
  for (const info of selected) {
    await context.execFileImpl(context.pm2Bin, ['delete', String(info.pm_id)], { timeout: 60_000, env: context.pm2Env });
  }
  // Without --force, PM2 keeps its previous dump when the list is empty and
  // resurrects the deleted instances at the next login.
  await context.execFileImpl(context.pm2Bin, ['save', '--force'], { timeout: 30_000, env: context.pm2Env });
}

async function ready(spec, context) {
  if (spec.app === UPDATER_APP) return updaterReady(context.socketPath);
  try {
    const response = await context.fetchImpl(spec.readyUrl, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

const STATES = () => t(
  { online: '运行中', stopped: '已停止', stopping: '停止中', launching: '启动中', errored: '出错了', 'one-launch-status': '启动中' },
  { online: 'online', stopped: 'stopped', stopping: 'stopping', launching: 'starting', errored: 'errored', 'one-launch-status': 'starting' },
);

export async function statusCommand(options) {
  const context = defaults(options);
  const apps = appsFor(undefined, loadTargets(context.env));
  const processes = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  let deployment = null;
  try { deployment = loadInstances(context.env); } catch {}
  const ims = new Map((deployment?.agents ?? []).map((agent) => [`superagent-${agent.id}`, imList(agent.connectors, agent.emailAccounts?.length)]));
  // What each Feishu/Lark instance's owner allowed at setup.
  const consents = new Map((deployment?.agents ?? []).filter((agent) => agent.connectors.includes('lark'))
    .map((agent) => [`superagent-${agent.id}`, consentShown(agent.privacyConsent, { botOnly: agent.larkMessageAccess === 'bot' })]));
  const s = styler(context.stdout, context.env);
  const rows = [];
  for (const spec of apps) {
    const status = processes.get(spec.app)?.pm2_env?.status ?? null;
    const readiness = status === 'online' ? await ready(spec, context) : null;
    rows.push({ app: spec.app, status, readiness, im: ims.get(spec.app) ?? '' });
  }
  const width = Math.max(...rows.map(({ app }) => app.length));
  for (const { app, status, readiness, im } of rows) {
    const state = status ? STATES()[status] ?? status : t('未启动', 'not started');
    const dot = readiness ? s.green('●') : status === 'online' ? s.yellow('●') : status === 'errored' ? s.red('●') : s.gray('○');
    const answer = readiness === null ? '-' : readiness ? t('就绪', 'ready') : t('未就绪', 'not ready');
    const line = `${dot} ${padEnd(app, width)}  ${padEnd(state, t(8, 11))}  ${padEnd(answer, t(6, 9))}  ${s.gray(im)}`;
    context.stdout.write(`${line.trimEnd()}\n`);
    if (consents.has(app)) context.stdout.write(`  ${' '.repeat(width)}  ${s.gray(t(`隐私授权：${consents.get(app)}`, `privacy consent: ${consents.get(app)}`))}\n`);
  }
  const notice = ignoredFieldsNotice(deployment?.ignoredFields, deployment?.manifestPath);
  if (notice) context.stdout.write(`${s.yellow('⚠')} ${notice}\n`);
  return 0;
}

export function logsCommand(target, options = {}) {
  const context = defaults(options);
  const [spec] = appsFor(target, loadTargets(context.env));
  const child = spawn(context.pm2Bin, ['logs', spec.app, '--lines', '100'], { stdio: 'inherit', env: context.pm2Env });
  return new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 0)));
}
