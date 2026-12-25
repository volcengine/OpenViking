// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { safeError } from './logger.mjs';

// Notices the console leaves for this instance's owner when an upgrade or
// restart job ends (packages/console/src/owner-notices.mjs writes them into
// <dataDir>/owner-notices). Each goes out once, through the route of the
// daemon's own operational notices to the owner, and is removed when it has
// gone. One that cannot go yet (the owner is learned from the connector, which
// may still be starting) waits for the next look; one older than a day is
// dropped, since the news it carries is stale by then.
export const OWNER_NOTICE_DIR = 'owner-notices';
const NOTICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TEXT_CHARS = 2000;

async function readNotice(file) {
  try {
    const notice = JSON.parse(await readFile(file, 'utf8'));
    if (!NOTICE_ID.test(notice?.id ?? '') || typeof notice.text !== 'string' || !notice.text.trim()
      || typeof notice.createdAt !== 'string') return null;
    return { id: notice.id, kind: typeof notice.kind === 'string' ? notice.kind : 'notice', text: notice.text, createdAt: notice.createdAt };
  } catch {
    return null;
  }
}

// The daemon's own notice for the owner, left the way the console leaves
// one: written aside, then renamed in, so the inbox never reads half of it.
export function leaveOwnerNotice(dataDir, { id, kind, text }) {
  const dir = path.join(dataDir, OWNER_NOTICE_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${id}.${process.pid}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, id, kind, text, createdAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  fs.renameSync(temp, path.join(dir, `${id}.json`));
}

export class OwnerNoticeInbox {
  constructor({
    dir,
    actions,
    logger,
    recordActivity = () => {},
    intervalMs = 10_000,
    maxAgeMs = 86_400_000,
    clock = Date.now,
  }) {
    Object.assign(this, { dir, actions, logger, recordActivity, intervalMs, maxAgeMs, clock });
    this.timer = null;
    this.running = null;
    this.stopped = false;
    // Notices already reported as waiting for the owner: logged once each.
    this.waiting = new Set();
  }

  start() {
    this.timer = setInterval(() => { void this.deliver(); }, this.intervalMs);
    this.timer.unref?.();
    void this.deliver();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  // One look at the directory; a look already under way is shared.
  deliver() {
    if (!this.running) {
      this.running = this.deliverPending()
        .catch((error) => this.logger.warn('owner_notice_failed', { error: safeError(error) }))
        .finally(() => { this.running = null; });
    }
    return this.running;
  }

  async deliverPending() {
    const names = await readdir(this.dir).catch((error) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    // Dot files are notices the console is still writing.
    for (const name of names.filter((entry) => entry.endsWith('.json') && !entry.startsWith('.')).sort()) {
      if (this.stopped) return;
      const file = path.join(this.dir, name);
      const notice = await readNotice(file);
      if (!notice) {
        this.logger.warn('owner_notice_invalid', { file: name });
        await rm(file, { force: true });
        continue;
      }
      const age = this.clock() - Date.parse(notice.createdAt);
      if (!(age <= this.maxAgeMs)) {
        this.logger.warn('owner_notice_expired', { id: notice.id, createdAt: notice.createdAt });
        await rm(file, { force: true });
        continue;
      }
      const sent = await this.actions.notifyOwnerOf(notice.id, notice.text.slice(0, MAX_TEXT_CHARS), `owner-notice:${notice.kind}`);
      if (sent?.ok) {
        await rm(file, { force: true });
        this.waiting.delete(notice.id);
        this.logger.info('owner_notice_sent', { id: notice.id, kind: notice.kind });
        this.recordActivity(notice);
      } else if (!this.waiting.has(notice.id)) {
        this.waiting.add(notice.id);
        this.logger.warn('owner_notice_waiting', {
          id: notice.id, stage: sent?.stage ?? 'unknown', ...(sent?.error ? { error: safeError(sent.error) } : {}),
        });
      }
    }
  }
}
