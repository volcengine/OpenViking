// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The platform facade is synchronous and CJS-requireable, so this file asks it
// where home is instead of reading the host OS itself.
const { homeDir } = require('./packages/daemon/src/platform/index.mjs');
// The first is the one the console installs. A retired one is only recognized:
// the manifest of an instance that still names it stays valid for the other
// instances, and starting DSH says which release it needs.
const versions = Object.freeze(require('./dsh-versions.json').map(row => Object.freeze(row)));
function testedDshVersion(version) {
  const row = versions.find(row => row.version === version);
  if (!row) throw new Error(`DSH ${version} is not in this release's tested version list`);
  return row;
}
function assertManagedDshNode(version) {
  testedDshVersion(version);
}
function packageVersion(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version; }
  catch { return null; }
}
function dshInstallRoot(version, env = process.env) {
  testedDshVersion(version);
  // HOME wins over USERPROFILE on every platform; no fallback to the other
  // location, so a differing pair cannot split the configured and found roots.
  const root = path.join(homeDir(env) || os.homedir(), '.ov-superagent', 'runtimes', 'dsh');
  // One release is in the root itself; another has a directory of its own, so
  // that instances on either keep theirs.
  const occupied = fs.existsSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh'));
  return (occupied ? packageVersion(root) === version : !fs.existsSync(path.join(root, version))) ? root : path.join(root, version);
}
function installedDshBin(root, version) {
  const pkgDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  const found = packageVersion(root);
  if (found === null) throw new Error(`Managed DSH ${version} is not installed. Run ovsa setup and select DSH again.`);
  if (found !== version) throw new Error(`Managed DSH version mismatch: expected ${version}, found ${found}`);
  // Fixed entrypoint, never take an executable outside the managed package.
  const bin = path.join(pkgDir, 'lib', 'bin.js');
  if (!fs.existsSync(bin)) throw new Error(`Managed DSH ${version} is incomplete. Run ovsa setup again.`);
  return bin;
}
function managedDshBin(version = versions[0].version, env = process.env) {
  assertManagedDshNode(version);
  return installedDshBin(dshInstallRoot(version, env), version);
}
function dshInvocation(bin, args) {
  // CLI scripts use OVSA's Node on every platform, never a shebang's PATH lookup.
  return /\.[cm]?js$/i.test(bin) ? { command: process.execPath, args: [bin, ...args] } : { command: bin, args };
}
module.exports = { assertManagedDshNode, versions, testedDshVersion, dshInstallRoot, installedDshBin, managedDshBin, dshInvocation };
