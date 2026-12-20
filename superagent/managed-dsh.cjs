// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The platform facade is synchronous and CJS-requireable, so this file asks it
// where home is instead of reading the host OS itself.
const { homeDir } = require('./packages/daemon/src/platform/index.mjs');
const versions = Object.freeze(require('./dsh-versions.json').map(row => Object.freeze(row)));
function testedDshVersion(version) {
  const row = versions.find(row => row.version === version);
  if (!row) throw new Error(`DSH ${version} is not in this release's tested version list`);
  return row;
}
function assertManagedDshNode(version) {
  testedDshVersion(version);
}
function dshInstallRoot(version, env = process.env) {
  testedDshVersion(version);
  // HOME wins over USERPROFILE on every platform; no fallback to the other
  // location, so a differing pair cannot split the configured and found roots.
  return path.join(homeDir(env) || os.homedir(), '.ov-superagent', 'runtimes', 'dsh');
}
function installedDshBin(root, version) {
  const pkgDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); }
  catch { throw new Error(`Managed DSH ${version} is not installed. Run ovsa setup and select DSH again.`); }
  if (pkg.version !== version) throw new Error(`Managed DSH version mismatch: expected ${version}, found ${pkg.version}`);
  // Fixed entrypoint, never take an executable outside the managed package.
  const bin = path.join(pkgDir, 'lib', 'bin.js');
  if (!fs.existsSync(bin)) throw new Error(`Managed DSH ${version} is incomplete. Run ovsa setup again.`);
  return bin;
}
function managedDshBin(version = versions[0].version, env = process.env) {
  assertManagedDshNode(version);
  const root = dshInstallRoot(version, env);
  // Old installs remain readable until setup prepares the fixed directory. A
  // fixed directory that holds another version is as unusable as a missing
  // one: check the versioned layout before reporting the mismatch, so an
  // upgrade does not strand the versioned install beside a stale fixed one.
  const current = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  if (fs.existsSync(current)) {
    try {
      return installedDshBin(root, version);
    } catch (error) {
      const versioned = path.join(root, version);
      if (!fs.existsSync(path.join(versioned, 'node_modules'))) throw error;
      return installedDshBin(versioned, version);
    }
  }
  return installedDshBin(path.join(root, version), version);
}
function dshInvocation(bin, args) {
  // CLI scripts use OVSA's Node on every platform, never a shebang's PATH lookup.
  return /\.[cm]?js$/i.test(bin) ? { command: process.execPath, args: [bin, ...args] } : { command: bin, args };
}
module.exports = { assertManagedDshNode, versions, testedDshVersion, dshInstallRoot, installedDshBin, managedDshBin, dshInvocation };
