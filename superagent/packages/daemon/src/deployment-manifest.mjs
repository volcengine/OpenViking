// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { replaceFile } from './file-replace.mjs';
import { InstanceLock } from './lock.mjs';
import { isRetryableFileReplace, supportsFileReplaceRetry } from './platform/index.mjs';

const require = createRequire(import.meta.url);
const { loadDeploymentManifest } = require('../../../deployment-config.cjs');

// Setup and live commands share one writer. Hold the lock only while reading,
// validating and replacing the file, never while waiting for user input.
function withManifestLock(filePath, edit) {
  const lock = new InstanceLock(`${filePath}.lock`);
  lock.acquire();
  try { return edit(); } finally { lock.release(); }
}

function stage(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const contents = `${JSON.stringify(value, null, 2)}\n`;
    fs.writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' });
    loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: temporary, HOME: os.homedir() });
    return { temporary, contents };
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// Hand edits need not honor the manifest lock. Check identity as well as
// bytes so a replacement with the same JSON cannot inherit a pending write.
function snapshot(file, bytes = fs.readFileSync(file)) {
  const { dev, ino, mtimeNs } = fs.lstatSync(file, { bigint: true });
  return {
    bytes,
    unchanged() {
      const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return now?.dev === dev && now.ino === ino && now.mtimeNs === mtimeNs && fs.readFileSync(file).equals(bytes);
    },
  };
}

function checkOriginal(original) {
  if (!original.unchanged()) throw Object.assign(new Error('Configuration changed during save'), { code: 'manifest_conflict' });
}

// Only retry the rename. Keep the lock and do not yield between the edit,
// backup, replacement and publication of the new profiles.
function replaceStaged(temporary, filePath, staged, original) {
  const delays = [10, 20, 40];
  for (let attempt = 0; ; attempt++) {
    if (!staged.unchanged()) throw new Error('Staged configuration changed during save');
    checkOriginal(original);
    try {
      fs.renameSync(temporary, filePath);
      return;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableFileReplace(error, ['EPERM'])) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
    }
  }
}

function save(filePath, value, original) {
  const { temporary, contents } = stage(filePath, value);
  try {
    const staged = original && snapshot(temporary, Buffer.from(contents));
    if (fs.existsSync(filePath)) fs.copyFileSync(filePath, `${filePath}.bak`);
    if (original) replaceStaged(temporary, filePath, staged, original);
    else fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function currentValue(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function validateManifest(filePath, value) {
  fs.rmSync(stage(filePath, value).temporary, { force: true });
}

export function writeManifest(filePath, value, { expected } = {}) {
  return withManifestLock(filePath, () => {
    if (expected !== undefined && JSON.stringify(currentValue(filePath)) !== JSON.stringify(expected)) {
      throw Object.assign(new Error('Configuration changed elsewhere; run ovsa setup again.'), { code: 'manifest_conflict' });
    }
    save(filePath, value);
  });
}

// Patch a fresh, validated manifest under the same lock. Preserve all other
// instances and fields; a repeated command does not rewrite the file/backup.
export function updateManifest(filePath, edit, { retryReplace = false } = {}) {
  return withManifestLock(filePath, () => {
    const original = retryReplace && supportsFileReplaceRetry ? snapshot(filePath) : null;
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: filePath, HOME: os.homedir() });
    const value = original ? JSON.parse(original.bytes.toString('utf8')) : currentValue(filePath);
    const before = JSON.stringify(value);
    edit(value, deployment);
    if (original) checkOriginal(original);
    if (JSON.stringify(value) !== before) save(filePath, value, original);
  });
}

// A judge key and its manifest edit share the manifest lock. Verify the
// manifest again after an asynchronous key update, before creating a backup.
export async function updateJudgeManifest(filePath, edit) {
  const lock = new InstanceLock(filePath + '.lock');
  lock.acquire();
  let rollback;
  try {
    const original = fs.readFileSync(filePath);
    const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: filePath, HOME: os.homedir() });
    const value = JSON.parse(original.toString('utf8'));
    const before = JSON.stringify(value);
    const check = () => {
      if (!original.equals(fs.readFileSync(filePath))) throw new Error('judge_changed');
    };
    rollback = await edit(value, deployment);
    check();
    if (JSON.stringify(value) === before) return;
    const { temporary } = stage(filePath, value);
    try {
      fs.copyFileSync(filePath, filePath + '.bak');
      check();
      await replaceFile(temporary, filePath, { conflict: 'judge_changed' });
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  } catch (error) {
    if (rollback) await rollback();
    throw error;
  } finally {
    lock.release();
  }
}
