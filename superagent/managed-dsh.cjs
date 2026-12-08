// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The platform facade is synchronous and CJS-requireable, so this file asks it
// where home is instead of reading the host OS itself.
const { homeDir, legacyRuntimeHomeDir } = require('./packages/daemon/src/platform/index.mjs');
const versions = Object.freeze(require('./dsh-versions.json').map(row => Object.freeze(row)));
function testedDshVersion(version) {
  const row = versions.find(row => row.version === version);
  if (!row) throw new Error(`DSH ${version} is not in this release's tested version list`);
  return row;
}
function assertManagedDshNode(version, node = process.versions.node) {
  testedDshVersion(version);
  if (version !== '0.2.3-alpha.4') return;
  const [major, minor, patch] = node.split('.').map(Number);
  const supported = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) || major > 26;
  if (!supported) throw new Error(`DSH ${version} requires Node ^24.22.3 || >=26.13.1; OVSA runs ${node}. Upgrade OVSA or use a supported Node before selecting this version.`);
}
function dshInstallRoot(version, env = process.env) {
  testedDshVersion(version);
  const root = home => path.join(home || os.homedir(), '.ov-superagent', 'runtimes', 'dsh', version);
  const current = root(homeDir(env));
  const previous = root(legacyRuntimeHomeDir(env));
  // Reuse an existing old-location install without moving or deleting it.
  return !fs.existsSync(current) && fs.existsSync(previous) ? previous : current;
}
function installedDshBin(root, version) {
  const pkgDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); }
  catch { throw new Error(`Managed DSH ${version} is not installed. Run ovsa setup and select the DSH version again.`); }
  if (pkg.version !== version) throw new Error(`Managed DSH version mismatch: expected ${version}, found ${pkg.version}`);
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
