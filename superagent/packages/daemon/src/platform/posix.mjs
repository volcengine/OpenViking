// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
export { spawn, execFile } from 'node:child_process';
export const spawnDetached = true;
export const processOptions = Object.freeze({});
export function normalizeEnvironment(env = process.env) { return env; }
export function executableInvocation(command, args) { return { command, args }; }
export function isNamedPipe() { return false; }
export function localSocketPath(directory, name = 'actions') { return path.posix.join(directory, `${name}.sock`); }
export function homeDir(env = process.env) { return env.HOME; }
export function binName(name) { return name; }
export function expandHome(value, home) { return value === '~' ? home : value.replace(/^~(?=\/)/, home); }
export function linkConfig(from, to) { try { fs.symlinkSync(from, to); } catch { /* raced or unsupported: skip */ } }
export function isRetryableFileReplace() { return false; }
export function onShutdown() {}
export const supportsBatchLookup = false;
export async function prepareExecutableLookup(commands, env = process.env) {
  return command => findExecutable(command, env);
}
export function findExecutable(command, env = process.env) {
  for (const directory of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

export function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  {
    try {
      // The group may outlive its leader, so always signal by the original pgid
      // even after the leader exited — otherwise grandchildren leak.
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  if (child.exitCode !== null) return;
  try { child.kill(signal); } catch {}
}

export function assertPrivateDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()
    || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
    throw new Error(`Temporary directory must be a directory owned by the daemon user: ${directory}`);
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`Temporary directory must have mode 0700; use a private OV_SUPERAGENT_TEMP_DIR: ${directory}`);
  }
}

export function preparePrivateDirectory(directory) {
  // Do not chmod shared paths such as /tmp, or follow a supplied symlink.
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory);
  return directory;
}
export function urlOpenCommand(env = process.env) {
  if (process.platform === 'darwin') return 'open';
  if (process.platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) return 'xdg-open';
  return null;
}

// No adapter-defined argv bound; native execve limits still apply.
export const maxCommandLineLength = null;
export const supportsPosixSignals = true;
export const supportsFileModes = true;
export const supportsFileReplaceRetry = false;
export const supportsShellScripts = true;
export const pathDelimiter = ':';
export const loginService = process.platform === 'darwin' ? 'launchd' : 'systemd';
export const systemEnvironmentKeys = Object.freeze([]);
export const hostPlatformId = `${process.platform}-${process.arch}`;
export const environmentCaseSensitive = true;
// The `type` fs.symlink takes for a link to a directory. POSIX ignores it.
export const directoryLinkType = 'dir';

// Native command tool used by the managed Pi runtime.
export const codingShell = 'bash';

// When a pid started and what it runs, where there is no /proc to read it from
// (macOS). lstart is local time ("Thu Dec 10 17:12:00 2026"); ps prints nothing
// and exits 1 for a pid it does not find.
export function describeProcess(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' },
    });
    const match = /^(\w{3} \w{3} +\d+ [\d:]{8} \d{4}) +(.*)$/s.exec(out.trim());
    return match ? { state: 'running', startMs: Date.parse(match[1]) || null, cmdline: match[2].split(/\s+/) } : { state: 'unreadable' };
  } catch (error) {
    return error.status === 1 && !String(error.stdout ?? '').trim() ? { state: 'gone' } : { state: 'unreadable' };
  }
}

// A copied /etc/localtime has no name. Match the complete TZif rules, not
// today's offset. Keep one result and retry misses even if an in-place
// zoneinfo update didn't change the root directory's timestamps.
const LOCALTIME_MISS_MS = 1000;
let lastLocaltime;
export function localtimeZone() {
  const cached = lastLocaltime;
  lastLocaltime = undefined;
  try {
    const root = fs.realpathSync('/usr/share/zoneinfo') + '/';
    const target = fs.realpathSync('/etc/localtime');
    if (target.startsWith(root)) return target.slice(root.length);
    const data = fs.readFileSync('/etc/localtime');
    if (data.toString('ascii', 0, 4) !== 'TZif') return null;
    const { dev, ino, mtimeMs, ctimeMs } = fs.statSync(root);
    const version = [dev, ino, mtimeMs, ctimeMs].join(':');
    const matches = zone => {
      try {
        return data.equals(fs.readFileSync(root + zone));
      } catch { return false; } // ICU and the installed zoneinfo may differ.
    };
    if (cached?.root === root && cached.target === target && cached.version === version && cached.data.equals(data)
      && (cached.zone ? matches(cached.zone) : performance.now() < cached.retryAt)) {
      lastLocaltime = cached;
      return cached.zone;
    }
    // supportedValuesOf omits UTC and the fixed offsets under Etc.
    const zones = ['Etc/UTC', ...Intl.supportedValuesOf('timeZone')];
    if (fs.existsSync(root + 'Etc')) {
      for (const name of fs.readdirSync(root + 'Etc')) zones.push('Etc/' + name);
    }
    const zone = zones.find(matches) ?? null;
    // Do not retain an arbitrarily large unrecognized file.
    if (data.length <= 64 * 1024) {
      lastLocaltime = { root, target, version, data, zone, retryAt: performance.now() + LOCALTIME_MISS_MS };
    }
    return zone;
  } catch { return null; } // Missing or unreadable system zone.
}
