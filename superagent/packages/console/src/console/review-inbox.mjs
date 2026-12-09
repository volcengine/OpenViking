// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { parseJson, withDatabase } from './instance.mjs';
import { batchMembers } from './router-batch.mjs';
import { messageText } from './text.mjs';

function field(value, limit = 6000) {
  if (value == null) return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const text = redactSensitive(raw);
  return { text: text.slice(0, limit), clipped: text.length > limit };
}

function message(row) {
  const event = parseJson(row.event_json, {});
  return {
    source: 'connector_events', seq: row.seq, eventId: row.event_id, messageId: row.message_id,
    parentId: row.parent_id, rootId: row.thread_root_id ?? row.root_id, threadId: row.thread_id,
    at: row.create_time_ms || row.received_at_ms, knownAt: row.received_at_ms,
    sender: event?.actor?.name ?? null, senderId: row.sender_id, senderType: row.sender_type,
    messageType: row.message_type, status: row.status, filterReason: row.filter_reason, listen: row.listen,
    mentions: parseJson(row.mentions_json, []), content: field(messageText(row), 360),
  };
}

const promptKinds = "a.kind IN ('agent.turn_started','agent.steered')";

const REVIEW_PAGE = 30;

// IM first: find a conversation or topic, then choose any observed input. A
// held or filtered input is still visible even when it never reached Router.
export function readReviewInbox(agent, { before = null, connector = null, chat = null, thread = null } = {}) {
  return withDatabase(agent, (reader) => {
    const named = reader.has('chat_sources');
    const chatName = named ? '(SELECT name FROM chat_sources WHERE chat_id=e.chat_id)' : 'NULL';
    if (!chat) {
      const rows = reader.all(`
        SELECT e.source, e.connector_instance AS connector, e.chat_id AS chat, NULLIF(e.thread_id,'') AS thread,
          e.chat_type AS chatType, ${chatName} AS name, MAX(e.seq) AS seq, MIN(e.seq) AS firstSeq, COUNT(*) AS count
        FROM connector_events e
        WHERE e.kind='message.created' AND e.chat_id IS NOT NULL AND e.chat_id!=''
        GROUP BY e.connector_instance, e.chat_id, NULLIF(e.thread_id,'')
        HAVING MAX(e.seq)<COALESCE(?, 9223372036854775807)
        ORDER BY seq DESC LIMIT ?
      `, before, REVIEW_PAGE + 1);
      const scopes = rows.slice(0, REVIEW_PAGE).map(({ firstSeq, ...scope }) => {
        if (scope.thread) {
          const first = reader.get('SELECT content, mentions_json, message_type FROM connector_events WHERE seq=?', firstSeq);
          scope.threadPreview = field(messageText(first).replace(/\s+/g, ' '), 56)?.text;
        }
        return scope;
      });
      return { scopes, nextBefore: rows.length > REVIEW_PAGE ? rows[REVIEW_PAGE - 1].seq : null };
    }
    const rows = reader.all(`
      SELECT e.*, d.outcome AS ledger, d.covered_by AS coveredBy,
        (EXISTS(SELECT 1 FROM activities a WHERE a.inbound_seq=e.seq AND ${promptKinds})
          OR e.seq IN (SELECT m.value FROM activities a, ${batchMembers} m WHERE ${promptKinds})) AS routerInput,
        EXISTS(SELECT 1 FROM activities a WHERE a.inbound_seq=e.seq AND a.kind='agent.decision_missing') AS missingDecision
      FROM connector_events e LEFT JOIN decisions d ON d.connector_instance=e.connector_instance AND d.event_id=e.event_id
      WHERE e.kind='message.created' AND e.connector_instance=? AND e.chat_id=?
        AND NULLIF(e.thread_id,'') IS ? AND e.seq<COALESCE(?,9223372036854775807)
      ORDER BY e.seq DESC LIMIT ?
    `, connector, chat, thread, before, REVIEW_PAGE + 1);
    const hasTasks = reader.has('task_inputs') && reader.has('task_rounds') && reader.has('tasks');
    const entries = rows.slice(0, REVIEW_PAGE).map((row) => ({
      ...message(row), ledger: row.ledger, coveredBy: row.coveredBy,
      routerInput: Boolean(row.routerInput), missingDecision: Boolean(row.missingDecision),
      workers: hasTasks ? reader.all(`
        SELECT task_id AS id FROM task_inputs WHERE seq=?
        UNION SELECT task_id AS id FROM task_rounds WHERE origin_seq=?
        UNION SELECT id FROM tasks WHERE origin_seq=?
        ORDER BY id LIMIT 12
      `, row.seq, row.seq, row.seq).map(({ id }) => id) : [],
    }));
    return { entries, nextBefore: rows.length > REVIEW_PAGE ? entries.at(-1).seq : null };
  });
}
