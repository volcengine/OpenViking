// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { RUNTIME_ALIASES } from '../runtime-catalog.mjs';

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

export function runtimeDirectories(command, inherited) {
  if (!snapshot || !inherited || !Object.hasOwn(RUNTIME_ALIASES, command.toLowerCase().replace(/\.exe$/, ''))) return [];
  // Runtime children can prepend configured tool directories. Respect an
  // explicitly isolated PATH instead of searching the host in that case.
  if (inherited !== snapshot.inherited && !inherited.endsWith(';' + snapshot.inherited)) return [];
  if (Date.now() - snapshot.at >= 30_000) void refreshRuntimePath();
  return snapshot.dirs;
}
