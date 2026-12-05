// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// One deployment at a time per install directory: the installer, setup's
// instance removal, the updater's restart and upgrade jobs, and the CLI when it
// replaces the updater all take <home>/.ov-superagent/deploy.lock. It is a
// directory because mkdir is atomic everywhere, including Windows.
//
// The holders in this package leave owner.json inside it ({pid, host,
// startedAt}). A lock whose owner is a process that no longer exists on this
// host was left by a crash or a kill, and the next taker removes it. A lock
// without owner.json (the shell and PowerShell installers make a bare
// directory) cannot be judged and always counts as held.

const OWNER_FILE = 'owner.json';

export function deployLockPath(baseDir) {
  return path.join(baseDir, 'deploy.lock');
}

export function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readOwner(lock) {
  try {
    const owner = JSON.parse(await readFile(path.join(lock, OWNER_FILE), 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

function lockedError(owner) {
  const holder = owner?.pid ? ` (held by pid ${owner.pid}${owner.host ? ` on ${owner.host}` : ''} since ${owner.startedAt ?? 'an unknown time'})` : '';
  return Object.assign(new Error(`another ov-superagent deploy or upgrade is running${holder}`), { code: 'EDEPLOYLOCKED' });
}

// Resolves to the function that releases the lock. A held lock is an error,
// never a wait: the caller reports it and the owner retries.
export async function acquireDeployLock(baseDir, {
  log = (message) => process.stderr.write(`${message}\n`),
  pid = process.pid,
  host = os.hostname(),
  isAlive = pidIsAlive,
} = {}) {
  const lock = deployLockPath(baseDir);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = await readOwner(lock);
      const stale = owner && owner.host === host && Number.isInteger(owner.pid) && !isAlive(owner.pid);
      if (!stale || attempt > 0) throw lockedError(owner);
      // Renaming is atomic, so of two takers that both see the dead owner only
      // one removes its lock; the other finds the winner's lock on its retry.
      const removed = `${lock}.stale-${pid}-${Date.now()}`;
      try {
        await rename(lock, removed);
      } catch (renameError) {
        if (renameError?.code === 'ENOENT') continue;
        throw renameError;
      }
      await rm(removed, { recursive: true, force: true });
      log(`deploy.lock was left by pid ${owner.pid}, which is no longer running (taken ${owner.startedAt ?? 'at an unknown time'}); taking it over`);
    }
  }
  await writeFile(path.join(lock, OWNER_FILE), `${JSON.stringify({ pid, host, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 })
    .catch(async (error) => {
      await rm(lock, { recursive: true, force: true });
      throw error;
    });
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await rm(path.join(lock, OWNER_FILE), { force: true });
    await rmdir(lock).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  };
}
