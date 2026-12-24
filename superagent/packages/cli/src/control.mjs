// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { pm2Bin as platformPm2Bin } from '../../console/src/pm2-platform.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { InstanceLock, inspect } from '../../daemon/src/lock.mjs';

import { homeDir, isNamedPipe } from '../../daemon/src/platform/index.mjs';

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
  pm2StopTimeout,
  resolveRelease,
  startApp,
  verifyPm2App,
  waitUntilReady,
} from '../../console/src/pm2.mjs';
import { defaultReleaseLink, defaultConsoleEndpoint, loadTargets, readConsoleToken } from '../../console/src/targets.mjs';
import { JOB_ID, followJob, prepareConsole, runConsoleJob } from './console-client.mjs';
import { ignoredFieldsNotice, imList, loadInstances, migratedFieldsNotice } from './instances.mjs';
import { manifestPath } from './manifest.mjs';
import { t } from './i18n.mjs';
import { consentOutdated, consentShown } from './privacy-consent.mjs';
import { padEnd, spinner, styler } from './ui.mjs';

// start / stop / restart / status / logs run the release already installed
// under ~/.ov-superagent/current. Nothing here fetches code or publishes a release.

const execFile = promisify(execFileCallback);

// pm2 delete/stop waits up to the app's kill_timeout for a graceful exit
// (30s for daemons), so the CLI must wait longer than that or it reports a
// failure while the app is still shutting down cleanly. Shared with the console,
// whose upgrade path waits for the same delete and stop.
export { pm2StopTimeout };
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
  if (target === undefined) return [...instances, ...(capabilities.console ? [consoleApp] : [])];
  if (target === 'console' && !capabilities.console) throw new Error('The console is not available on this platform.');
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

// The console's /ready: 200 with its pid and release, or `null` when nothing answers.
function consoleAnswer(socketPath) {
  return new Promise((resolve) => {
    const request = http.get({ socketPath, path: '/ready', timeout: 1500, agent: false }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        let body = null;
        try { body = JSON.parse(text); } catch {}
        resolve({ ok: response.statusCode === 200, body });
      });
    });
    request.once('timeout', () => request.destroy());
    request.once('error', () => resolve(null));
  });
}

const consoleReady = async (socketPath) => Boolean((await consoleAnswer(socketPath))?.ok);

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
    const outcome = await run();
    if (outcome?.warn) spinning.warn(outcome.warn);
    else spinning.succeed(done);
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

// A daemon whose /ready never answered while pm2 has it online and has not
// restarted it is still in its startup: the HTTP port opens only at the end of
// it (daemon.mjs start), which on a slow OpenViking can take longer than the
// wait. That is reported as starting, not as a failure. A daemon that answered
// (503: up but not ready) or that pm2 restarted (it crashed) is a failure.
async function stillStarting(spec, context, error) {
  if (spec.app === CONSOLE_APP || error?.code !== 'DAEMON_NOT_READY' || error.answered) return false;
  const processes = await pm2Processes(context).catch(() => []);
  const info = processes.find((processInfo) => processInfo?.name === spec.app);
  return info?.pm2_env?.status === 'online' && !(Number(info.pm2_env.restart_time) > 0);
}

function startingText(spec, error) {
  return t(
    `${spec.app} 还在启动：已等 ${error.waitedSeconds} 秒，${error.url} 还没有应答，进程在线、没有崩溃重启；稍后用 ovsa status 查看，日志在 ovsa logs ${spec.app.replace(/^superagent-/, '')}`,
    `${spec.app} is still starting: ${error.url} has not answered after ${error.waitedSeconds}s, but the process is online and has not restarted; check ovsa status in a moment, or ovsa logs ${spec.app.replace(/^superagent-/, '')}`,
  );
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
      if (await stillStarting(spec, context, error)) context.stdout.write(`${s.yellow('◌')} ${startingText(spec, error)}\n`);
      else record(spec.app, error);
    }
  }

  for (const line of consentLines(apps, context.env)) context.stdout.write(`${s.yellow('⚠')} ${line}\n`);
  if (failures.length === 0) return 0;
  // Why a daemon did not come up is in its own record, not in pm2's exit code.
  let deployment = null;
  try { deployment = loadInstances(context.env); } catch {}
  for (const { app, reason } of failures) {
    context.stderr.write(`${app}: ${reason}\n`);
    const failure = lastStartFailure(instanceDataDir(deployment, app));
    if (failure) context.stderr.write(`  ${failure}\n`);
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
      try {
        await startOne(spec, context);
      } catch (error) {
        if (await stillStarting(spec, context, error)) return { warn: startingText(spec, error) };
        throw error;
      }
      return null;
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
  if (!capabilities.console) return restartCommand(target, options);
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

// The daemon's /ready body says which model it routes to and how each
// connector is doing.
async function daemonAnswer(spec, context) {
  try {
    const response = await context.fetchImpl(spec.readyUrl, { signal: AbortSignal.timeout(1500) });
    return { ok: response.ok, body: (await response.json?.()?.catch(() => null)) ?? null };
  } catch {
    return { ok: false, body: null };
  }
}

function instanceDataDir(deployment, app) {
  return deployment?.agents?.find((agent) => `superagent-${agent.id}` === app)?.dataDir ?? null;
}

// What the daemon recorded when its last start failed (main.mjs).
function lastStartFailure(dataDir) {
  let failure = null;
  try { failure = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.last-start.json'), 'utf8')); } catch {}
  if (!failure?.message) return null;
  const at = Date.parse(failure.at);
  return t(`最近一次启动失败${Number.isFinite(at) ? ` ${clock(at)}` : ''}：${failure.message}`,
    `last start failed${Number.isFinite(at) ? ` at ${clock(at)}` : ''}: ${failure.message}`);
}

const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);

function duration(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return t(`${Math.max(0, Math.round(ms / 1000))} 秒`, `${Math.max(0, Math.round(ms / 1000))}s`);
  if (minutes < 60) return t(`${minutes} 分钟`, `${minutes}m`);
  return t(`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`, `${Math.floor(minutes / 60)}h ${minutes % 60}m`);
}

// inspect()'s reasons (daemon/src/lock.mjs), in one line each.
const LOCK_REASONS = () => t({
  'no-lock-file': '没有锁文件',
  'lock-unreadable': '锁文件读不了',
  'lock-not-a-regular-file': '锁路径不是普通文件',
  'record-being-written': '锁正在被写入',
  'record-unreadable': '锁文件内容读不出来',
  'written-on-another-host': '锁是另一个主机名写的',
  'lock-from-an-earlier-boot': '锁是上一次开机留下的',
  'pid-gone': '写锁的进程已经不在了',
  'pid-is-a-thread': '这个编号现在是某个进程里的线程，不是写锁的进程',
  'pid-belongs-to-another-user': '这个 pid 属于别的账号',
  'pid-recycled': '这个 pid 已经被别的进程复用',
  'pid-runs-another-program': '这个 pid 跑的不是 SuperAgent',
  'same-process-same-boot': '写锁的进程还在运行',
  'same-program-this-boot': '这个 pid 上跑着 SuperAgent',
  'alive-without-identity': '这个 pid 还活着，但没法核对它是不是写锁的进程',
}, {
  'no-lock-file': 'no lock file',
  'lock-unreadable': 'the lock cannot be read',
  'lock-not-a-regular-file': 'the lock path is not a regular file',
  'record-being-written': 'the record is being written',
  'record-unreadable': 'the record cannot be read',
  'written-on-another-host': 'another hostname wrote it',
  'lock-from-an-earlier-boot': 'it is from an earlier boot',
  'pid-gone': 'the process that wrote it is gone',
  'pid-is-a-thread': 'the number is now a thread of some process, not the process that wrote it',
  'pid-belongs-to-another-user': 'the pid belongs to another account',
  'pid-recycled': 'the pid now belongs to another process',
  'pid-runs-another-program': 'the pid does not run SuperAgent',
  'same-process-same-boot': 'the process that wrote it is running',
  'same-program-this-boot': 'the pid runs SuperAgent',
  'alive-without-identity': 'the pid is alive, and nothing tells whether it wrote the lock',
});

const lockLine = (lockPath, verdict) => `${t('锁', 'lock')} ${lockPath}：${LOCK_REASONS()[verdict.reason] ?? verdict.reason}`;

const STATES = () => t(
  { online: '运行中', stopped: '已停止', stopping: '停止中', launching: '启动中', errored: '出错了', 'one-launch-status': '启动中', 'waiting restart': '等待重启' },
  { online: 'online', stopped: 'stopped', stopping: 'stopping', launching: 'starting', errored: 'errored', 'one-launch-status': 'starting', 'waiting restart': 'waiting to restart' },
);

export async function statusCommand(options = {}) {
  const context = defaults(options);
  const apps = appsFor(undefined, loadTargets(context.env));
  const processes = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  const deployment = loadInstances(context.env);
  const ims = new Map((deployment?.agents ?? []).map((agent) => [`superagent-${agent.id}`, imList(agent.connectors)]));
  // What each Feishu/Lark instance's owner allowed at setup.
  const consents = new Map((deployment?.agents ?? []).filter((agent) => agent.connectors.includes('lark'))
    .map((agent) => [`superagent-${agent.id}`, consentShown(agent.privacyConsent, { botOnly: agent.larkMessageAccess === 'bot' })]));
  const s = styler(context.stdout, context.env);
  const width = Math.max(...apps.map(({ app }) => app.length));
  for (const spec of apps) {
    const { app } = spec;
    const info = processes.get(app);
    const env = info?.pm2_env ?? {};
    const status = env.status ?? null;
    const isConsole = app === CONSOLE_APP;
    const answer = status !== 'online' ? null
      : isConsole ? await consoleAnswer(context.socketPath) : await daemonAnswer(spec, context);
    const readiness = answer ? answer.ok : status === 'online' ? false : null;

    // What pm2 knows about the process: pid, since when, how often restarted,
    // how the last one ended.
    const facts = [];
    if (info?.pid && status === 'online') facts.push(`pid ${info.pid}`);
    if (env.pm_uptime > 0) facts.push(t(`起于 ${clock(env.pm_uptime)}（${duration(Date.now() - env.pm_uptime)}）`, `up since ${clock(env.pm_uptime)} (${duration(Date.now() - env.pm_uptime)})`));
    if (env.restart_time) facts.push(t(`重启 ${env.restart_time} 次`, `restarted ${env.restart_time}x`));
    if (env.exit_code) facts.push(t(`退出码 ${env.exit_code}`, `exit code ${env.exit_code}`));
    if (ims.get(app)) facts.push(ims.get(app));

    const state = status ? STATES()[status] ?? status : t('未启动', 'not started');
    const dot = readiness ? s.green('●') : status === 'online' ? s.yellow('●') : status === 'errored' ? s.red('●') : s.gray('○');
    const shown = readiness === null ? '-' : readiness ? t('就绪', 'ready') : t('未就绪', 'not ready');
    context.stdout.write(`${`${dot} ${padEnd(app, width)}  ${padEnd(state, t(8, 11))}  ${padEnd(shown, t(6, 9))}  ${s.gray(facts.join('  '))}`.trimEnd()}\n`);

    const detail = [];
    if (isConsole) {
      // Online in pm2 does not mean reachable: the socket file can be gone, or
      // another console can be the one answering on it.
      const answered = answer?.body?.pid;
      if (status === 'online' && !isNamedPipe(context.socketPath) && !fs.existsSync(context.socketPath)) {
        detail.push(t(`socket ${context.socketPath} 不存在`, `socket ${context.socketPath} does not exist`));
      } else if (answered && info?.pid && answered !== info.pid) {
        detail.push(t(`socket 由 pid ${answered} 应答，不是 pm2 的 ${info.pid}`, `socket answered by pid ${answered}, not pm2's ${info.pid}`));
      }
    } else if (readiness) {
      const { router, connectors = {} } = answer.body ?? {};
      const parts = router?.model ? [`model ${router.model}`] : [];
      for (const [name, value] of Object.entries(connectors)) parts.push(`${name} ${value?.state ?? value}`);
      if (parts.length) detail.push(parts.join('  '));
    } else if (['online', 'errored', 'waiting restart', 'launching'].includes(status)) {
      // Not serving: what the lock says, why the last start failed, and the
      // log that has the rest. pm2 shows an instance that keeps failing as
      // "waiting restart" for most of each backoff.
      const dataDir = instanceDataDir(deployment, app);
      if (dataDir) {
        const lockPath = path.join(dataDir, 'daemon.lock');
        detail.push(lockLine(lockPath, inspect(lockPath)));
        const failure = lastStartFailure(dataDir);
        if (failure) detail.push(failure);
      }
      if (env.pm_err_log_path) detail.push(t(`日志 ${env.pm_err_log_path}`, `log ${env.pm_err_log_path}`));
    }
    if (consents.has(app)) detail.push(t(`隐私授权：${consents.get(app)}`, `privacy consent: ${consents.get(app)}`));
    for (const line of detail) context.stdout.write(`  ${' '.repeat(width)}  ${s.gray(line)}\n`);
  }
  const notice = ignoredFieldsNotice(deployment?.ignoredFields, deployment?.manifestPath);
  if (notice) context.stdout.write(`${s.yellow('⚠')} ${notice}\n`);
  const migrated = migratedFieldsNotice(deployment?.migratedFields, deployment?.manifestPath);
  if (migrated) for (const line of migrated.split('\n')) context.stdout.write(`${s.yellow('⚠')} ${line}\n`);
  return 0;
}

// `ovsa lock [instance] [--break]`: what the instance lock says, and the one
// deliberate way to remove it, with the reason in front of whoever runs it.
export async function lockCommand(target, options = {}) {
  const context = defaults(options);
  const deployment = loadInstances(context.env);
  const apps = appsFor(target, loadTargets(context.env)).filter((spec) => spec.app !== CONSOLE_APP);
  if (apps.length !== 1) throw new Error(t('ovsa lock 需要指定一个实例', 'ovsa lock needs one instance'));
  const dataDir = instanceDataDir(deployment, apps[0].app);
  if (!dataDir) throw new Error(t(`配置里找不到 ${apps[0].app}`, `${apps[0].app} is not in the manifest`));
  const lockPath = path.join(dataDir, 'daemon.lock');
  const verdict = options.break ? InstanceLock.breakStale(lockPath) : inspect(lockPath);
  context.stdout.write(`${lockLine(lockPath, verdict)}\n`);
  if (verdict.record) context.stdout.write(`  pid ${verdict.record.pid}  ${verdict.record.startedAt ?? ''}\n`);
  const command = ['ovsa lock', target, '--break'].filter(Boolean).join(' ');
  const next = verdict.state === 'live' ? t('实例在运行，锁不能删', 'an instance holds it; it is not removed')
    : verdict.state === 'free' ? null
      : options.break ? t('已删除', 'removed') : t(`可以删除：${command}`, `safe to remove: ${command}`);
  if (next) context.stdout.write(`  ${next}\n`);
  return 0;
}

export function logsCommand(target, options = {}) {
  const context = defaults(options);
  const [spec] = appsFor(target, loadTargets(context.env));
  const child = spawn(context.pm2Bin, ['logs', spec.app, '--lines', '100'], { stdio: 'inherit', env: context.pm2Env });
  return new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 0)));
}
