// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The primary input already has activities_inbound. Index only additional
// members of an explicit batch. Retain the same JSON guard on older databases.
export function batchMembers(row) {
  return `json_each(CASE WHEN json_valid(${row}.detail_json) THEN
    CASE WHEN json_type(${row}.detail_json, '$.inboundSeqs') = 'array' THEN ${row}.detail_json END
    END, '$.inboundSeqs')`;
}

// json_each returns the integers 1 and 0 for booleans too. Check the
// original JSON type before treating a value as a message sequence.
export const numericMember = `m.type IN ('integer','real') AND m.value BETWEEN 1 AND 9007199254740991
  AND m.value = CAST(m.value AS INTEGER)`;

const kinds = "('agent.turn_started','agent.steered','agent.turn_completed','inbox.delivered')";
function members(row) {
  return `SELECT DISTINCT m.value AS inbound_seq, ${row}.id AS activity_id
    FROM ${row === 'a' ? 'activities a CROSS JOIN ' : ''}${batchMembers(row)} m
    WHERE ${row}.kind IN ${kinds} AND ${numericMember}
      AND m.value IS NOT ${row}.inbound_seq`;
}

export function createBatchTable(schema = 'main') {
  return `CREATE TABLE ${schema}.activity_batch_members (
    inbound_seq INTEGER NOT NULL,
    activity_id INTEGER NOT NULL,
    PRIMARY KEY (inbound_seq, activity_id)
  ) WITHOUT ROWID`;
}
export const batchBackfill = members('a');

// Called inside BEGIN IMMEDIATE. Readers see either the old schema or the
// complete index. Triggers keep it current even across daemon downgrades.
export function migrateActivityBatches(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activity_batch_members'").get()) return;
  db.exec(`
    ${createBatchTable()};
    INSERT INTO activity_batch_members ${batchBackfill};
    CREATE INDEX activity_batch_by_id ON activity_batch_members(activity_id);
    CREATE TRIGGER activity_batch_insert AFTER INSERT ON activities WHEN NEW.kind IN ${kinds}
    BEGIN
      INSERT INTO activity_batch_members ${members('NEW')};
    END;
    CREATE TRIGGER activity_batch_update AFTER UPDATE OF id, kind, inbound_seq, detail_json ON activities
    WHEN OLD.kind IN ${kinds} OR NEW.kind IN ${kinds}
    BEGIN
      DELETE FROM activity_batch_members WHERE activity_id = OLD.id;
      INSERT INTO activity_batch_members ${members('NEW')};
    END;
    CREATE TRIGGER activity_batch_delete AFTER DELETE ON activities WHEN OLD.kind IN ${kinds}
    BEGIN
      DELETE FROM activity_batch_members WHERE activity_id = OLD.id;
    END;
  `);
}
