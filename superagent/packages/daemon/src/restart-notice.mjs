// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';

// `ovsa restart` / `ovsa upgrade` cut off the turn that ran them when they
// restart the instance it runs in. Before handing the job to the updater the
// CLI leaves one notice per instance it restarts; the instance reads its notice
// once when it starts, deletes it, and gets it as an `updater.restarted` event,
// so the agent learns it was restarted and what it was doing (`--note`).

export const NOTICE_SOURCE = 'updater';
export const MAX_NOTE = 2000;
const MAX_AGE_MS = 60 * 60_000;

export function noticeDir(superagentHome) {
  return path.join(superagentHome, 'restart-notices');
}

function noticeFile(dir, instanceId) {
  return path.join(dir, `${encodeURIComponent(instanceId)}.json`);
}

export function writeRestartNotices(dir, instanceIds, { action, note = null, now = Date.now() }) {
  if (note !== null && note.length > MAX_NOTE) throw new Error(`--note is longer than ${MAX_NOTE} characters`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const instanceId of instanceIds) {
    const file = noticeFile(dir, instanceId);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ action, note, requestedAt: now }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}

// Returns the notice once and removes it. A notice older than an hour belongs
// to a restart that never happened, so it is dropped instead.
export function takeRestartNotice(dir, instanceId, now = Date.now()) {
  const file = noticeFile(dir, instanceId);
  let notice;
  try {
    notice = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    notice = null;
  }
  fs.rmSync(file, { force: true });
  if (!notice || !(now - notice.requestedAt <= MAX_AGE_MS)) return null;
  return notice;
}

export function restartNoticeEvent(notice, instanceId, now = Date.now()) {
  const lines = [`This instance (superagent-${instanceId}) was just restarted by \`ovsa ${notice.action}\`, which cut off the turn that ran it. You are the new process.`];
  if (notice.note) lines.push(`Note left by that turn:\n${notice.note}`);
  lines.push('Resume what was left and tell whoever was waiting how it went.');
  return {
    protocol_version: '0.2',
    type: 'EVENT',
    connector: NOTICE_SOURCE,
    instance: NOTICE_SOURCE,
    id: `updater:restarted:${notice.requestedAt}`,
    kind: 'updater.restarted',
    occurred_at: now,
    subject: { type: 'instance', id: instanceId },
    actor: null,
    content: { title: `${notice.action} finished`, text: lines.join('\n'), attachments: [] },
    conversation: null,
    message: null,
    reply_route: null,
    data: { action: notice.action, note: notice.note ?? null, requested_at: notice.requestedAt },
  };
}
