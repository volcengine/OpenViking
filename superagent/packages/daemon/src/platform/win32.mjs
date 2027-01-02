// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import { runtimeDirectories } from './runtime-path.mjs';
import { spawn as nodeSpawn, execFile as nodeExecFile, execFileSync } from 'node:child_process';

// Object spreads can retain Windows' inherited `Path` beside an explicit
// `PATH` override. Node otherwise chooses one duplicate lexicographically.
// Use the explicit uppercase override consistently for lookup and the child.
export function normalizeEnvironment(env = process.env) {
  env ??= process.env;
  const result = { ...env };
  for (const name of ['PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'APPDATA', 'LOCALAPPDATA']) {
    const keys = Object.keys(env).filter(key => key.toUpperCase() === name);
    if (!keys.length) continue;
    const value = env[name] ?? env[keys[0]];
    for (const key of keys) delete result[key];
    result[name] = value;
  }
  return result;
}

function lookupPlan(command, env) {
  const paths = path.win32;
  const extensions = !paths.extname(command)
    ? [...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean), ''] : [''];
  const directories = paths.isAbsolute(command) || command.includes(paths.sep) || command.includes('/')
    ? [''] : String(env.PATH || '').split(';').filter(Boolean);
  if (paths.basename(command) === command) directories.push(...runtimeDirectories(command, env.PATH));
  return { directories: directories.map(dir => dir.replace(/^"|"$/g, '')), extensions };
}

function firstFile(command, { directories, extensions }, index) {
  for (const directory of directories) {
    const matches = index?.get(directory);
    if (matches?.size === 0) continue;
    for (const extension of extensions) {
      const name = command + extension;
      if (matches && !matches.has(name.toLowerCase())) continue;
      const candidate = path.win32.join(directory, name);
      try {
        // A matching directory entry may itself be a directory or a broken link.
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

export function findExecutable(command, env = process.env) {
  return firstFile(command, lookupPlan(command, normalizeEnvironment(env)));
}

// Do not enumerate UNC, device or relative paths. A missing index means the
// original ordered file checks are required, not that the directory is empty.
async function selectedNames(directory, wanted) {
  if (!/^[a-z]:[\\/]/i.test(directory)) return null;
  const matches = new Set();
  try {
    const dir = await fs.promises.opendir(directory, { bufferSize: 256 });
    let count = 0;
    for await (const entry of dir) {
      if (++count > 8192) return null;
      const name = entry.name.toLowerCase();
      if (wanted.has(name)) matches.add(name);
    }
    return matches;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? new Set() : null;
  }
}

export const supportsBatchLookup = true;

// Build a lookup for this scan only. With few candidates it is cheaper to
// check the paths in launch order than to enumerate a large directory.
export async function prepareExecutableLookup(commands, source = process.env) {
  const env = normalizeEnvironment(source);
  const plans = new Map();
  const groups = new Map();
  const wanted = new Set();
  for (const command of commands) {
    const plan = lookupPlan(command, env);
    // Short names, device syntax and unusual suffixes may not appear literally
    // in directory listings. Resolve those with the standard lookup.
    if (!/^[a-z0-9_+-][a-z0-9_+.-]*$/i.test(command) || command.endsWith('.')
        || plan.extensions.some(ext => ext && !/^\.[a-z0-9_+-]+$/i.test(ext))) continue;
    plans.set(command, plan);
    for (const ext of plan.extensions) wanted.add((command + ext).toLowerCase());
    for (const directory of plan.directories) {
      if (!groups.has(directory)) groups.set(directory, new Set());
      groups.get(directory).add(command);
    }
  }
  const index = new Map();
  const pending = groups.entries();
  async function readDirectories() {
    for (const [directory, names] of pending) {
      // Count commands, not PATHEXT variants of the same command.
      if (names.size > 2) index.set(directory, await selectedNames(directory, wanted));
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, groups.size) }, readDirectories));
  return command => plans.has(command)
    ? firstFile(command, plans.get(command), index)
    : findExecutable(command, env);
}

// Recognize the Node invocation in npm's generated shim, including extensionless
// JavaScript entrypoints. Do not interpret arbitrary batch scripts or select the
// earlier node.exe existence check as the application entrypoint.
function npmShimEntrypoint(shim) {
  const match = shim.match(/"(?:%_prog%|%dp0%[\\/]node\.exe|node(?:\.exe)?)"\s+"%dp0%[\\/]([^"\r\n]+)"\s+%\*/i);
  return match?.[1] ?? null;
}

// An OpenViking SuperAgent release ships bin\pm2.cmd, so `pm2` typed in a terminal uses that
// release's own pm2 and Node. It is our file, with a known layout: launch the
// entrypoint it wraps instead of reading it as an npm shim, and never pass the
// arguments to cmd.exe.
function releaseShimInvocation(resolved, args) {
  if (path.win32.basename(resolved).toLowerCase() !== 'pm2.cmd') return null;
  const release = path.dirname(path.dirname(resolved));
  const entrypoint = path.join(release, 'node_modules', 'pm2', 'bin', 'pm2');
  if (!fs.existsSync(entrypoint)) return null;
  const node = [path.join(release, 'runtime', 'node.exe'), path.join(release, 'node', 'bin', 'node.exe')]
    .find(candidate => fs.existsSync(candidate)) || process.execPath;
  return { command: node, args: [entrypoint, ...args] };
}

// DeepSeek Harness Desktop installs its CLI as an Electron launcher:
//   "%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
// It is not an npm shim, but the layout is fixed and both files it names exist
// next to the shim. Launch them directly with ELECTRON_RUN_AS_NODE, so model and
// user arguments still never pass through cmd.exe.
function desktopCliInvocation(resolved, args) {
  let shim;
  try { shim = fs.readFileSync(resolved, 'utf8'); } catch { return null; }
  if (!shim.includes('--expose-internals')) return null;
  const match = shim.match(/"([^"\r\n]*%~dp0[^"\r\n]*DeepSeek Harness\.exe)"\s+--expose-internals\s+"([^"\r\n]*%~dp0[^"\r\n]*app\.asar[\\/]dsh[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]cli\.js)"/i);
  if (!match) return null;
  const absolute = (token) => path.resolve(path.dirname(resolved), token.replace(/^%~dp0/i, ''));
  const executable = absolute(match[1]);
  const entrypoint = absolute(match[2]);
  // The entrypoint lives inside app.asar, which is a file on disk: Electron
  // mounts it, so only the executable can be checked with fs here.
  if (!fs.existsSync(executable)) return null;
  return { command: executable, args: ['--expose-internals', entrypoint, ...args], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

// Run npm's Node entrypoint directly. Never interpolate model/user arguments
// into cmd.exe: its expansion rules differ from CreateProcess argument quoting.
export function executableInvocation(command, args, { env = process.env } = {}) {
  const resolved = findExecutable(command, env) || command;
  if (/\.(?:cmd|bat)$/i.test(resolved)) {
    const release = releaseShimInvocation(resolved, args);
    if (release) return release;
    const desktop = desktopCliInvocation(resolved, args);
    if (desktop) return desktop;
    const shim = fs.readFileSync(resolved, 'utf8');
    const relativeEntrypoint = npmShimEntrypoint(shim);
    if (!relativeEntrypoint) throw new Error(`Unsupported Windows command shim: ${resolved}. Configure the native .exe or Node entrypoint.`);
    const entrypoint = path.resolve(path.dirname(resolved), relativeEntrypoint.replaceAll('\\', path.sep));
    if (!fs.statSync(entrypoint).isFile()) throw new Error(`Missing npm entrypoint: ${entrypoint}`);
    return { command: process.execPath, args: [entrypoint, ...args] };
  }
  if (/\.[cm]?js$/i.test(resolved) || /[\\/]node_modules[\\/]pm2[\\/]bin[\\/]pm2$/i.test(resolved)) {
    return { command: process.execPath, args: [resolved, ...args] };
  }
  const extension = path.win32.extname(resolved).toLowerCase();
  if (extension && !['.exe', '.com'].includes(extension)) {
    throw new Error(`Unsupported Windows executable entrypoint: ${resolved}. Invoke scripts through an explicit interpreter (for example pwsh.exe -File script.ps1).`);
  }
  return { command: resolved, args };
}

export function spawn(command, args = [], options = {}) {
  if (!Array.isArray(args)) { options = args ?? {}; args = []; }
  const invocation = executableInvocation(command, args, { env: options?.env });
  const env = invocation.env ? { ...(options?.env ?? process.env), ...invocation.env } : options?.env;
  return nodeSpawn(invocation.command, invocation.args, { windowsHide: true, ...options, env: normalizeEnvironment(env) });
}

export function execFile(command, args, options, callback) {
  if (typeof args === 'function') { callback = args; args = []; options = {}; }
  else if (!Array.isArray(args)) { callback = typeof options === 'function' ? options : callback; options = args ?? options ?? {}; args = []; }
  if (typeof options === 'function') { callback = options; options = {}; }
  const invocation = executableInvocation(command, args, { env: options?.env });
  const env = invocation.env ? { ...(options?.env ?? process.env), ...invocation.env } : options?.env;
  return nodeExecFile(invocation.command, invocation.args, { windowsHide: true, ...options, env: normalizeEnvironment(env) }, callback);
}

// Random for each daemon process: only the returned endpoint is passed to clients.
// This reduces guessing/squatting; Node does not expose pipe-owner verification.
const pipeNonce = randomBytes(24).toString('hex');

// Who is running, as the OS sees it. Two Windows accounts on one machine then
// derive different pipe names for the same install path, so one account can never
// attach to the other's endpoint by knowing where it is installed.
function accountIdentity() {
  const name = typeof os.userInfo === 'function'
    ? (() => { try { return os.userInfo().username; } catch { return ''; } })()
    : '';
  return name || process.env.USERNAME || process.env.USER || '';
}

// `shared` names the endpoint from the install directory and the account, so a
// client and the process serving it can agree on it without passing the name (the
// console outlives any one CLI call). A same-named pipe already bound by another
// process makes listen fail instead of being reused. The name is per-account, but
// it does not by itself prove who answers, so an upgrade request also carries the
// per-install token the console writes (targets.mjs, server.mjs).
export function localSocketPath(directory, name = 'actions', { shared = false } = {}) {
  const identity = path.win32.resolve(directory).toLowerCase()
    + `\0${shared ? `user:${accountIdentity()}` : os.homedir()}`;
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `\\\\.\\pipe\\superagent-${name}-${digest}${shared ? '' : `-${pipeNonce}`}`;
}

export function isNamedPipe(value) {
  return typeof value === 'string' && value.startsWith('\\\\.\\pipe\\');
}

execFile[promisify.custom] = (command, args, options = {}) => {
  if (!Array.isArray(args)) { options = args ?? options; args = []; }
  const invocation = executableInvocation(command, args, { env: options?.env });
  const env = invocation.env ? { ...(options?.env ?? process.env), ...invocation.env } : options?.env;
  return promisify(nodeExecFile)(invocation.command, invocation.args, { windowsHide: true, ...options, env: normalizeEnvironment(env) });
};

export const spawnDetached = false;
export const processOptions = Object.freeze({ windowsHide: true });
export function localtimeZone() { return null; }
export function homeDir(env = process.env) { return env.HOME || env.USERPROFILE; }
export function binName(name) { return name + '.exe'; }
export function expandHome(value, home) { return value === '~' ? home : /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value; }
export function linkConfig(from, to) {
  if (fs.statSync(from).isDirectory()) fs.symlinkSync(path.resolve(from), to, 'junction');
  else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
}
export function isRetryableFileReplace(error, codes) {
  return typeof error?.code === 'string' && Array.isArray(codes) && codes.includes(error.code);
}
export function onShutdown(handler) {
  process.on('message', message => {
    if (message === 'shutdown') void handler('shutdown').then(() => {
      if (process.connected) process.disconnect();
    });
  });
}
// Signal 0 tests for a running process on every host: Windows returns ESRCH for a
// pid that is not one. Anything else (EPERM on a live process we may not inspect)
// counts as alive, so an inconclusive check keeps the taskkill path.
function hasLivePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

export function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  // taskkill needs a live pid. For one that is already gone (a child that exited
  // before the caller noticed, or a fake fixture) it reports the failure one
  // spawn later, and the handle fallback then lands after the caller's
  // escalation window: an escalation that times out faster than that spawn sends
  // SIGKILL without ever sending SIGTERM. There is no tree left to walk, so
  // signal the handle in this tick instead of through a process that cannot act.
  if (!hasLivePid(child.pid)) {
    try { child.kill(signal); } catch {}
    return;
  }
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  killer.on('error', () => { try { child.kill(signal); } catch {} });
  // taskkill also exits non-zero when it refuses a pid that still exists (access
  // denied, or the process went away while it started); fall back to the handle
  // so callers still observe an exit. This reaches the direct child only, which
  // is all a pid that taskkill refused can be expected to leave behind.
  killer.once('exit', (code) => { if (code !== 0) { try { child.kill(signal); } catch {} } });
  killer.unref();
}
export function assertPrivateDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Temporary directory must be a directory: ${directory}`);
  // No POSIX mode-bit assertion here. The user must provision a private directory.
}
export function preparePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory);
  return directory;
}
export function urlOpenCommand() { return 'explorer.exe'; }

export const maxCommandLineLength = 32767;
export const supportsPosixSignals = false;
export const supportsFileModes = false;
export const supportsFileReplaceRetry = true;
export const supportsShellScripts = false;
export const pathDelimiter = ';';
// No service manager to register with: `ovsa autostart` writes the user's own
// Startup folder instead, which needs no elevation.
export const loginService = 'startupFolder';
export const systemEnvironmentKeys = Object.freeze(['USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME']);
export const hostPlatformId = `win32-${process.arch}`;
export const environmentCaseSensitive = false;
// A junction is what the PowerShell installer writes and needs no privilege
// to create, unlike a directory symlink.
export const directoryLinkType = 'junction';

// Native command tool used by the managed Pi runtime.
export const codingShell = 'powershell';

// When a pid started and what it runs (CreationDate, UTC), or nothing for a
// pid that does not exist.
export function describeProcess(pid) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; `
      + 'if ($p) { "{0}|{1}" -f $p.CreationDate.ToUniversalTime().ToString("o"), $p.CommandLine }'],
    { encoding: 'utf8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return { state: 'gone' };
    const split = out.indexOf('|');
    return {
      state: 'running',
      startMs: Date.parse(out.slice(0, split)) || null,
      cmdline: out.slice(split + 1).split(/\s+/).filter(Boolean),
    };
  } catch {
    return { state: 'unreadable' };
  }
}
