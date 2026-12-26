// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const defaults = Object.freeze({ enabled: false, p2p: true, group: true, autoRemove: true, textFallback: true });
const keys = Object.keys(defaults);
const file = dir => path.join(dir, 'lark-receipts.json');

export function validReceipts(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => typeof value[key] === 'boolean');
}

// The console and daemon share the instance data directory. Read at admission
// so a change takes effect for the next message, even across process restarts.
export function readReceipts(dir) {
  if (!dir) return defaults;
  let raw;
  try { raw = fs.readFileSync(file(dir), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return defaults;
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
