// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// One deployment at a time per install directory: the installer, setup's
// instance removal, the updater's jobs, and `ovsa upgrade` when it moves the
// updater all take <home>/.ov-superagent/deploy.lock. It is a directory
// because mkdir is atomic everywhere, including Windows.
//
// The holders here leave owner.json inside it ({pid, host}). A lock whose
// owner no longer runs on this host was left by a crash, and the next taker
// removes it. A lock without owner.json (the shell and PowerShell installers
// make a bare directory) cannot be judged and always counts as held.

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// Resolves to the function that releases the lock. A held lock is an error,
// never a wait: the caller reports it and the owner retries.
export async function acquireDeployLock(baseDir, {
  log = (message) => process.stderr.write(`${message}\n`),
  host = os.hostname(),
  isAlive = alive,
} = {}) {
  const lock = path.join(baseDir, 'deploy.lock');
  const ownerFile = path.join(lock, 'owner.json');
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = await readFile(ownerFile, 'utf8').then(JSON.parse, () => null);
      if (attempt > 0 || !owner || owner.host !== host || isAlive(owner.pid)) {
        throw Object.assign(new Error(`another ov-superagent deploy or upgrade is running${owner?.pid ? ` (pid ${owner.pid} on ${owner.host})` : ''}`), { code: 'EDEPLOYLOCKED' });
      }
      log(`deploy.lock was left by pid ${owner.pid}, which is no longer running; taking it over`);
      await rm(lock, { recursive: true, force: true });
    }
  }
  try {
    await writeFile(ownerFile, JSON.stringify({ pid: process.pid, host }), { mode: 0o600 });
  } catch (error) {
    await rm(lock, { recursive: true, force: true });
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await rm(lock, { recursive: true, force: true });
  };
}
