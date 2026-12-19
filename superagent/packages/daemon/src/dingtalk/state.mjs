// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { directBinding } from './direct.mjs';

const DIRECT_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DIRECT_RECEIPT_MAX_ROWS = 4_096;

// Group messages taken from the Stream and not yet handed to the Core. A
// message is committed here before DingTalk is acknowledged and removed once
// written to the Core, so one caught between the two goes after a restart.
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
      CREATE TABLE IF NOT EXISTS dws_direct_received (
        binding TEXT NOT NULL, message_id TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (binding, message_id)
      );
    `);
    this.db.exec('CREATE INDEX IF NOT EXISTS dws_sent_age ON dws_sent(sent_at)');
    // A table with a kind column may hold DWS rows; only Stream rows are delivered.
    // TODO(2027-03-01): Remove no later than this date: the cleanup of those rows.
    const columns = this.db.prepare('PRAGMA table_info(pending)').all().map(({ name }) => name);
    if (columns.includes('kind')) this.db.exec("DELETE FROM pending WHERE kind <> 'stream'");
  }

  configureDirectRoute(route, now = Date.now()) {
    this.directBinding = directBinding(this.profile, route);
    if (!this.directBinding) {
      this.db.exec('DELETE FROM dws_direct_received');
      return;
    }
    this.db.prepare('DELETE FROM dws_direct_received WHERE binding <> ? OR received_at < ?')
      .run(this.directBinding, now - DIRECT_RECEIPT_MAX_AGE_MS);
  }

  // Only called after normalizing a verified incoming event for this binding;
  // no private text is stored here, and replies cannot register themselves.
  recordDirectInbound(route, messageId, now = Date.now()) {
    if (!this.directBinding || directBinding(this.profile, route) !== this.directBinding) return false;
    // A duplicate still proves receipt under this binding; this table does not deduplicate delivery.
    this.db.prepare('INSERT OR IGNORE INTO dws_direct_received VALUES (?, ?, ?)')
      .run(this.directBinding, messageId, now);
    this.db.prepare('DELETE FROM dws_direct_received WHERE binding = ? AND received_at < ?')
      .run(this.directBinding, now - DIRECT_RECEIPT_MAX_AGE_MS);
    this.db.prepare(`DELETE FROM dws_direct_received WHERE binding = ? AND message_id IN (
      SELECT message_id FROM dws_direct_received WHERE binding = ? ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )`).run(this.directBinding, this.directBinding, DIRECT_RECEIPT_MAX_ROWS);
    return true;
  }

  hasVerifiedDirectRoute(route, now = Date.now()) {
    if (!this.directBinding || directBinding(this.profile, route) !== this.directBinding) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM dws_direct_received WHERE binding = ? AND received_at >= ? LIMIT 1')
      .get(this.directBinding, now - DIRECT_RECEIPT_MAX_AGE_MS));
  }

  hasDirectInbound(route, messageId, now = Date.now()) {
    if (!this.directBinding || directBinding(this.profile, route) !== this.directBinding) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM dws_direct_received WHERE binding = ? AND message_id = ? AND received_at >= ?')
      .get(this.directBinding, messageId, now - DIRECT_RECEIPT_MAX_AGE_MS));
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
  stage(event) {
    this.db.prepare('INSERT OR IGNORE INTO pending (event_id, envelope) VALUES (?, ?)').run(event.id, JSON.stringify(event));
  }

  pending(limit = 100) {
    return this.db.prepare('SELECT seq, envelope FROM pending ORDER BY seq LIMIT ?').all(limit);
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
