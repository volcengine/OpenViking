// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { allowedPm2Environment } from './pm2-platform.mjs';

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

// pm2 control shared by the console (upgrades) and the ov-superagent CLI (start,
// stop, status). Starting an app from the installed release never fetches or
// publishes anything; that is the console's job alone.

const require = createRequire(import.meta.url);
const {
  DAEMON_ENV_FIELDS,
  DAEMON_SECRET_ENV_FIELDS,
  DAEMON_SHELL_ENV_FIELDS,
  loadSecretsFile,
} = require('../../../deployment-config.cjs');
const DAEMON_ENV_FIELD_SET = new Set(DAEMON_ENV_FIELDS);
const PM2_CONTROL_ENV_KEYS = Object.freeze([
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'PM2_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'OV_SUPERAGENT_CONFIG',
  ...DAEMON_ENV_FIELDS,
  ...DAEMON_SHELL_ENV_FIELDS,
  ...DAEMON_SECRET_ENV_FIELDS,
]);

export function cleanPm2ControlEnv(source = process.env) {
  return allowedPm2Environment(source, PM2_CONTROL_ENV_KEYS, { allowEmpty: DAEMON_ENV_FIELD_SET });
}

// Where the installation and its pm2 live: always the console's own.
const CONSOLE_LOCATION_ENV_KEYS = Object.freeze(['HOME', 'USERPROFILE', 'PM2_HOME', 'OV_SUPERAGENT_CONFIG']);

// The environment the console runs pm2 in for one request. `ovsa` sends its
// own control environment, the one it used when it restarted apps itself, so a
// key added to secrets.env since the console started, or exported in the
// caller's shell, reaches the apps. The console's own environment holds
// secrets.env as it was when the console started, and the ecosystem prefers an
// environment value to the file. A request without one (an older `ovsa`) gets
// the console's environment, as before.
export function requestPm2Env(requestEnv = null, own = process.env) {
  const base = cleanPm2ControlEnv(own);
  if (!requestEnv) return base;
  const env = cleanPm2ControlEnv(requestEnv);
  for (const key of CONSOLE_LOCATION_ENV_KEYS) {
    if (typeof base[key] === 'string') env[key] = base[key];
    else delete env[key];
  }
  return env;
}

// The environment for a job the console's own page asked for: nobody sends
// one. The console's holds secrets.env as it was when the console started, and
// the ecosystem prefers an environment value to the file, so a key saved since
// then would be started with its old value. What the file says now replaces it.
export function pagePm2Env(own = process.env) {
  return cleanPm2ControlEnv({ ...own, ...loadSecretsFile(own) });
}

// Why one probe of /ready got no answer, in words: undici reports every
// network failure as a bare `fetch failed` and keeps the reason in `cause`.
export function describeReadyProbeError(error) {
  if (!error) return 'unknown error';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'no answer within 1.5s';
  const code = error.cause?.code ?? error.code;
  if (code === 'ECONNREFUSED') return 'nothing is listening yet (connection refused)';
  if (code) return `${error.message} (${code})`;
  return error.message || String(error);
}

// Polls a daemon's /ready. The daemon opens its HTTP port only at the end of
// startup (OpenViking check, soul and timers, connector preflight, runtime), so
// on a slow OpenViking or a busy machine the port can stay closed for a minute
// or more. The error names the address, the time waited and the last reason;
// `answered` says whether the last probe got any HTTP answer, which tells one that
// is still starting from one that is up and unhealthy.
export async function waitUntilReady(url, fetchImpl, {
  attempts = 90,
  intervalMs = 1000,
  clock = Date.now,
} = {}) {
  const started = clock();
  let lastError;
  let answered = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
      answered = true;
      if (response.ok) return;
      lastError = new Error(`ready endpoint returned ${response.status}`);
    } catch (error) {
      answered = false;
      lastError = error;
    }
    if (attempt + 1 < attempts) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  const waitedSeconds = Math.round((clock() - started) / 1000);
  const reason = describeReadyProbeError(lastError);
  throw Object.assign(
    new Error(`daemon did not become ready: ${reason} (${url}, waited ${waitedSeconds}s, ${attempts} checks)`),
    { code: 'DAEMON_NOT_READY', answered, url, waitedSeconds },
  );
}

export function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

// pm2 delete and stop return only after the app has stopped, and pm2 bounds
// that wait by the app's kill_timeout: a daemon that is still shutting down when
// it runs out is SIGKILLed then. A command timeout of the same length ends the
// wait at the moment pm2 finishes the job, so the caller reports a failure for
// an instance that exited cleanly.
const PM2_DEFAULT_KILL_TIMEOUT_MS = 30_000;
const PM2_STOP_MARGIN_MS = 30_000;
export function pm2StopTimeout(processInfo) {
  const killTimeout = Number(processInfo?.pm2_env?.kill_timeout);
  const base = Number.isFinite(killTimeout) && killTimeout > 0 ? killTimeout : PM2_DEFAULT_KILL_TIMEOUT_MS;
  return base + PM2_STOP_MARGIN_MS;
}

// The release an app is actually running from. pm2 keeps the script path it was
// given; only a path under releases/<version>/ names the code the live process
// loaded, because a path through `current` resolves to whatever the link names
// now.
export function releaseOfProcess(baseDir, processInfo) {
  const execPath = processInfo?.pm2_env?.pm_exec_path;
  if (typeof execPath !== 'string' || execPath === '') return null;
  const relative = path.relative(path.join(baseDir, 'releases'), path.resolve(execPath));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep)[0];
}

// The same release, when the console knows its installation directory through a
// link. pm2 records the script path the ecosystem file gave it, which is the real
// one: on a linked home that names /data00/home/... while the console's own path
// names the same directory without that prefix. Comparing those two strings found
// no release at all, and an upgrade retried after a failed delete then deleted
// and restarted a process that already ran the release being published.
export async function releaseOfRunningProcess(baseDir, processInfo) {
  const literal = releaseOfProcess(baseDir, processInfo);
  if (literal !== null) return literal;
  const canonicalBase = await realpath(path.resolve(baseDir)).catch(() => null);
  return canonicalBase ? releaseOfProcess(canonicalBase, processInfo) : null;
}

// The first pm2 command on a machine spawns its daemon and prints a banner
// ahead of the JSON; the list is the last line.
export function parseJlist(stdout) {
  const line = String(stdout || '').trim().split('\n').reverse().find((text) => text.trim().startsWith('['));
  try {
    return JSON.parse(line);
  } catch {
    throw new Error('pm2 jlist returned invalid JSON');
  }
}

const TRANSITIONAL_PM2_STATES = new Set([
  'launching',
  'one-launch-status',
  'stopping',
  'waiting restart',
]);

function retryablePm2Error(message) {
  const error = new Error(message);
  error.retryablePm2State = true;
  return error;
}

export async function verifyPm2App({
  app,
  release,
  pm2Bin,
  execFileImpl,
  pm2Env,
  commandTimeoutMs = 30_000,
}) {
  const result = await execFileImpl(pm2Bin, ['jlist'], {
    timeout: commandTimeoutMs,
    env: pm2Env || cleanPm2ControlEnv(),
  });
  const processes = parseJlist(result?.stdout);
  const matches = processes.filter((processInfo) => processInfo?.name === app);
  if (matches.length === 0) throw retryablePm2Error(`expected exactly one PM2 app named ${app} (found 0)`);
  if (matches.length !== 1) throw new Error(`expected exactly one PM2 app named ${app} (found ${matches.length})`);
  const [processInfo] = matches;
  if (processInfo.pm2_env?.status !== 'online') {
    const state = processInfo.pm2_env ?? {};
    const details = [
      `status=${state.status ?? 'unknown'}`,
      Number.isInteger(state.exit_code) ? `exit_code=${state.exit_code}` : null,
      Number.isInteger(state.unstable_restarts) ? `unstable_restarts=${state.unstable_restarts}` : null,
      state.pm_err_log_path ? `error_log=${state.pm_err_log_path}` : null,
    ].filter(Boolean).join(', ');
    const message = `${app} is not online (${details})`;
    if (TRANSITIONAL_PM2_STATES.has(state.status)) throw retryablePm2Error(message);
    throw new Error(message);
  }
  const execPath = await realpath(processInfo.pm2_env?.pm_exec_path || '');
  if (!isInside(release, execPath)) {
    throw new Error(`${app} is running outside the current release`);
  }
  return processInfo;
}

// PM2 can answer `start` while a process is still in one-launch-status. A
// one-shot verification made setup report failure even though the same
// process became online moments later. Poll the process identity and status
// before moving on to the HTTP readiness check.
export async function waitUntilOnline(options, {
  attempts = 40,
  intervalMs = 250,
  onlineTimeoutMs = 10_000,
} = {}) {
  const deadline = Date.now() + onlineTimeoutMs;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      return await verifyPm2App({
        ...options,
        commandTimeoutMs: Math.max(1, Math.min(remainingMs, 1_000)),
      });
    } catch (error) {
      lastError = error;
      if (!error?.retryablePm2State) throw error;
    }
    if (attempt + 1 < attempts) {
      const sleepMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  throw lastError;
}

export async function pm2Processes({ pm2Bin, execFileImpl, pm2Env, commandTimeoutMs = 30_000 }) {
  const result = await execFileImpl(pm2Bin, ['jlist'], {
    timeout: commandTimeoutMs,
    env: pm2Env,
  });
  return parseJlist(result?.stdout);
}

// Start one app from a release's ecosystem file, then wait for its /ready.
export async function startApp(spec, { release, configPath, pm2Bin, execFileImpl, fetchImpl, readyOptions, pm2Env }) {
  await execFileImpl(pm2Bin, ['start', configPath, '--only', spec.app, '--update-env'], { timeout: 60_000, env: pm2Env });
  await waitUntilOnline({ app: spec.app, release, pm2Bin, execFileImpl, pm2Env }, readyOptions);
  await waitUntilReady(spec.readyUrl, fetchImpl, readyOptions);
}

export async function resolveRelease(releaseLink) {
  const link = path.resolve(releaseLink);
  const release = await realpath(link);
  const releasesRoot = await realpath(path.join(path.dirname(link), 'releases')).catch((error) => {
    if (error?.code === 'ENOENT') return path.join(path.dirname(link), 'releases');
    throw error;
  });
  if (!isInside(releasesRoot, release)) {
    throw new Error(`current release must resolve inside ${releasesRoot}`);
  }
  return release;
}
