// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's downloader for the pinned DSH. `ovsa setup` never downloads a
// runtime; it only uses the dsh already on this machine.
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { assertManagedDshNode, dshInstallRoot, installedDshBin, testedDshVersion } from '../../../../managed-dsh.cjs';
import { probeDsh } from '../../../cli/src/runtime-probe.mjs';

const exec = promisify(execFile);

// Official Node archives put npm beside node.exe on Windows and under lib on
// Unix. A Windows path is recognized by its drive or separators, not by the
// host, so either layout can be checked from either platform.
export function npmForNode(execPath = process.execPath) {
  const separator = execPath.includes('\\') ? '\\' : '/';
  const cut = Math.max(execPath.lastIndexOf('/'), execPath.lastIndexOf('\\'));
  const directory = execPath.slice(0, cut);
  if (/\.exe$/i.test(execPath) || /^[A-Za-z]:/.test(execPath)) {
    return [directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'].join(separator);
  }
  // node/bin/node -> node/lib/node_modules/npm/bin/npm-cli.js
  const root = directory.slice(0, Math.max(directory.lastIndexOf('/'), directory.lastIndexOf('\\')));
  return [root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'].join(separator);
}

// Backups left by an install that stopped between the swap and its clean-up.
// The new tree is already published, so only the lock holder touches them.
function removeReplacedTrees(target) {
  let names;
  try { names = fs.readdirSync(target); } catch { return; }
  for (const name of names.filter((entry) => entry.startsWith('node_modules.replaced-'))) {
    try { fs.rmSync(path.join(target, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* leave it for the operator */ }
  }
}

// Move the published tree aside. A host that is still running its files keeps
// them busy on Windows: say what to do instead of surfacing a bare EPERM.
function moveAside(from, to, version) {
  try { fs.renameSync(from, to); }
  catch (error) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
    throw new Error(`Could not replace the DSH ${version} install while a running host may be using it (${error.code}). Stop the instances that use it and retry.`);
  }
}

// Only the selected, reviewed version is fetched. Stage next to the final
// directory so publication is atomic; failed downloads cannot become runnable.
export async function installManagedDsh({ version, env = process.env, run = exec, probe = probeDsh } = {}) {
  testedDshVersion(version);
  assertManagedDshNode(version);
  const target = dshInstallRoot(version, env);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const lock = `${target}.lock`;
  try { fs.mkdirSync(lock); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`DSH ${version} is being installed. Retry after the other setup finishes. If it was interrupted, remove ${lock} before retrying.`);
  }
  let stage;
  try {
    const installed = path.join(target, 'node_modules');
    if (fs.existsSync(installed)) {
      // Reuse what is there only when it is this version and passes the SDK
      // check. A stale managed directory (an older pinned version, a partial
      // install) is replaced below instead of failing every later install.
      try {
        const bin = installedDshBin(target, version);
        await verify(bin);
        removeReplacedTrees(target);
        return bin;
      } catch { /* replace the stale tree */ }
    }
    stage = fs.mkdtempSync(path.join(parent, `.${version}-`));
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
      private: true, dependencies: { '@deepseek-ai/dsh': version },
    }));
    const npm = npmForNode();
    // Ignore operator npm configs. In particular, do not execute global prefix
    // changes or lifecycle scripts and never use a host DSH/DSH_HOME.
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^(npm_config_|DSH_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
    childEnv.PATH = path.dirname(process.execPath) + path.delimiter + (env.PATH || '');
    const config = path.join(stage, 'empty.npmrc');
    fs.writeFileSync(config, '');
    fs.writeFileSync(config + '.global', '');
    await run(process.execPath, [npm, 'install', '--package-lock=false', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--no-update-notifier',
      '--registry=https://registry.npmjs.org', `--userconfig=${config}`, `--globalconfig=${config}.global`,
      `--cache=${path.join(parent, '.npm-cache')}`],
    { cwd: stage, env: childEnv, timeout: 600_000, maxBuffer: 2_000_000, windowsHide: true }).catch(() => {
      throw new Error(`Could not download DSH ${version}. Check npm registry connectivity and disk space, then retry setup. The instance was not saved.`);
    });
    await verify(installedDshBin(stage, version));
    // Publish only the verified dependency tree into the fixed directory.
    // Keep legacy version subdirectories untouched for already-running hosts.
    // The old fixed tree is moved aside first, so a failed swap can put it
    // back and no reader ever sees a half-written node_modules.
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const previous = `${installed}.replaced-${process.pid}-${Date.now()}`;
    const hadPrevious = fs.existsSync(installed);
    if (hadPrevious) moveAside(installed, previous, version);
    try {
      fs.renameSync(path.join(stage, 'node_modules'), installed);
    } catch (error) {
      if (hadPrevious) fs.renameSync(previous, installed);
      throw error;
    }
    if (hadPrevious) {
      // Clean-up is best effort: the new tree is already published, and a
      // leftover backup must not turn a successful install into a failure.
      try { fs.rmSync(previous, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* leave it for the operator */ }
    }
    removeReplacedTrees(target);
    return installedDshBin(target, version);
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(lock, { recursive: true, force: true });
  }

  async function verify(bin) {
    const result = await run(process.execPath, [bin, '--version'], { env: { ...env, PATH: path.dirname(process.execPath) + path.delimiter + (env.PATH || '') }, timeout: 30_000, windowsHide: true });
    if (String(result.stdout).trim() !== version) throw new Error(`Managed DSH did not report expected version ${version}`);
    const resultProbe = await probe(bin, { env });
    if (!resultProbe.compatible) throw new Error(`Managed DSH ${version} failed its SDK check: ${resultProbe.reason}`);
  }
}
