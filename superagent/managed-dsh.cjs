// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const versions = Object.freeze(require('./dsh-versions.json').map(row => Object.freeze(row)));
function testedDshVersion(version) {
  const row = versions.find(row => row.version === version);
  if (!row) throw new Error(`DSH ${version} is not in this release's tested version list`);
  return row;
}
function dshInstallRoot(version, env = process.env) {
  testedDshVersion(version);
  const home = process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME;
  return path.join(home || os.homedir(), '.ov-superagent', 'runtimes', 'dsh', version);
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
  return installedDshBin(dshInstallRoot(version, env), version);
}
function dshInvocation(bin, args) {
  // CLI scripts use OVSA's Node on every platform, never a shebang's PATH lookup.
  return /\.[cm]?js$/i.test(bin) ? { command: process.execPath, args: [bin, ...args] } : { command: bin, args };
}
module.exports = { versions, testedDshVersion, dshInstallRoot, installedDshBin, managedDshBin, dshInvocation };
