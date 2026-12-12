// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Write a file through a private sibling, then rename it into place.
 *
 * A reader never sees a partial document, the file is 0600, and a failed write
 * removes its temporary file instead of leaving it behind.
 * @param {string} file - destination path; its directory must already exist.
 * @param {string} data - the complete contents.
 * @param {object} [options]
 * @param {number} [options.mode] - file mode, 0600 by default.
 */
export function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { encoding: 'utf8', mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}
