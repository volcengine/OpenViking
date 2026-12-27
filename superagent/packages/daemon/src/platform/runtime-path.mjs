// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { RUNTIME_ALIASES, RUNTIME_IDS } from '../runtime-catalog.mjs';

// Windows services keep the PATH inherited from their supervisor, even after
// an installer broadcasts a new user PATH. Read only those two persisted values.
// Use an absolute system executable, no profile and no interpolated arguments.
async function readWindowsPath() {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return '';
  const shell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); '
    + "[Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))"],
  { windowsHide: true, timeout: 3000, encoding: 'utf8' });
  return stdout;
}

function addedDirectories(value, inherited) {
  const seen = new Set();
  const result = [];
  for (const [source, collect] of [[inherited, false], [value, true]]) {
    for (const entry of source.split(';')) {
      const dir = entry.trim().replace(/^"|"$/g, '');
      // Do not introduce a current-directory search, a network lookup, or an
      // unexpanded environment variable into a long-running service.
      if (!/^[a-z]:[\\/]/i.test(dir) || /[%\r\n"]/u.test(dir)) continue;
      const key = path.win32.normalize(dir).replace(/\\$/, '').toLowerCase();
      if (collect && !seen.has(key)) result.push(dir);
      seen.add(key);
    }
  }
  return result;
}

let snapshot;
let pending;

// Only the daemon and console opt in. Share concurrent requests and bound
// registry reads to the same cadence as the daemon's availability cache.
export async function refreshRuntimePath({ now = Date.now(), read = readWindowsPath, inherited = process.env.PATH } = {}) {
  if (process.platform !== 'win32' || !inherited) return;
  if (pending) return pending;
  if (snapshot && now >= snapshot.at && now - snapshot.at < 30_000) return;
  pending = Promise.resolve().then(read).then(value => {
    snapshot = { at: now, inherited, dirs: addedDirectories(value, inherited) };
  }).catch(() => {
    // A restricted shell must not prevent startup or change PATH precedence.
    snapshot = { at: now, inherited, dirs: [] };
  }).finally(() => { pending = null; });
  return pending;
}

// The daemon can cache a probe between two PATH reads. Its result belongs
// to the snapshot it used, even when a background refresh finishes later.
export function runtimePathUpdatedAt() {
  return snapshot?.at;
}

// The Windows console must check an explicitly configured command before
// offering a newly discovered command of the same name. Keep only bin settings.
export function windowsRuntimeOverrides(env, defaults) {
  if (process.platform !== 'win32') return {};
  const value = key => env[key] ?? defaults[key];
  const config = {};
  for (const id of RUNTIME_IDS) {
    if (id === 'pi') continue;
    const bin = value(`${id.toUpperCase()}_BIN`);
    if (bin) config[`${id}Bin`] = bin;
  }
  config.traexBin ||= value('TRAECLI_BIN');
  config.qoderBin ||= value('QODERCLI_PATH');
  config.qoderSite = value('OV_SUPERAGENT_QODER_SITE');
  config.deerflowPython = value('DEERFLOW_PYTHON');
  return config;
}

export function runtimeDirectories(command, inherited) {
  if (!snapshot || !inherited || !Object.hasOwn(RUNTIME_ALIASES, command.toLowerCase().replace(/\.exe$/, ''))) return [];
  // Child environments prepend tool directories and remove their old
  // occurrences. Never extend a PATH that dropped an inherited directory.
  if (inherited !== snapshot.inherited && !inherited.endsWith(';' + snapshot.inherited)) {
    const entries = new Set(inherited.split(';'));
    if (!snapshot.inherited.split(';').every(dir => entries.has(dir))) return [];
  }
  if (Date.now() - snapshot.at >= 30_000) void refreshRuntimePath();
  return snapshot.dirs;
}
