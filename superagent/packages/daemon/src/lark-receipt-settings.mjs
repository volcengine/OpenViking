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

// The console and daemon share the instance data directory. Read at admission
// so a change takes effect for the next message, even across process restarts.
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
export function watchReceipts(dir, update) {
  if (!dir) return;
  const refresh = () => {
    try { update(readReceipts(dir)); } catch { update(legacy); }
  };
  try {
    const watcher = fs.watch(dir, { persistent: false }, (_, name) => {
      if (!name || name === path.basename(file(dir))) refresh();
    });
    watcher.on('error', () => update(legacy));
    refresh();
    return watcher;
  } catch {
    // A missing or unwatchable directory must not prevent normal replies.
    update(legacy);
  }
}
