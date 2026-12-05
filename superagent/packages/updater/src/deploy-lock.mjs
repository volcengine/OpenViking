// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, rmdir } from 'node:fs/promises';
import path from 'node:path';

// One deployment at a time per install directory: the installer, setup's
// instance removal, the updater's restart and upgrade jobs, and the CLI when it
// replaces the updater all take <home>/.ov-superagent/deploy.lock. It is a
// directory because mkdir is atomic everywhere, including Windows.

export function deployLockPath(baseDir) {
  return path.join(baseDir, 'deploy.lock');
}

// Resolves to the function that releases the lock. A held lock is an error,
// never a wait: the caller reports it and the owner retries.
export async function acquireDeployLock(baseDir) {
  const lock = deployLockPath(baseDir);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw Object.assign(new Error('another ov-superagent deploy or upgrade is running'), { code: 'EDEPLOYLOCKED' });
    }
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await rmdir(lock).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  };
}
