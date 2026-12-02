// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { assertPrivateDirectory } from '../private-temp.mjs';

// Mirror Lark's retention policy, but only remove our private download dirs.
export function pruneDwsMedia(tempDir, retentionMs, now = Date.now()) {
  if (!tempDir || !Number.isFinite(retentionMs) || retentionMs <= 0) return 0;
  const root = path.join(tempDir, 'dingtalk-media');
  if (!fs.existsSync(root)) return 0;
  assertPrivateDirectory(tempDir);
  assertPrivateDirectory(root);
  let removed = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^download-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    try {
      const info = fs.lstatSync(directory);
      if (info.isDirectory() && info.mtimeMs < now - retentionMs) {
        fs.rmSync(directory, { recursive: true, force: true });
        removed += 1;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}
