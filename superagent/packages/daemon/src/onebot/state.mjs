// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validToken, validUrl } from './api.mjs';

const QQ_ID = /^[1-9][0-9]{0,15}$/;

// Address, token, owner, reply routes, names and the lines not yet handed to
// the Core of one instance's OneBot account, in a database only the daemon
// user can read. There is no receiver lease: OneBot hands every event to
// every connection instead of splitting them.
export class OneBotState {
  constructor(dataDir) {
    if (!path.isAbsolute(dataDir)) throw new Error('OneBot data directory must be absolute');
    this.directory = path.join(dataDir, 'onebot');
    this.mediaDirectory = path.join(this.directory, 'media');
    fs.mkdirSync(this.mediaDirectory, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.directory, 0o700);
    this.databasePath = path.join(this.directory, 'state.sqlite3');
    this.db = new DatabaseSync(this.databasePath);
    fs.chmodSync(this.databasePath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS account (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), url TEXT NOT NULL, token TEXT NOT NULL,
        self_id TEXT NOT NULL, self_name TEXT NOT NULL, owner_id TEXT NOT NULL, activated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS routes (
        id TEXT PRIMARY KEY, chat TEXT NOT NULL, mid TEXT NOT NULL, files_json TEXT, saved_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS people (
        chat TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, saved_at INTEGER NOT NULL,
        PRIMARY KEY (chat, user_id)
      );
      CREATE TABLE IF NOT EXISTS sent (
        chat TEXT NOT NULL, mid TEXT NOT NULL, saved_at INTEGER NOT NULL, PRIMARY KEY (chat, mid)
      );
      CREATE TABLE IF NOT EXISTS pending (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, envelope_json TEXT NOT NULL
      );
    `);
    // A table with the class and at columns drops them; its rows are delivered as they are.
    // TODO(2027-03-01): Remove no later than this date: this upgrade of the old table.
    const columns = this.db.prepare('PRAGMA table_info(pending)').all().map((column) => column.name);
    if (columns.includes('class')) this.db.exec('ALTER TABLE pending DROP COLUMN class; ALTER TABLE pending DROP COLUMN at;');
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  account() {
    const row = this.db.prepare('SELECT * FROM account WHERE singleton = 1').get();
    return row ? { url: row.url, token: row.token, selfId: row.self_id, selfName: row.self_name, ownerId: row.owner_id,
      activatedAt: Number(row.activated_at) } : null;
  }

  saveAccount({ url, token, selfId, selfName, ownerId, activatedAt }) {
    if (!validUrl(url) || !validToken(token) || !QQ_ID.test(selfId ?? '') || !QQ_ID.test(ownerId ?? '')
      || typeof selfName !== 'string' || selfName.length > 256 || !Number.isSafeInteger(activatedAt)) {
      throw new Error('Invalid OneBot account');
    }
    this.transaction(() => {
      // Another QQ account: its routes, names, sends and waiting lines mean nothing here.
      if (this.account()?.selfId !== selfId) {
        this.db.exec('DELETE FROM routes; DELETE FROM people; DELETE FROM sent; DELETE FROM pending;');
      }
      this.db.prepare('INSERT OR REPLACE INTO account VALUES (1, ?, ?, ?, ?, ?, ?)')
        .run(url, token, selfId, selfName, ownerId, activatedAt);
    });
  }

  // A route seen again keeps the files it was first recorded with unless the
  // new sighting knows them, as an event, a history entry and a send (none)
  // do; an empty list too, so a reused message id loses the old files.
  recordRoute(id, { chat, mid, files = null }) {
    this.db.prepare(`INSERT INTO routes VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET saved_at = excluded.saved_at,
        files_json = COALESCE(excluded.files_json, routes.files_json)`)
      .run(id, chat, String(mid), Array.isArray(files) ? JSON.stringify(files) : null, Date.now());
  }

  route(id) {
    const row = this.db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
    return row ? { chat: row.chat, mid: row.mid, files: row.files_json ? JSON.parse(row.files_json) : [] } : null;
  }

  // People this connector has named to the model in a chat, so a mention by
  // that name resolves to the same person. An empty name says only that the
  // person has written there, and keeps a name already known.
  rememberPerson(chat, userId, name) {
    this.db.prepare(`INSERT INTO people VALUES (?, ?, ?, ?)
      ON CONFLICT(chat, user_id) DO UPDATE SET name = COALESCE(NULLIF(excluded.name, ''), people.name),
        saved_at = excluded.saved_at`)
      .run(chat, String(userId), name, Date.now());
  }

  people(chat) {
    return this.db.prepare('SELECT user_id, name FROM people WHERE chat = ?').all(chat)
      .map((row) => ({ id: row.user_id, name: row.name }));
  }

  // The other person of every private chat they have written in: the
  // friends known where the implementation has no friend list.
  correspondents() {
    return this.db.prepare("SELECT user_id, name FROM people WHERE chat = 'private:' || user_id").all()
      .map((row) => ({ id: row.user_id, name: row.name }));
  }

  // Messages this connector sent: the account's own messages also come back
  // as events, and only these are the agent's echo.
  recordSent(chat, mid) {
    this.db.prepare('INSERT OR REPLACE INTO sent VALUES (?, ?, ?)').run(chat, String(mid), Date.now());
  }

  isSent(chat, mid) {
    return Boolean(this.db.prepare('SELECT 1 FROM sent WHERE chat = ? AND mid = ?').get(chat, String(mid)));
  }

  // The agent's newest message in a chat.
  lastSent(chat) {
    return this.db.prepare('SELECT mid FROM sent WHERE chat = ? ORDER BY saved_at DESC, rowid DESC LIMIT 1').get(chat)?.mid ?? null;
  }

  // Lines wait here until the Core has them: OneBot does not replay what
  // arrived while the subscription was paused or the daemon was down.
  enqueue({ chat, envelope }) {
    return Number(this.db.prepare('INSERT INTO pending (chat, envelope_json) VALUES (?, ?)')
      .run(chat, JSON.stringify(envelope)).lastInsertRowid);
  }

  pending() {
    return this.db.prepare('SELECT * FROM pending ORDER BY seq').all()
      .map((row) => ({ seq: Number(row.seq), chat: row.chat, envelope: JSON.parse(row.envelope_json) }));
  }

  delivered(seq) { this.db.prepare('DELETE FROM pending WHERE seq = ?').run(seq); }

  prune(before) {
    this.db.prepare('DELETE FROM routes WHERE saved_at < ?').run(before);
    this.db.prepare('DELETE FROM people WHERE saved_at < ?').run(before);
    this.db.prepare('DELETE FROM sent WHERE saved_at < ?').run(before);
    for (const entry of fs.readdirSync(this.mediaDirectory, { withFileTypes: true })) {
      const filename = path.join(this.mediaDirectory, entry.name);
      if (entry.isFile() && fs.statSync(filename).mtimeMs < before) fs.rmSync(filename);
    }
  }

  close() { if (this.db) { this.db.close(); this.db = null; } }
}
