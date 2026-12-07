// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';

// deploy.lock is an empty directory next to `releases/`, shared with
// install.sh and install-preview.ps1. Its mtime is the lease: the holder
// touches it every minute, and a lock untouched for LEASE_MS is left over from
// a process that died, so the next deploy takes it over.
export const DEPLOY_LOCK = 'deploy.lock';
export const LEASE_MS = 5 * 60_000;
const RENEW_MS = 60_000;

function expired(lock, now) {
  try {
    return now - fs.statSync(lock).mtimeMs > LEASE_MS;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

function takeOver(lock, now) {
  // Rename instead of rmdir: only one of two racing deploys can move the stale
  // directory away, and if a fresh lock was moved by mistake it goes back.
  const aside = `${lock}.stale-${process.pid}-${now}`;
  try {
    fs.renameSync(lock, aside);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  // A rename onto an empty directory replaces it, so the lock goes back only
  // while nobody has taken its place (install.sh and install-preview.ps1 do
  // the same). A stray file left where the lock goes is taken over like one.
  if (expired(aside, now) || fs.existsSync(lock)) {
    fs.rmSync(aside, { recursive: true, force: true });
  } else {
    try { fs.renameSync(aside, lock); } catch {}
  }
}

// Returns a release function, or null when another live deploy holds the lock.
export function tryDeployLock(baseDir, { now = Date.now } = {}) {
  const lock = path.join(baseDir, DEPLOY_LOCK);
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      const timer = setInterval(() => {
        const t = new Date();
        try { fs.utimesSync(lock, t, t); } catch {}
      }, RENEW_MS);
      timer.unref?.();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        await fs.promises.rmdir(lock).catch((error) => {
          if (error?.code !== 'ENOENT') throw error;
        });
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const t = now();
      if (attempt > 0 || !expired(lock, t)) return null;
      takeOver(lock, t);
    }
  }
  return null;
}
