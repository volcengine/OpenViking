// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { isActivityEvidence } from '../../../daemon/src/activity.mjs';
import { hasBatchInput, matchesInput } from './router-batch.mjs';
import { clip, marks, parseJson, withDatabase } from './instance.mjs';

// Activity trace: the daemon's activities journal, row by row, for the page
// that shows what the router did in each turn (thinking, tool calls, notes,
// deliveries). The page groups rows into turns; this only reads and trims.
const ACTIVITY_PAGE = 200;
const ACTIVITY_FOCUS_MAX = 800;
const ACTIVITY_TEXT_CHARS = 6_000;
// memory.attached comes with every line; the memory page shows it.
const ACTIVITY_HIDDEN = ['message.duplicate', 'agent.tool_waiting', 'agent.ov_plugin_loaded', 'memory.attached'];

function trimDetail(value, depth = 0, kind) {
  if (typeof value === 'string') return clip(value, ACTIVITY_TEXT_CHARS);
  if (Array.isArray(value)) return depth > 3 ? [] : value.slice(0, 50).map((item) => trimDetail(item, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 3) return {};
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [
      key, isActivityEvidence(kind, key, item) ? item : trimDetail(item, depth + 1),
    ]));
  }
  return value;
}

function chatOfConversation(convKey) {
  const key = parseJson(convKey ?? '', null);
  return Array.isArray(key) && typeof key[3] === 'string' ? { source: key[0], chatId: key[3] } : null;
}

function activityView(row, chat, names) {
  const detail = parseJson(row.detail_json, null) ?? {};
  const known = chat ? names.get(chat.chatId) : null;
  return {
    id: row.id,
    kind: row.kind,
    category: row.category,
    severity: row.severity,
    title: row.title,
    summary: clip(row.summary, ACTIVITY_TEXT_CHARS),
    status: row.status,
    inboundSeq: row.inbound_seq,
    outboxId: row.outbox_id,
    sourceType: row.source_type,
    sourceName: known?.name ?? row.source_name ?? null,
    chatId: chat?.chatId ?? null,
    source: chat?.source ?? null,
    at: row.occurred_at_ms,
    detail: trimDetail(detail, 0, row.kind),
  };
}

// The id window of the turn that took `seq` up: from its message to the turn
// that finished with it in its batch (or the newest row while it still runs).
function focusWindow(reader, seq) {
  const extra = reader.has('activity_batch_members')
    ? 'a.id IN (SELECT activity_id FROM activity_batch_members WHERE inbound_seq = ?)'
    : hasBatchInput;
  const first = reader.get(`SELECT MIN(id) AS id FROM (
    SELECT MIN(id) AS id FROM ${reader.activityIndex} WHERE inbound_seq = ?
    UNION ALL
    SELECT MIN(a.id) FROM activities a WHERE a.kind IN ('agent.turn_started','agent.steered')
      AND ${extra}
  )`, seq, seq)?.id;
  if (first == null) return null;
  const end = reader.get(`SELECT a.id FROM activities a WHERE a.kind = 'agent.turn_completed' AND a.id >= ?
    AND ${matchesInput(reader)}
    ORDER BY a.id LIMIT 1`, first, seq, seq);
  const start = reader.get(`
    SELECT MAX(id) AS id FROM activities WHERE kind = 'agent.turn_started' AND id <= ?
      AND id > COALESCE((SELECT MAX(id) FROM activities WHERE kind='agent.turn_completed' AND id < ?), 0)`,
    end?.id ?? first, end?.id ?? first)?.id;
  const from = Math.min(first, start ?? first);
  return { from, to: end?.id ?? null };
}

function inputWindow(reader, seq, input) {
  const row = reader.get(`SELECT id, kind FROM activities a
    WHERE id = ? AND kind IN ('agent.turn_started','agent.steered')
      AND (? IS NULL OR a.inbound_seq = ? OR ${hasBatchInput})`,
    input, seq, seq, seq);
  if (!row) return null;
  const start = reader.get("SELECT id, kind FROM activities WHERE id <= ? AND kind IN ('agent.turn_started','agent.turn_completed') ORDER BY id DESC LIMIT 1", row.id);
  const end = reader.get("SELECT id, kind FROM activities WHERE id > ? AND kind IN ('agent.turn_started','agent.turn_completed') ORDER BY id LIMIT 1", row.id);
  return { from: start?.kind === 'agent.turn_started' ? start.id : row.id,
    to: end?.kind === 'agent.turn_started' ? end.id - 1 : end?.id ?? null };
}

export function readActivity(agent, { before = null, after = null, seq = null, input = null, limit = ACTIVITY_PAGE } = {}) {
  return withDatabase(agent, (reader) => {
    const hidden = `kind NOT IN (${marks(ACTIVITY_HIDDEN)})`;
    let rows;
    let focus = null;
    let nextBefore = null;
    if (seq != null || input != null) {
      focus = input == null ? focusWindow(reader, seq) : inputWindow(reader, seq, input);
      if (!focus) return { activities: [], nextBefore: null, focus: { seq, missing: true } };
      rows = reader.all(`
        SELECT * FROM activities WHERE id >= ? AND id <= COALESCE(?, 9223372036854775807) AND ${hidden}
        ORDER BY id LIMIT ?`, focus.from, focus.to, ...ACTIVITY_HIDDEN, ACTIVITY_FOCUS_MAX);
      const truncated = rows.length >= ACTIVITY_FOCUS_MAX;
      if (input != null && truncated && !rows.some((row) => row.id === input)) {
        // Keep a long turn inspectable even if the requested input arrived
        // after the first page of activities.
        rows = reader.all(`SELECT * FROM activities WHERE id >= ? AND id <= COALESCE(?, 9223372036854775807) AND ${hidden}
          ORDER BY id LIMIT ?`, input, focus.to, ...ACTIVITY_HIDDEN, ACTIVITY_FOCUS_MAX);
        focus.from = input;
      }
      focus = { seq, ...focus, truncated };
    } else if (after != null) {
      rows = reader.all(`SELECT * FROM activities WHERE id > ? AND ${hidden} ORDER BY id LIMIT ?`,
        after, ...ACTIVITY_HIDDEN, limit);
    } else {
      const page = reader.all(`
        SELECT * FROM activities WHERE ${before == null ? '' : 'id < ? AND '}${hidden}
        ORDER BY id DESC LIMIT ?`, ...(before == null ? [] : [before]), ...ACTIVITY_HIDDEN, limit + 1);
      if (page.length > limit) nextBefore = page[limit - 1].id;
      rows = page.slice(0, limit).reverse();
    }
    const seqs = [...new Set(rows.map((row) => row.inbound_seq).filter((value) => value != null))];
    const chats = new Map(reader.all(`
      SELECT seq, chat_id, source FROM connector_events WHERE chat_id IS NOT NULL AND seq IN (${marks(seqs)})`, ...seqs)
      .map((row) => [row.seq, { chatId: row.chat_id, source: row.source }]));
    const sources = rows.map(row => chatOfConversation(row.conv_key) ?? chats.get(row.inbound_seq));
    const ids = [...new Set(sources.map(chat => chat?.chatId).filter(id => id != null))];
    const names = new Map(reader.all(`SELECT chat_id, name FROM chat_sources
      WHERE name IS NOT NULL AND chat_id IN (${marks(ids)})`, ...ids).map(row => [row.chat_id, row]));
    return {
      activities: rows.map((row, index) => activityView(row, sources[index], names)),
      nextBefore,
      focus,
    };
  });
}
