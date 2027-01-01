// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Persist the source, never the versioned InstallLocation. A path alone
// (including one left behind by an update) cannot opt a manual pin in.
export const WINDOWS_CODEX_APP = 'codex:windows-app';
const family = 'OpenAI.Codex_2p2nqsd0c76g0';
const layout = /\\WindowsApps\\OpenAI\.Codex_(?:\d+\.){3}\d+_(?:x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i;

export function isCodexAppPath(file) {
  if (process.platform !== 'win32' || typeof file !== 'string') return false;
  const local = file.replaceAll('/', '\\');
  return /^[a-z]:\\/i.test(local) && !/[\x00-\x1f:"<>|?*]/.test(local.slice(2))
    && path.win32.normalize(local) === local && layout.test(local);
}

// A service snapshot must not pin a version via PATH either. Leave every
// unrelated entry (including its quoting and empty separators) untouched.
export function withoutCodexAppPath(value) {
  if (process.platform !== 'win32' || typeof value !== 'string') return value;
  return value.split(';').filter(entry => {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '');
    return !isCodexAppPath(dir + '\\codex.exe');
  }).join(';');
}

// Query only the current user's registered package. Older versions can stay
// on disk while a running app still has them open.
async function readPackage() {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return null;
  const shell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); '
    + "Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.Status -eq 'Ok' } "
    + '| Select-Object PackageFamilyName,PackageFullName,InstallLocation | ConvertTo-Json -Compress'];
  const stdout = await new Promise((resolve, reject) => {
    childProcess.execFile(shell, args, { windowsHide: true, timeout: 4000, encoding: 'utf8' },
      (error, text) => error ? reject(error) : resolve(text));
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function executable(pkg) {
  if (pkg?.PackageFamilyName !== family || typeof pkg.InstallLocation !== 'string'
      || path.win32.basename(pkg.InstallLocation) !== pkg.PackageFullName) return null;
  const file = pkg.InstallLocation + '\\app\\resources\\codex.exe';
  return isCodexAppPath(file) ? file : null;
}

let snapshot;
let pending;

export function cachedCodexApp() {
  const file = snapshot?.file;
  if (file) {
    try { if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file; } catch {}
    snapshot = null;
  }
  return null;
}

// Only explicit desktop selection or setup calls this. Share in-flight
// queries, but never retain a previously registered path after a failed read.
export async function refreshCodexApp({ force = false, env = process.env, read = readPackage } = {}) {
  if (process.platform !== 'win32' || !(env.SystemRoot || env.SYSTEMROOT)) return null;
  if (pending) return pending;
  if (!force) {
    const file = cachedCodexApp(); // Invalidates the snapshot if an update removed the file.
    if (snapshot && Date.now() < snapshot.until) return file;
  }
  pending = Promise.resolve().then(read).then(executable).catch(() => null).then(file => {
    snapshot = { file, until: Date.now() + 30_000 };
    if (cachedCodexApp()) return file;
    snapshot = { file: null, until: Date.now() + 2_000 };
    return null;
  }).finally(() => { pending = null; });
  return pending;
}

// Only a missing registration during a router restart warrants a short wait.
// Do not repeat a denied query or accept a package with the wrong identity.
async function readAtStartup() {
  const pkg = await readPackage();
  if (pkg) return pkg;
  await delay(500);
  return readPackage();
}

export async function codexAppCommand({ force = false } = {}) {
  const file = await refreshCodexApp({ force, read: force ? readAtStartup : readPackage });
  if (!file) throw new Error('Codex Windows app CLI unavailable. Check the current user’s Codex installation or configure CODEX_BIN.');
  return file;
}

function removedExecutable(file, cwd) {
  try {
    return fs.statSync(cwd).isDirectory() && !fs.lstatSync(file, { throwIfNoEntry: false });
  } catch { return false; }
}

// Node reports a failed CreateProcess asynchronously, with no pid. Only in
// that case wait for its error before wiring up a protocol or sending input.
export function codexAppReplacement(child, file, cwd) {
  if (!(child instanceof childProcess.ChildProcess) || child.pid != null || child.spawnfile !== file) return null;
  return once(child, 'spawn').then(() => null, async error => {
    if (child.pid != null || !(error.errno < 0) || child.exitCode !== error.errno
      || error.code !== 'ENOENT' || error.path !== file || error.syscall !== 'spawn ' + file
      || child.stdout?.bytesRead || child.stderr?.bytesRead
      || !isCodexAppPath(file) || !removedExecutable(file, cwd)) throw error;
    const next = await refreshCodexApp({ force: true });
    if (!next || next === file || !removedExecutable(file, cwd)) throw error;
    return next;
  });
}
