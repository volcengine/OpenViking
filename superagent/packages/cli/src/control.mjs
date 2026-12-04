// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { pm2Bin as platformPm2Bin } from '../../updater/src/pm2-platform.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { homeDir, isWindows } from '../../daemon/src/platform/index.mjs';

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
  diagnoseStoppedApp,
  isInside,
  pm2Processes,
  resolveRelease,
  startApp,
  verifyPm2App,
  waitUntilReady,
} from '../../updater/src/pm2.mjs';
import { SHARED_WEB, defaultReleaseLink, defaultUpdaterEndpoint, loadTargets } from '../../updater/src/targets.mjs';
import { ignoredFieldsNotice, imList, loadInstances } from './instances.mjs';
import { manifestPath, superagentCommand } from './manifest.mjs';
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
const UPDATER_APP = 'superagent-updater';
// This command's own release (or source checkout); bin/pm2 runs its pinned pm2.
const RELEASE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// The target name `status` and the file commands take for an app.
function appTarget(app) {
  if (app === 'superagent-web') return 'web';
  if (app === UPDATER_APP) return 'updater';
  return app.replace(/^superagent-/, '');
}

// A failed start names the cause from the app's error log, not only pm2's
// status and exit code: an occupied port says which port and how to find the
// process holding it, a rejected setting prints the setting, and anything else
// keeps the process's own words. `error.diagnosis` comes from the updater.
export function failureReport(app, error, env = process.env) {
  const diagnosis = error?.diagnosis;
  const reason = String(error?.message ?? error);
  if (!diagnosis) return `${app}: ${reason}`;
  const cli = superagentCommand(env);
  const target = appTarget(app);
  const logs = t(`  看日志：${cli} logs ${target}`, `  Logs: ${cli} logs ${target}`);
  const restart = t(`  修好后：${cli} restart ${target}`, `  Then: ${cli} restart ${target}`);
  const detail = diagnosis.detail ? `  ${diagnosis.detail}` : null;
  const port = Number.isInteger(diagnosis.port) ? diagnosis.port : null;
  switch (diagnosis.kind) {
    case 'port_in_use': {
      const holder = port === null
        ? null
        : isWindows
          ? `netstat -ano | findstr :${port}`
          : t(`ss -ltnp 'sport = :${port}'（macOS 用 lsof -nP -iTCP:${port} -sTCP:LISTEN）`,
            `ss -ltnp 'sport = :${port}' (macOS: lsof -nP -iTCP:${port} -sTCP:LISTEN)`);
      return [
        port === null
          ? t(`${app} 没有起来：端口被占用`, `${app} did not start: a port it needs is in use`)
          : t(`${app} 没有起来：${port} 端口被占用`, `${app} did not start: port ${port} is already in use`),
        holder ? t(`  看谁占着：${holder}`, `  Held by: ${holder}`) : null,
        restart,
      ].filter(Boolean).join('\n');
    }
    case 'invalid_configuration':
      return [
        t(`${app} 没有起来：配置不合法`, `${app} did not start: its configuration was rejected`),
        detail,
        logs,
      ].filter(Boolean).join('\n');
    case 'incomplete_install':
      return [
        t(`${app} 没有起来：安装目录里缺文件`, `${app} did not start: files are missing from the installation`),
        detail,
        t(`  重新安装：curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh`,
          `  Reinstall: curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh`),
        logs,
      ].filter(Boolean).join('\n');
    case 'permission':
      return [
        t(`${app} 没有起来：没有权限读它需要的文件`, `${app} did not start: permission denied`),
        detail,
        logs,
      ].filter(Boolean).join('\n');
    case 'crashed':
      return [
        t(`${app} 没有起来：进程启动时就退出了`, `${app} did not start: the process exited while starting`),
        detail,
        logs,
      ].filter(Boolean).join('\n');
    case 'start_failed': {
      const said = diagnosis.detail || reason;
      return [t(`${app} 没有起来：${said}`, `${app} did not start: ${said}`), logs].join('\n');
    }
    default:
      return `${app}: ${reason}`;
  }
}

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
  const record = (app, error) => failures.push({ app, error });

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
      // The readiness error says nothing when the process is not even online:
      // ask the error log why, so an occupied port is not reported as "not
      // ready".
      if (error && typeof error === 'object') {
        error.diagnosis ??= await diagnoseStoppedApp(spec.app, context).catch(() => null);
      }
      record(spec.app, error);
    }
  }

  for (const line of consentLines(apps, context.env)) context.stdout.write(`${s.yellow('⚠')} ${line}\n`);
  if (failures.length === 0) return 0;
  for (const { app, error } of failures) context.stderr.write(`${failureReport(app, error, context.env)}\n`);
  return 1;
}

export async function restartCommand(target, options) {
  const context = defaults(options);
  const apps = appsFor(target, loadTargets(context.env));
  Object.assign(context, await installedRelease(context.releaseLink));
  const running = new Map((await pm2Processes(context)).map((processInfo) => [processInfo?.name, processInfo]));
  for (const spec of apps) {
    try {
      await step(context, t(`重启 ${spec.app}`, `Restarting ${spec.app}`), t(`${spec.app} 已就绪`, `${spec.app} is ready`), async () => {
        if (running.has(spec.app)) {
          await context.execFileImpl(context.pm2Bin, ['delete', spec.app], { timeout: pm2StopTimeout(running.get(spec.app)), env: appControlEnv(spec.app, context.pm2Env) });
        }
        await startOne(spec, context);
      });
    } catch (error) {
      // The diagnosis is already on the error when pm2 says the app is not
      // online; a readiness failure of an online app keeps its own message.
      throw new Error(failureReport(spec.app, error, context.env));
    }
  }
  await context.execFileImpl(context.pm2Bin, ['save'], { timeout: 30_000, env: context.pm2Env });
  return 0;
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
