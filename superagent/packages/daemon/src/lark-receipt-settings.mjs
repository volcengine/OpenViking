// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const defaults = Object.freeze({ enabled: true, p2p: true, group: true, autoRemove: true, textFallback: true });
// An older instance without an explicit choice must stay quiet on upgrade.
const legacy = Object.freeze({ ...defaults, enabled: false });
const keys = Object.keys(defaults);
const file = dir => path.join(dir, 'lark-receipts.json');

// Seed only at creation. The instance may add Feishu later or reuse a data
// directory with a saved choice, including an explicitly disabled switch.
export function initializeLarkReceipts(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file(dir), JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

export function validReceipts(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => typeof value[key] === 'boolean');
}

// The console and daemon share the instance data directory.
export function readReceipts(dir) {
  if (!dir) return legacy;
  let raw;
  try { raw = fs.readFileSync(file(dir), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return legacy;
    throw error;
  }
  const value = JSON.parse(raw);
  if (!validReceipts(value)) throw new Error('Invalid Lark receipt settings');
  return value;
}

// Compare and replace synchronously in the console's request handler. A stale
// tab must reload before it can replace another tab's newer selection.
export function saveReceipts(dir, settings, expected) {
  if (!validReceipts(settings) || !validReceipts(expected)) throw new TypeError('Invalid Lark receipt settings');
  const current = readReceipts(dir);
  if (keys.some(key => current[key] !== expected[key])) return null;
  fs.mkdirSync(dir, { recursive: true });
  const temp = file(dir) + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file(dir));
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return readReceipts(dir);
}

// The console replaces the file atomically. Watch its directory so a rename
// does not leave a watcher attached to the old inode. No I/O on message intake.
export function watchReceipts(dir, update, logger) {
  if (!dir) return;
  const target = file(dir);
  const refresh = () => {
    try { update(readReceipts(dir)); } catch { update(legacy); }
  };
  let watcher;
  let closed = false;
  const poll = error => {
    if (closed) return;
    watcher?.close();
    watcher = null;
    logger?.warn('lark_receipts_watch_failed', { code: error.code, fallback: 'poll' });
    // Native watch may be unavailable (e.g. an inotify limit). Poll only
    // this file and re-read once to cover changes during the handover.
    fs.watchFile(target, { persistent: false, interval: 2000 }, refresh);
    refresh();
  };
  refresh();
  try {
    watcher = fs.watch(dir, { persistent: false }, (_, name) => {
      if (!name || name === path.basename(target)) refresh();
    });
    watcher.once('error', poll);
  } catch (error) {
    poll(error);
  }
  return {
    close() {
      closed = true;
      if (watcher) watcher.close();
      else fs.unwatchFile(target, refresh);
    },
  };
}
