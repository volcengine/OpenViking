// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { hasReviewIndexes, reviewIndexes } from '../../../daemon/src/review-indexes.mjs';
import { batchBackfill, createBatchTable } from '../../../daemon/src/activity-batches.mjs';

// Frozen exports often only index the row IDs. Project the routing fields
// needed to choose a page, leaving bodies, payloads and sender data in the
// original. Keep the source tables read-only and support older schemas.
const projections = {
  connector_events: {
    seq: 'INTEGER PRIMARY KEY', connector_instance: 'TEXT', source: 'TEXT', kind: 'TEXT', chat_id: 'TEXT',
    chat_type: 'TEXT', thread_id: 'TEXT', thread_root_id: 'TEXT', root_id: 'TEXT', message_id: 'TEXT',
    create_time_ms: 'INTEGER', received_at_ms: 'INTEGER',
  },
  outbox: {
    id: 'INTEGER PRIMARY KEY', connector: 'TEXT', action: 'TEXT', status: 'TEXT', chat_id: 'TEXT', conv_key: 'TEXT',
    inbound_seq: 'INTEGER', remote_message_id: 'TEXT', sent_at_ms: 'INTEGER', created_at_ms: 'INTEGER',
  },
};

function hasColumns(db, table, columns) {
  const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  return columns.every(key => present.has(key));
}

// Exporters can rename indexes. Any non-partial index beginning with
// inbound_seq supports these lookups, including a WITHOUT ROWID primary key.
function hasInputIndex(db, table) {
  return Boolean(db.prepare(`SELECT 1 FROM pragma_index_list(?) i
    JOIN pragma_index_info(i.name) c ON c.seqno=0
    WHERE i.partial=0 AND c.name='inbound_seq' LIMIT 1`).get(table));
}

function indexActivities(db) {
  // Look up direct inputs by sequence and batch members by activity id.
  // Leave the full detail JSON in the source, even for large archives.
  db.exec(`CREATE TEMP TABLE review_activities(id INTEGER PRIMARY KEY, inbound_seq INTEGER, kind TEXT);
    INSERT INTO review_activities SELECT id, inbound_seq, kind FROM main.activities;
    CREATE INDEX temp.review_activities_inbound ON review_activities(inbound_seq)
      WHERE inbound_seq IS NOT NULL`);
}

function indexScopes(db) {
  const tables = Object.entries(projections);
  if (!tables.every(([table, columns]) => hasColumns(db, table, Object.keys(columns)))) return;
  for (const [table, columns] of tables) {
    const names = Object.keys(columns);
    // Keep the narrow projection separate from the original table, even
    // when a query needs a message body and falls back to the full row.
    db.exec(`CREATE TEMP TABLE review_${table} (${names.map(name => name + ' ' + columns[name]).join(',')});
      INSERT INTO review_${table} SELECT ${names.join(',')} FROM main.${table}`);
  }
  db.exec(`CREATE INDEX temp.connector_events_message_seq ON review_connector_events(message_id, seq);
    CREATE INDEX temp.outbox_remote_message ON review_outbox(remote_message_id);
    ${reviewIndexes('review_')}`);
}

function indexPrompts(db) {
  if (!hasColumns(db, 'activities', ['occurred_at_ms'])) return;
  // An archive page can span weeks. Use a chat hint to avoid loading other
  // chats' prompt bodies for the speaker fallback. Zero keeps ambiguous rows
  // in every search. Never persist a token from a prompt as an identifier.
  db.exec(`CREATE TEMP TABLE prompt_chats(id INTEGER PRIMARY KEY, chat_id TEXT);
    INSERT INTO prompt_chats VALUES(0,NULL);
    CREATE TEMP TABLE prompt_times(id INTEGER PRIMARY KEY, occurred_at_ms INTEGER, chat_hint INTEGER)`);
  if (hasColumns(db, 'connector_events', ['chat_id'])) {
    db.exec('INSERT INTO prompt_chats(chat_id) SELECT DISTINCT chat_id FROM connector_events WHERE chat_id IS NOT NULL');
  }
  const known = new Map(db.prepare('SELECT * FROM prompt_chats').all().map(row => [row.chat_id, row.id]));
  const add = db.prepare('INSERT INTO prompt_times VALUES (?, ?, ?)');
  // Reading these large bodies as bytes avoids per-row text conversion
  // in the SQLite binding. Older exports may use UTF-16.
  const decoder = new TextDecoder(db.prepare('PRAGMA main.encoding').get().encoding);
  for (const row of db.prepare(`SELECT id, occurred_at_ms,
      CASE WHEN typeof(detail_json)='text' THEN CAST(detail_json AS BLOB) END AS body
    FROM activities WHERE kind IN ('agent.turn_started','agent.steered')`).iterate()) {
    let hint;
    if (row.body) {
      const detail = decoder.decode(row.body);
      for (const tag of detail.matchAll(/chat=/ig)) {
        const chat = /^[^\s\]]+/.exec(detail.slice(tag.index + tag[0].length))?.[0];
        const id = known.get(chat);
        if (!id || (hint && id !== hint)) { hint = 0; break; }
        hint = id;
      }
      if (hint == null) continue;
    }
    add.run(row.id, row.occurred_at_ms, hint ?? 0);
  }
  db.exec('CREATE INDEX temp.archive_prompt_time ON prompt_times(chat_hint, occurred_at_ms)');
}

// SQLite owns these TEMP tables. Large projections can spill to anonymous
// files that the OS reclaims even when the console is killed mid-build.
// The source itself is read-only throughout, including during construction.
export function archiveIndex(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'), { readOnly: true });
  try {
    if (!hasColumns(db, 'activities', ['id', 'kind', 'detail_json', 'inbound_seq'])) {
      db.close();
      return null;
    }
    // A table-only export may retain the batch rows but omit every
    // secondary index. Check each access path independently.
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name));
    const batches = hasColumns(db, 'activity_batch_members', ['activity_id'])
      && hasInputIndex(db, 'activity_batch_members');
    const inputs = hasInputIndex(db, 'activities');
    const scopes = hasReviewIndexes(indexes)
      && indexes.has('connector_events_message_seq') && indexes.has('outbox_remote_message');
    const prompts = indexes.has('activities_prompt_time');
    if (batches && inputs && scopes && prompts) {
      db.close();
      return null;
    }
    db.exec(`PRAGMA busy_timeout = 2000; PRAGMA cache_size = -16000; PRAGMA temp_store = FILE;
      BEGIN`);
    if (!batches) {
      db.exec(`${createBatchTable('temp')};
        INSERT INTO temp.activity_batch_members ${batchBackfill}`);
    }
    if (!inputs) indexActivities(db);
    if (!scopes) indexScopes(db);
    if (!prompts) indexPrompts(db);
    db.exec('COMMIT; PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
