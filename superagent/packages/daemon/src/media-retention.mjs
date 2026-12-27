// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { assertPrivateDirectory } from './private-temp.mjs';

// Only the provider's own files/directories in a verified private root.
// Recheck type with lstat before deleting; never follow a symlink.
export function prunePrivateMedia(tempDir, child, pattern, { retentionMs, now, directories = false }) {
  if (!tempDir || !Number.isFinite(retentionMs) || retentionMs <= 0) return 0;
  const root = path.join(tempDir, child);
  if (!fs.existsSync(root)) return 0;
  assertPrivateDirectory(tempDir);
  assertPrivateDirectory(root);
  const matchesType = entry => directories ? entry.isDirectory() : entry.isFile();
  let removed = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!matchesType(entry) || !pattern.test(entry.name)) continue;
    const target = path.join(root, entry.name);
    try {
      const info = fs.lstatSync(target);
      if (!matchesType(info) || !(info.mtimeMs < now - retentionMs)) continue;
      if (directories) fs.rmSync(target, { recursive: true, force: true });
      else fs.unlinkSync(target);
      removed += 1;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}
