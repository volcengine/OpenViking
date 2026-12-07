// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Group messages received and not yet handed to the Core. A Stream message is
// committed here before DingTalk is acknowledged, and every message is removed
// once written to the Core, so one caught between the two goes after a restart.
export class DingTalkState {
  constructor(dataDir, profile = null) {
    this.profile = profile;
    const directory = path.join(dataDir, 'dingtalk');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, 'state.sqlite3');
    this.db = new DatabaseSync(file);
    fs.chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS pending (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dws_sent (
        profile TEXT NOT NULL, message_id TEXT NOT NULL, sent_at INTEGER NOT NULL,
        PRIMARY KEY (profile, message_id)
      );
    `);
    const columns = this.db.prepare('PRAGMA table_info(pending)').all().map(({ name }) => name);
    if (!columns.includes('kind')) this.db.exec("ALTER TABLE pending ADD COLUMN kind TEXT NOT NULL DEFAULT 'stream'");
    if (!columns.includes('profile')) this.db.exec('ALTER TABLE pending ADD COLUMN profile TEXT');
    // The two pending indexes served the release schedule the Core now runs.
    this.db.exec(`
      DROP INDEX IF EXISTS pending_age;
      DROP INDEX IF EXISTS pending_group;
      CREATE INDEX IF NOT EXISTS dws_sent_age ON dws_sent(sent_at);
    `);
    // A line the connector used to keep as context stays context only.
    this.db.exec(`UPDATE pending SET envelope = json_set(envelope, '$.data.context_only', json('true'))
      WHERE kind = 'context'`);
    // Old DWS rows without a Profile cannot be attributed to the new receiver.
    this.db.prepare("DELETE FROM pending WHERE kind <> 'stream' AND (profile IS NULL OR profile IS NOT ?)").run(profile);
  }

  recordDwsSent(messageId, before) {
    this.db.prepare('DELETE FROM dws_sent WHERE sent_at < ?').run(before);
    this.db.prepare('INSERT OR REPLACE INTO dws_sent VALUES (?, ?, ?)').run(this.profile, messageId, Date.now());
  }

  isDwsSent(messageId, before) {
    return Boolean(this.db.prepare('SELECT 1 FROM dws_sent WHERE profile = ? AND message_id = ? AND sent_at >= ?')
      .get(this.profile, messageId, before));
  }

  // A redelivery of a message still waiting here is the same message.
  stage(event, kind = 'stream') {
    this.db.prepare('INSERT OR IGNORE INTO pending (event_id, envelope, kind, profile) VALUES (?, ?, ?, ?)')
      .run(event.id, JSON.stringify(event), kind, kind === 'stream' ? null : this.profile);
  }

  pending(limit = 100) {
    return this.db.prepare('SELECT seq, envelope, kind FROM pending ORDER BY seq LIMIT ?').all(limit);
  }

  // Delete the batch after writing it to the Worker output pipe. A crash
  // before commit leaves the batch available for replay. Core deduplicates
  // events it has already stored by event ID.
  deliveredMany(seqs) {
    if (!seqs.length) return;
    const deleteRow = this.db.prepare('DELETE FROM pending WHERE seq = ?');
    this.db.exec('BEGIN');
    try {
      for (const seq of seqs) deleteRow.run(seq);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() { this.db.close(); }
}
