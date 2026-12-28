// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { RUNTIME_ALIASES, RUNTIME_IDS } from '../runtime-catalog.mjs';

// Windows services keep the PATH inherited from their supervisor, even after
// an installer broadcasts a new user PATH. Read only those two persisted values.
// Use an absolute system executable, no profile and no interpolated arguments.
async function readUnicodePath() {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return '';
  const shell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); '
    + "[Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))"],
  { windowsHide: true, timeout: 3000, encoding: 'utf8' });
  return stdout;
}

// Query only Path, using an absolute executable. reg.exe's redirected output
// can be in a legacy code page. Never guess that encoding or accept a lossy
// substitution. Unicode data and unusual formats take the existing UTF-8 path.
const queryFile = promisify(execFile);
function pathValue(raw, env) {
  const text = raw.toString('latin1');
  if (/[^\t\r\n\x20-\x7e]|\?/.test(text)) throw new Error('ambiguous registry output');
  const rows = text.split(/\r?\n/).filter(line => line.trim());
  const m = rows.length === 2 && /^[ \t]+Path[ \t]+(REG_(?:EXPAND_)?SZ)[ \t]+(.+)$/i.exec(rows[1]);
  if (!m) throw new Error('unexpected registry format');
  if (m[1].toUpperCase() === 'REG_SZ') return m[2];
  return m[2].replace(/%([^%]+)%/g, (token, name) => {
    // Windows leaves an undefined placeholder intact. addedDirectories
    // excludes that entry only. Service accounts may inherit fewer variables.
    return typeof env[name] === 'string' ? env[name] : token;
  });
}

export async function readWindowsPath({ run = queryFile, fallback = readUnicodePath, env = process.env } = {}) {
  const root = env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return '';
  const reg = path.win32.join(root, 'System32', 'reg.exe');
  const read = async key => {
    const { stdout } = await run(reg, ['query', key, '/v', 'Path'], {
      windowsHide: true, timeout: 1200, encoding: 'buffer',
    });
    return pathValue(stdout, env);
  };
  try {
    return (await Promise.all([
      read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
      read('HKCU\\Environment'),
    ])).join(';');
  } catch {
    return fallback();
  }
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
// background registry reads. Explicit console checks request a fresh snapshot.
export async function refreshRuntimePath({ now = Date.now(), read = readWindowsPath, inherited = process.env.PATH, force = false } = {}) {
  if (process.platform !== 'win32') return;
  if (pending) return pending;
  if (!force && snapshot && snapshot.inherited === inherited && now >= snapshot.at && now - snapshot.at < 30_000) return;
  // DSH strips empty segments when prepending Node. A PATH containing only
  // separators must still be unable to inherit extra search directories.
  const required = (inherited || '').split(';').filter(Boolean);
  pending = Promise.resolve().then(() => required.length ? read() : '')
    .then(value => value ? addedDirectories(value, inherited) : [])
    .catch(() => []) // Discard previous additions if Windows denies the read.
    .then(dirs => {
      snapshot = { at: now, inherited, required, dirs, revision: (snapshot?.revision ?? 0) + 1 };
      pending = null;
    });
  return pending;
}

// Forced checks can complete in the same millisecond as a cached probe.
export function runtimePathRevision() {
  return snapshot?.revision;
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
  if (!snapshot?.required.length || !inherited || !Object.hasOwn(RUNTIME_ALIASES, command.toLowerCase().replace(/\.exe$/, ''))) return [];
  // Child environments prepend tool directories and remove their old
  // occurrences. Never extend a PATH that dropped an inherited directory.
  if (inherited !== snapshot.inherited && !inherited.endsWith(';' + snapshot.inherited)) {
    const entries = new Set(inherited.split(';'));
    if (!snapshot.required.every(dir => entries.has(dir))) return [];
  }
  if (Date.now() - snapshot.at >= 30_000) void refreshRuntimePath();
  return snapshot.dirs;
}
