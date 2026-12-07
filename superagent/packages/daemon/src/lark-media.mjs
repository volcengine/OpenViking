// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { preparePrivateDirectory } from './private-temp.mjs';
import { prunePrivateMedia } from './media-retention.mjs';

export function prepareLarkMediaDirectory(tempDir) {
  // Never chmod a shared directory such as /tmp. Existing paths must already
  // be private; create both the configured root and media child with 0700.
  const directory = path.join(tempDir, 'media');
  for (const entry of [tempDir, directory]) preparePrivateDirectory(entry);
  return directory;
}

export function pruneLarkMedia(tempDir, retentionMs, now = Date.now()) {
  return prunePrivateMedia(tempDir, 'media', /^lark-[a-f0-9]{24}(?:\.[A-Za-z0-9._-]+)?$/, { retentionMs, now });
}
