// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isRetryableFileReplace, supportsFileReplaceRetry } from './platform/index.mjs';

// Queue live writers before taking the OS lock. A short, asynchronous
// replacement retry must not look like a second daemon to this process.
// Never retry an edit: its version and permission checks run at the front.
const writers = new Map();
export function serializeFileEdit(file, edit) {
  const key = path.resolve(file);
  const previous = writers.get(key) ?? Promise.resolve();
  const current = previous.then(edit, edit);
  writers.set(key, current);
  return current.finally(() => {
    if (writers.get(key) === current) writers.delete(key);
  });
}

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
// publish must only swap prepared state synchronously: the file is already committed.
export async function replaceFile(staged, target, {
  codes = ['EPERM'], delays = [10, 20, 40], verify, publish,
  conflict = 'router_settings_changed', stagedConflict = conflict,
} = {}) {
  if (!supportsFileReplaceRetry) {
    fs.renameSync(staged, target);
    return publish?.();
  }
  const before = snapshot(target);
  const pending = snapshot(staged);
  if (!pending) throw new Error(stagedConflict);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(staged, target);
      break;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableFileReplace(error, codes)) throw error;
      await delay(delays[attempt]);
      verify?.();
      if (!matches(staged, pending)) throw new Error(stagedConflict);
      if (!matches(target, before)) throw new Error(conflict);
    }
  }
  // Publish before yielding to pending readers, outside the rename retry loop.
  publish?.();
}
