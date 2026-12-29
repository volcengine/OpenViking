// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { prunePrivateMedia } from '../media-retention.mjs';

export function pruneDwsMedia(tempDir, retentionMs, now = Date.now()) {
  return prunePrivateMedia(tempDir, 'dingtalk-media', /^download-[A-Za-z0-9]{6}$/, { retentionMs, now, directories: true });
}
