// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isRetryableFileReplace, supportsFileReplaceRetry } from './platform/index.mjs';

function snapshot(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!info) return null;
  if (!info.isFile()) throw new Error('router_settings_changed');
  return { info, data: fs.readFileSync(file) };
}

function matches(file, expected) {
  const actual = snapshot(file);
  if (!expected || !actual) return actual === expected;
  return ['dev', 'ino', 'mtimeNs', 'mode'].every(key => actual.info[key] === expected.info[key])
    && actual.data.equals(expected.data);
}

// Keep the caller's lock across the delay. Retry only the final rename, never
// the edit. An external writer need not respect the lock, even for a new file.
export async function replaceFile(staged, target, {
  codes = ['EPERM'], delays = [10, 20, 40], verify, conflict = 'router_settings_changed',
} = {}) {
  if (!supportsFileReplaceRetry) return fs.renameSync(staged, target);
  const before = snapshot(target);
  const pending = snapshot(staged);
  if (!pending) throw new Error(conflict);
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(staged, target);
    } catch (error) {
      if (attempt >= delays.length || !isRetryableFileReplace(error, codes)) throw error;
      await delay(delays[attempt]);
      verify?.();
      if (!matches(staged, pending) || !matches(target, before)) throw new Error(conflict);
    }
  }
}
