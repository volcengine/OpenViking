// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomBytes } from 'node:crypto';
import { readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// What the blocking self-update published, kept next to `current` until an
// upgrade job rolls apps onto it. The updater restarts between the two steps,
// and the `ovsa` that asked can be stopped between them, so neither process
// memory nor the request can carry the fact that `current` moved under the
// apps. A Windows job needs it to put the publication back when the release
// cannot start; it is consumed by the first job that rolls onto it, as the one
// request that used to publish and roll did.
export const PUBLICATION_RECORD = 'publication.json';

export async function recordPublication(baseDir, { release, previousRelease, version, previousVersion }) {
  const record = {
    release: await realpath(release),
    previousRelease: previousRelease ? await realpath(previousRelease).catch(() => previousRelease) : null,
    version: version ?? null,
    previousVersion: previousVersion ?? null,
    publishedAt: new Date().toISOString(),
  };
  const file = path.join(baseDir, PUBLICATION_RECORD);
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}`;
  await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(temp, file);
  return record;
}

export async function readPublication(baseDir) {
  const text = await readFile(path.join(baseDir, PUBLICATION_RECORD), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    return typeof record?.release === 'string' && typeof record?.publishedAt === 'string' ? record : null;
  } catch {
    return null;
  }
}

// Removes the record only if it is still the one that was read: a later
// publication must not be consumed by a job that rolled onto an earlier one.
export async function clearPublication(baseDir, record) {
  const current = await readPublication(baseDir);
  if (!current || current.publishedAt !== record.publishedAt || current.release !== record.release) return;
  await rm(path.join(baseDir, PUBLICATION_RECORD), { force: true });
}
