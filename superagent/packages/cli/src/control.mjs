// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { pm2Bin as platformPm2Bin } from '../../console/src/pm2-platform.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { InstanceLock, inspect } from '../../daemon/src/lock.mjs';

import { homeDir } from '../../daemon/src/platform/index.mjs';

import { execFile as execFileCallback, spawn } from '../../daemon/src/platform/index.mjs';
import fs from 'node:fs';
import { realpath } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  cleanPm2ControlEnv,
  isInside,
  pm2Processes,
  resolveRelease,
  startApp,
  verifyPm2App,
  waitUntilReady,
} from '../../console/src/pm2.mjs';
import { defaultReleaseLink, defaultConsoleEndpoint, loadTargets, readConsoleToken } from '../../console/src/targets.mjs';
import { JOB_ID, followJob, prepareConsole, runConsoleJob } from './console-client.mjs';
import { ignoredFieldsNotice, imList, loadInstances } from './instances.mjs';
import { manifestPath } from './manifest.mjs';
import { t } from './i18n.mjs';
import { consentOutdated, consentShown } from './privacy-consent.mjs';
import { padEnd, spinner, styler } from './ui.mjs';

// start / stop / restart / status / logs run the release already installed
// under ~/.ov-superagent/current. Nothing here fetches code or publishes a release.

const execFile = promisify(execFileCallback);

// pm2 delete/stop waits up to the app's kill_timeout for a graceful exit
// (30s for daemons), so the CLI must wait longer than that or it reports a
// failure while the app is still shutting down cleanly.
const PM2_DEFAULT_KILL_TIMEOUT_MS = 30_000;
const PM2_STOP_MARGIN_MS = 30_000;
export function pm2StopTimeout(processInfo) {
  const killTimeout = Number(processInfo?.pm2_env?.kill_timeout);
  const base = Number.isFinite(killTimeout) && killTimeout > 0 ? killTimeout : PM2_DEFAULT_KILL_TIMEOUT_MS;
  return base + PM2_STOP_MARGIN_MS;
}
const CONSOLE_APP = 'superagent-console';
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
    releaseLink: options.releaseLink ?? env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK ?? defaultReleaseLink(homeDir(env)),
    socketPath: options.socketPath ?? env.OV_SUPERAGENT_CONSOLE_SOCKET ?? defaultConsoleEndpoint(homeDir(env)),
    pm2Env: options.pm2Env ?? pm2.pm2Env,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
  };
}

// The apps a target names: one instance, `console`, or (no target) every
// instance plus the console.
export function appsFor(target, targets = loadTargets()) {
  const instances = Object.entries(targets).map(([id, spec]) => ({ id, ...spec }));
  const consoleApp = { id: 'console', app: CONSOLE_APP };
  if (target === undefined) return [...instances, ...(capabilities.upgrade ? [consoleApp] : [])];
  if (target === 'console' && !capabilities.upgrade) throw new Error('The console is not available on this platform.');
  if (target === 'console') return [consoleApp];
  const instance = instances.find((spec) => spec.id === target);
  if (!instance) {
    throw new Error(`unknown instance ${target}; configured: ${[...instances.map((spec) => spec.id), 'console'].join(', ')}`);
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

function consoleReady(socketPath) {
  return new Promise((resolve) => {
    const request = http.get({ socketPath, path: '/ready', timeout: 1500 }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.once('timeout', () => request.destroy());
    request.once('error', () => resolve(false));
  });
}

async function waitForConsole(socketPath, { attempts = 30, intervalMs = 1000 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await consoleReady(socketPath)) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`console did not become ready on ${socketPath}`);
}

// Hand-over (ecosystem.config.cjs): a release from before the rename runs the
// console as the pm2 app superagent-updater, on the same socket. An install
// that moved `current` without asking it (install.sh, then `ovsa restart`)
// leaves it running from the old release, and superagent-console cannot listen
// while it holds the socket. It is retired before the console starts.
const LEGACY_CONSOLE_APP = 'superagent-updater';

async function retireLegacyConsole(apps, running, context) {
  const legacy = running.get(LEGACY_CONSOLE_APP);
  if (!legacy || !apps.some((spec) => spec.app === CONSOLE_APP)) return;
  await context.execFileImpl(context.pm2Bin, ['delete', LEGACY_CONSOLE_APP], { timeout: pm2StopTimeout(legacy), env: context.pm2Env });
  running.delete(LEGACY_CONSOLE_APP);
}

async function startOne(spec, context) {
  const { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env, socketPath } = context;
  if (spec.app !== CONSOLE_APP) {
    await startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env });
    return;
  }
  await execFileImpl(pm2Bin, ['start', configPath, '--only', spec.app, '--update-env'], { timeout: 60_000, env: pm2Env });
  await verifyPm2App({ app: spec.app, release, pm2Bin, execFileImpl, pm2Env });
  await waitForConsole(socketPath, readyOptions);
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
// here would let a slow instance hold back the others. Readiness is
// reported after every app is registered; PM2 retries a failing one on its own.
async function launchApp(spec, context) {
  await context.execFileImpl(context.pm2Bin, ['start', context.configPath, '--only', spec.app, '--update-env'], {
    timeout: 60_000, env: context.pm2Env,
  });
}

// Readiness after every app is registered: used for the report only.
async function awaitAppReady(spec, context) {
  if (spec.app === CONSOLE_APP) await waitForConsole(context.socketPath, context.readyOptions);
  else await waitUntilReady(spec.readyUrl, context.fetchImpl, context.readyOptions);
}


// Starts every app without waiting for readiness, snapshots the whole list, and
// only then reports readiness. An instance that cannot come up must not keep the
// others out of PM2, and must not stop this command from saving the list.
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
  await retireLegacyConsole(apps, running, context);

  // 1. Register everything that is not online yet: every instance first, then
  // the console, without waiting for any of them to become ready.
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
          await context.execFileImpl(context.pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(current), env: context.pm2Env });
        }
        await launchApp(spec, context);
      });
    } catch (error) {
      record(spec.app, error);
    }
  }

  // 2. Snapshot before reporting: the dump has to contain the console even
  // when an instance failed, or a later resurrect cannot bring it back.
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
  // The reason a daemon did not come up is in its own record, not in pm2's
  // exit code: a lock left by an earlier boot used to surface only there.
  let failedDeployment = null;
  try { failedDeployment = loadInstances(context.env); } catch {}
  for (const { app, reason } of failures) {
    context.stderr.write(`${app}: ${reason}\n`);
    if (app === CONSOLE_APP) continue;
    const dataDir = instanceDataDir(failedDeployment, app);
    const lastStart = readJsonFile(dataDir ? path.join(dataDir, 'daemon.last-start.json') : null);
    if (lastStart?.message) {
      context.stderr.write(`  ${t('最近一次启动失败', 'last start failed')} ${lastStart.at ?? ''}: ${lastStart.message}\n`);
    }
  }
  return 1;
}

export async function restartCommand(target, options) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  Object.assign(context, await installedRelease(context.releaseLink));
  const running = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  await retireLegacyConsole(apps, running, context);
  for (const spec of apps) {
    await step(context, t(`重启 ${spec.app}`, `Restarting ${spec.app}`), t(`${spec.app} 已就绪`, `${spec.app} is ready`), async () => {
      if (running.has(spec.app)) {
        await context.execFileImpl(context.pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(running.get(spec.app)), env: context.pm2Env });
      }
      await startOne(spec, context);
    });
  }
  await context.execFileImpl(context.pm2Bin, ['save'], { timeout: 30_000, env: context.pm2Env });
  return 0;
}

// `ovsa restart [target] [--wait]`: first make sure the console runs the
// installed release (restarting it when asked to, or when it is behind), then
// hand the restart to it as a job. Setup and login keep calling
// restartCommand, which restarts in-process.
export async function consoleRestartCommand(target, { wait = false, ...options } = {}) {
  if (!capabilities.upgrade) return restartCommand(target, options);
  const context = defaults(options);
  appsFor(target, loadTargets(context.env));
  const token = await readConsoleToken(homeDir(context.env)).catch(() => '');
  const state = await prepareConsole({
    socketPath: context.socketPath,
    token,
    // The environment this command would restart with (console-client.mjs).
    env: context.pm2Env,
    restart: target === 'console',
    restartDirect: () => restartCommand('console', options),
    readyOptions: options.consoleReadyOptions,
  });
  if (target === 'console') {
    context.stdout.write(t(`${CONSOLE_APP} 已就绪（${state.release}）\n`, `${CONSOLE_APP} is ready (${state.release})\n`));
    return 0;
  }
  return runConsoleJob({
    socketPath: context.socketPath,
    token,
    env: context.pm2Env,
    body: { action: 'restart', target: target ?? 'all' },
    wait,
    stdout: context.stdout,
    stderr: context.stderr,
    ...(options.pollIntervalMs ? { intervalMs: options.pollIntervalMs } : {}),
  });
}

// `ovsa job <id> [--wait]`: how a restart or upgrade job handed to the console
// went; with --wait, follows it to its end.
export async function jobCommand(jobId, { wait = false, ...options } = {}) {
  const context = defaults(options);
  if (!JOB_ID.test(String(jobId))) throw new Error(t(`不是任务编号：${jobId}`, `not a job id: ${jobId}`));
  return followJob({
    socketPath: context.socketPath,
    token: await readConsoleToken(homeDir(context.env)).catch(() => ''),
    jobId,
    wait,
    stdout: context.stdout,
    stderr: context.stderr,
    ...(options.pollIntervalMs ? { intervalMs: options.pollIntervalMs } : {}),
  });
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
  for (const target of targets) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(target) || target === 'all') throw new Error(`invalid removal target: ${target}`);
    const app = `superagent-${target}`;
    const matches = processes.filter((info) => info?.name === app);
    if (!matches.length) continue;
    if (matches.length !== 1) throw new Error(`expected exactly one PM2 app named ${app}`);
    const [info] = matches;
    const releasesRoot = await realpath(path.join(path.dirname(context.releaseLink), 'releases'));
    const execPath = await realpath(info.pm2_env?.pm_exec_path || '');
    const component = target === 'console' ? target : 'daemon';
    const relative = path.relative(releasesRoot, execPath).split(path.sep);
    if (!isInside(releasesRoot, execPath) || relative.length !== 5
      || relative.slice(1).join('/') !== `packages/${component}/src/main.mjs`) {
      throw new Error(`${app} is outside the managed releases or has an unexpected executable; refusing to remove it`);
    }
    const configured = info.pm2_env?.OV_SUPERAGENT_CONFIG;
    if (!configured || await realpath(configured) !== await realpath(manifestPath(context.env))) {
      throw new Error(`${app} belongs to a different manifest; refusing to remove it`);
    }
    if (component === 'daemon' && info.pm2_env?.OV_SUPERAGENT_INSTANCE_ID !== target) {
      throw new Error(`${app} belongs to a different instance; refusing to remove it`);
    }
    if (!Number.isSafeInteger(info.pm_id) || info.pm_id < 0) throw new Error(`${app} has no valid PM2 id`);
    selected.push(info);
  }
  for (const info of selected) {
    await context.execFileImpl(context.pm2Bin, ['delete', String(info.pm_id)], { timeout: 60_000, env: context.pm2Env });
  }
  // Without --force, PM2 keeps its previous dump when the list is empty and
  // resurrects the deleted instances at the next login.
  await context.execFileImpl(context.pm2Bin, ['save', '--force'], { timeout: 30_000, env: context.pm2Env });
}

// The console answers /ready with its pid, release and job state.
function consoleAnswer(socketPath) {
  return new Promise((resolve) => {
    const request = http.get({ socketPath, path: '/ready', timeout: 1500, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ ok: response.statusCode === 200, status: response.statusCode, body });
      });
    });
    request.once('timeout', () => { request.destroy(); resolve({ ok: false, error: 'timeout' }); });
    request.once('error', (error) => resolve({ ok: false, error: error.code ?? String(error?.message ?? error) }));
  });
}

function socketFile(socketPath) {
  try {
    const info = fs.statSync(socketPath);
    return { path: socketPath, ino: info.ino };
  } catch {
    return { path: socketPath, ino: null };
  }
}

// The daemon's own /ready body: which release, how long it has run, which model
// it routes to and what its connectors are doing. `status` used to keep only the
// boolean and throw the rest away.
async function readyDetail(spec, context) {
  if (spec.app === CONSOLE_APP) return consoleAnswer(context.socketPath);
  try {
    const response = await context.fetchImpl(spec.readyUrl, { signal: AbortSignal.timeout(1500) });
    let body = null;
    if (typeof response.json === 'function') body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status ?? null, body };
  } catch (error) {
    return { ok: false, error: error?.code ?? String(error?.message ?? error) };
  }
}

async function ready(spec, context) {
  return (await readyDetail(spec, context)).ok;
}

// Where an app's instance keeps its data: the lock and the last start failure
// live there, and both say more than pm2's exit code does.
function instanceDataDir(deployment, app) {
  const agent = deployment?.agents?.find((candidate) => `superagent-${candidate.id}` === app);
  return agent?.dataDir ?? null;
}

function readJsonFile(file) {
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const clock = (ms) => {
  const date = new Date(ms);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
};

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t(`${seconds} 秒`, `${seconds}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t(`${minutes} 分钟`, `${minutes}m`);
  return t(`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`, `${Math.floor(minutes / 60)}h ${minutes % 60}m`);
}

// Why the lock does or does not belong to a live instance, in one line.
const LOCK_REASON = () => t({
  'no-lock-file': '没有锁文件',
  'pid-gone': '写锁的进程已经不在了',
  'pid-recycled': '这个 pid 已经被别的进程复用',
  'pid-runs-another-program': '这个 pid 跑的不是 SuperAgent',
  'pid-belongs-to-another-user': '这个 pid 属于别的账号',
  'lock-from-an-earlier-boot': '锁是上一次开机留下的',
  'record-unreadable': '锁文件内容读不出来',
  'record-being-written': '锁正在被写入',
  'pid-is-a-thread': '这个编号是某个进程里的线程，不是写锁的进程',
  'written-on-another-host': '锁是另一个主机名写的',
  'record-has-no-pid': '锁文件里没有 pid',
  'alive-without-identity': '这个 pid 还活着，但锁里没有能核对的身份',
  'no-process-identity': '这个 pid 还活着，但读不到它的身份',
  'same-process-same-boot': '同一个进程，确实在运行',
  'same-program-this-boot': '本机上这个程序在运行',
  'lock-unreadable': '锁文件读不了',
  'lock-not-a-regular-file': '锁路径不是普通文件',
}, {
  'no-lock-file': 'no lock file',
  'pid-gone': 'the process that wrote it is gone',
  'pid-recycled': 'the pid now belongs to another process',
  'pid-runs-another-program': 'the pid does not run SuperAgent',
  'pid-belongs-to-another-user': 'the pid belongs to another account',
  'lock-from-an-earlier-boot': 'the lock is from an earlier boot',
  'record-unreadable': 'the record cannot be read',
  'record-being-written': 'the record is being written',
  'pid-is-a-thread': 'the number is a thread of some process, not the process that wrote it',
  'written-on-another-host': 'another hostname wrote it',
  'record-has-no-pid': 'the record has no pid',
  'alive-without-identity': 'the pid is alive and the record has nothing to check it against',
  'no-process-identity': 'the pid is alive and its identity cannot be read',
  'same-process-same-boot': 'the same process is running',
  'same-program-this-boot': 'this program is running here',
  'lock-unreadable': 'the lock cannot be read',
  'lock-not-a-regular-file': 'the lock path is not a regular file',
});

// The facts that decide what to do next, for one instance that is not serving:
// the lock verdict, the last start failure, and the log to read.
function notServingLines(row, dataDir, deployment = null) {
  const lines = [];
  if (dataDir) {
    const lockPath = path.join(dataDir, 'daemon.lock');
    const decision = inspect(lockPath);
    lines.push(t(
      `锁 ${lockPath}：${LOCK_REASON()[decision.reason] ?? decision.reason}`,
      `lock ${lockPath}: ${LOCK_REASON()[decision.reason] ?? decision.reason}`,
    ));
    const lastStart = readJsonFile(path.join(dataDir, 'daemon.last-start.json'));
    if (lastStart?.message) {
      const when = Number.isFinite(Date.parse(lastStart.at)) ? `${clock(Date.parse(lastStart.at))} ` : '';
      lines.push(t(`最近一次启动失败 ${when}${lastStart.message}`, `last start failed ${when}${lastStart.message}`));
    }
  }
  if (row.logPath) lines.push(t(`日志 ${row.logPath}`, `log ${row.logPath}`));
  return lines;
}

const STATES = () => t(
  { online: '运行中', stopped: '已停止', stopping: '停止中', launching: '启动中', errored: '出错了', 'one-launch-status': '启动中', 'waiting restart': '等待重启' },
  { online: 'online', stopped: 'stopped', stopping: 'stopping', launching: 'starting', errored: 'errored', 'one-launch-status': 'starting', 'waiting restart': 'waiting to restart' },
);

export async function statusCommand(options = {}) {
  const context = defaults(options);
  const apps = appsFor(undefined, loadTargets(context.env));
  const processes = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  let deployment = null;
  try { deployment = loadInstances(context.env); } catch {}
  const ims = new Map((deployment?.agents ?? []).map((agent) => [`superagent-${agent.id}`, imList(agent.connectors, agent.emailAccounts?.length)]));
  // What each Feishu/Lark instance's owner allowed at setup.
  const consents = new Map((deployment?.agents ?? []).filter((agent) => agent.connectors.includes('lark'))
    .map((agent) => [`superagent-${agent.id}`, consentShown(agent.privacyConsent, { botOnly: agent.larkMessageAccess === 'bot' })]));

  // Everything used here already came back from pm2 and /ready: the process,
  // when it started, how often it restarted, what the instance says about
  // itself, and (when it is not serving) why not.
  const rows = [];
  for (const spec of apps) {
    const info = processes.get(spec.app);
    const env = info?.pm2_env ?? {};
    const row = {
      app: spec.app,
      status: env.status ?? null,
      pid: Number.isInteger(info?.pid) ? info.pid : (Number.isInteger(env.pid) ? env.pid : null),
      // pm2 keeps 0 for a process that never came up; that is not a start time.
      startedAt: Number.isFinite(env.pm_uptime) && env.pm_uptime > 0 ? new Date(env.pm_uptime).toISOString() : null,
      restarts: Number.isInteger(env.restart_time) ? env.restart_time : null,
      exitCode: Number.isInteger(env.exit_code) ? env.exit_code : null,
      logPath: env.pm_err_log_path ?? null,
      im: ims.get(spec.app) ?? '',
      readiness: null,
    };
    if (spec.app === CONSOLE_APP) {
      const answer = await consoleAnswer(context.socketPath);
      row.readiness = answer.ok;
      row.servedBy = answer.body ?? null;
      row.socket = socketFile(context.socketPath);
    } else if (row.status === 'online') {
      const answer = await readyDetail(spec, context);
      row.readiness = answer.ok;
      row.servedBy = answer.ok ? answer.body ?? null : null;
      if (!answer.ok) row.probeError = answer.error ?? (answer.status ? `HTTP ${answer.status}` : null);
    }
    if (row.status !== 'stopped') row.dataDir = instanceDataDir(deployment, spec.app);
    rows.push(row);
  }

  if (options.json) {
    context.stdout.write(`${JSON.stringify({
      apps: rows.map((row) => ({
        app: row.app,
        status: row.status,
        ready: row.readiness,
        pid: row.pid,
        startedAt: row.startedAt,
        restarts: row.restarts,
        exitCode: row.exitCode,
        release: row.servedBy?.release ?? null,
        uptimeSeconds: row.servedBy?.uptimeSeconds ?? null,
        model: row.servedBy?.router?.model ?? null,
        connectors: row.servedBy?.connectors ?? null,
        socket: row.socket ?? null,
        lock: row.dataDir ? inspect(path.join(row.dataDir, 'daemon.lock')) : null,
        lastStart: readJsonFile(row.dataDir ? path.join(row.dataDir, 'daemon.last-start.json') : null),
        logPath: row.logPath,
        probeError: row.probeError ?? null,
      })),
    }, null, 2)}\n`);
    return 0;
  }

  const s = styler(context.stdout, context.env);
  const width = Math.max(...rows.map(({ app }) => app.length));
  for (const row of rows) {
    const { app, status, readiness, im } = row;
    const state = status ? STATES()[status] ?? status : t('未启动', 'not started');
    const dot = readiness ? s.green('●') : status === 'online' ? s.yellow('●') : status === 'errored' ? s.red('●') : s.gray('○');
    const answer = readiness === null ? '-' : readiness ? t('就绪', 'ready') : t('未就绪', 'not ready');
    const facts = [];
    if (row.pid) facts.push(`pid ${row.pid}`);
    if (row.startedAt) {
      const age = Date.now() - Date.parse(row.startedAt);
      facts.push(t(`起于 ${clock(Date.parse(row.startedAt))}（${formatDuration(age)}）`,
        `up since ${clock(Date.parse(row.startedAt))} (${formatDuration(age)})`));
    }
    if (row.restarts) facts.push(t(`重启 ${row.restarts} 次`, `restarted ${row.restarts}x`));
    if (row.exitCode) facts.push(t(`退出码 ${row.exitCode}`, `exit code ${row.exitCode}`));
    const line = `${dot} ${padEnd(app, width)}  ${padEnd(state, t(8, 11))}  ${padEnd(answer, t(6, 9))}  ${s.gray(facts.join('  '))}${facts.length && im ? '  ' : ''}${s.gray(im)}`;
    context.stdout.write(`${line.trimEnd()}\n`);

    const detail = [];
    if (row.servedBy) {
      const parts = [];
      if (row.servedBy.release) parts.push(row.servedBy.release);
      if (row.servedBy.router?.model) parts.push(`model ${row.servedBy.router.model}`);
      const links = Object.entries(row.servedBy.connectors ?? {}).filter(([, value]) => typeof value === 'string')
        .map(([name, value]) => `${name} ${value}`);
      if (links.length) parts.push(t(`连接 ${links.join(' ')}`, `connections ${links.join(' ')}`));
      if (Number.isFinite(row.servedBy.uptimeSeconds)) parts.push(t(`实例报告运行 ${formatDuration(row.servedBy.uptimeSeconds * 1000)}`, `instance uptime ${formatDuration(row.servedBy.uptimeSeconds * 1000)}`));
      if (parts.length) detail.push(parts.join('  '));
    }
    if (row.socket) {
      detail.push(t(`socket ${row.socket.path}${row.socket.ino ? `（inode ${row.socket.ino}）` : '（没有 socket 文件）'}`
        + `${row.servedBy?.pid ? `，由 pid ${row.servedBy.pid} 应答` : ''}`,
      `socket ${row.socket.path}${row.socket.ino ? ` (inode ${row.socket.ino})` : ' (no socket file)'}`
        + `${row.servedBy?.pid ? `, answered by pid ${row.servedBy.pid}` : ''}`));
    }
    if (status === 'online' && row.readiness === false) {
      detail.push(...notServingLines(row, row.dataDir));
      if (row.probeError) detail.push(t(`探测 ${row.probeError}`, `probe ${row.probeError}`));
    } else if (status === 'errored' || status === 'waiting restart' || status === 'launching') {
      // pm2 shows an instance that keeps failing as "waiting restart" for most
      // of each backoff, and as "errored" only once the restarts run out.
      detail.push(...notServingLines(row, row.dataDir));
    }
    for (const text of detail) context.stdout.write(`${' '.repeat(width + 2)}${s.gray(text)}\n`);
    if (consents.has(app)) context.stdout.write(`${' '.repeat(width + 2)}${s.gray(t(`隐私授权：${consents.get(app)}`, `privacy consent: ${consents.get(app)}`))}\n`);
  }
  const notice = ignoredFieldsNotice(deployment?.ignoredFields, deployment?.manifestPath);
  if (notice) context.stdout.write(`${s.yellow('⚠')} ${notice}\n`);
  return 0;
}

// `ovsa lock [instance] [--check|--break]`: what the lock says, and the one
// deliberate way to remove it. Replacing `rm -f daemon.lock` with this puts the
// reason in front of whoever ran it instead of in a log they will not read.
export async function lockCommand(target, options = {}) {
  const context = defaults(options);
  const deployment = loadInstances(context.env);
  if (!deployment) throw new Error(t('还没有任何实例：先运行 ovsa setup', 'No instance yet: run ovsa setup first'));
  const apps = appsFor(target, loadTargets(context.env)).filter((spec) => spec.app !== CONSOLE_APP);
  if (apps.length !== 1) throw new Error(t('ovsa lock 需要指定一个实例', 'ovsa lock needs one instance'));
  const [spec] = apps;
  const dataDir = instanceDataDir(deployment, spec.app);
  if (!dataDir) throw new Error(t(`配置里找不到 ${spec.app}`, `${spec.app} is not in the manifest`));
  const lockPath = path.join(dataDir, 'daemon.lock');
  const decision = options.break ? InstanceLock.breakStale(lockPath) : inspect(lockPath);
  const reason = LOCK_REASON()[decision.reason] ?? decision.reason;
  const s = styler(context.stdout, context.env);
  if (options.json) {
    context.stdout.write(`${JSON.stringify({ ...decision, path: lockPath }, null, 2)}\n`);
    return 0;
  }
  context.stdout.write(`${lockPath}\n`);
  const verdict = decision.state === 'stale'
    ? t(`过期：${reason}`, `stale: ${reason}`)
    : decision.state === 'live'
      ? t(`有人持有：${reason}`, `held: ${reason}`)
      : decision.state === 'free'
        ? t('没有锁：实例没在运行', 'free: no instance is running')
        : t(`判断不了：${reason}`, `undecided: ${reason}`);
  context.stdout.write(`  ${verdict}\n`);
  if (decision.record) {
    context.stdout.write(`  ${t('记录', 'record')}  pid ${decision.record.pid ?? '-'}  ${decision.record.startedAt ?? '-'}  ${decision.record.entry ?? ''}\n`);
  }
  if (options.break && decision.state !== 'free') {
    context.stdout.write(`  ${s.yellow(t('已回收，可以把原因写在 issue 里', 'removed; the reason above is what to quote'))}\n`);
  } else if (decision.state === 'stale') {
    context.stdout.write(`  ${t('可以安全回收：ovsa lock --break', 'safe to remove: ovsa lock --break')}${target ? ` ${target}` : ''}\n`);
  } else if (decision.state === 'live') {
    context.stdout.write(`  ${t('确实有实例在跑；真要强行清掉会允许两个实例同时跑，别这么做', 'an instance is really running; forcing this would let two run at once')}\n`);
  }
  return decision.state === 'unknown' ? 1 : 0;
}

export function logsCommand(target, options = {}) {
  const context = defaults(options);
  const [spec] = appsFor(target, loadTargets(context.env));
  const child = spawn(context.pm2Bin, ['logs', spec.app, '--lines', '100'], { stdio: 'inherit', env: context.pm2Env });
  return new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 0)));
}
