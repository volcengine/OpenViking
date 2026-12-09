// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { batchMembers } from './router-batch.mjs';
import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { contextEstimate, currentEpochOf, routerSettings } from './status.mjs';

// Activity trace: the daemon's activities journal, row by row, for the page
// that shows what the router did in each turn (thinking, tool calls, notes,
// deliveries). The page groups rows into turns; this only reads and trims.
const ACTIVITY_PAGE = 200;
const ACTIVITY_FOCUS_MAX = 800;
const ACTIVITY_TEXT_CHARS = 6_000;
// memory.attached comes with every line; the memory page shows it.
const ACTIVITY_HIDDEN = ['message.duplicate', 'agent.tool_waiting', 'agent.ov_plugin_loaded', 'memory.attached'];

function trimDetail(value, depth = 0) {
  if (typeof value === 'string') return clip(value, ACTIVITY_TEXT_CHARS);
  if (Array.isArray(value)) return depth > 3 ? [] : value.slice(0, 50).map((item) => trimDetail(item, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 3) return {};
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, trimDetail(item, depth + 1)]));
  }
  return value;
}

function chatOfConversation(convKey) {
  const key = parseJson(convKey ?? '', null);
  return Array.isArray(key) && typeof key[3] === 'string' ? { source: key[0], chatId: key[3] } : null;
}

function activityView(row, chats, names) {
  const detail = parseJson(row.detail_json, null) ?? {};
  const chat = chatOfConversation(row.conv_key) ?? chats.get(row.inbound_seq) ?? null;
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
    connector: chat?.connector ?? chat?.source ?? null,
    at: row.occurred_at_ms,
    detail: trimDetail(detail),
  };
}

// The id window of the turn that took `seq` up: from its message to the turn
// that finished with it in its batch (or the newest row while it still runs).
function focusWindow(reader, seq) {
  const first = reader.get(`SELECT MIN(id) AS id FROM (
    SELECT MIN(id) AS id FROM activities WHERE inbound_seq = ?
    UNION ALL
    SELECT MIN(a.id) FROM activities a WHERE a.kind IN ('agent.turn_started','agent.steered')
      AND EXISTS (SELECT 1 FROM ${batchMembers} m WHERE m.value = ?)
  )`, seq, seq)?.id;
  if (first == null) return null;
  const end = reader.get(`SELECT a.id FROM activities a WHERE a.kind = 'agent.turn_completed' AND a.id >= ?
    AND (a.inbound_seq = ? OR EXISTS (SELECT 1 FROM ${batchMembers} m WHERE m.value = ?))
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
      AND (? IS NULL OR a.inbound_seq = ? OR EXISTS (SELECT 1 FROM ${batchMembers} m WHERE m.value = ?))`,
    input, seq, seq, seq);
  if (!row) return null;
  const start = reader.get("SELECT id, kind FROM activities WHERE id <= ? AND kind IN ('agent.turn_started','agent.turn_completed') ORDER BY id DESC LIMIT 1", row.id);
  const end = reader.get("SELECT id, kind FROM activities WHERE id > ? AND kind IN ('agent.turn_started','agent.turn_completed') ORDER BY id LIMIT 1", row.id);
  return { from: start?.kind === 'agent.turn_started' ? start.id : row.id,
    to: end?.kind === 'agent.turn_started' ? end.id - 1 : end?.id ?? null };
}

export function readActivity(agent, { before = null, after = null, since = null, seq = null, input = null, limit = ACTIVITY_PAGE } = {}) {
  return withDatabase(agent, (reader) => {
    const hidden = `kind NOT IN (${marks(ACTIVITY_HIDDEN)})`;
    let rows;
    let focus = null;
    let nextBefore = null;
    if (seq != null || input != null) {
      focus = input == null ? focusWindow(reader, seq) : inputWindow(reader, seq, input);
      if (!focus) return { activities: [], nextBefore: null, focus: { seq, missing: true } };
      rows = reader.all(`
        SELECT * FROM activities WHERE id >= ? AND (? IS NULL OR id <= ?) AND ${hidden}
        ORDER BY id LIMIT ?`, focus.from, focus.to, focus.to, ...ACTIVITY_HIDDEN, ACTIVITY_FOCUS_MAX);
      const truncated = rows.length >= ACTIVITY_FOCUS_MAX;
      if (input != null && truncated && !rows.some((row) => row.id === input)) {
        // Keep a long turn inspectable even if the requested input arrived
        // after the first page of activities.
        rows = reader.all(`SELECT * FROM activities WHERE id >= ? AND (? IS NULL OR id <= ?) AND ${hidden}
          ORDER BY id LIMIT ?`, input, focus.to, focus.to, ...ACTIVITY_HIDDEN, ACTIVITY_FOCUS_MAX);
        focus.from = input;
      }
      focus = { seq, ...focus, truncated };
    } else if (after != null) {
      rows = reader.all(`SELECT * FROM activities WHERE id > ? AND ${hidden} ORDER BY id LIMIT ?`,
        after, ...ACTIVITY_HIDDEN, limit);
    } else if (since != null) {
      const page = reader.all(`
        SELECT * FROM activities WHERE occurred_at_ms >= ? AND ${hidden}
        ORDER BY occurred_at_ms DESC, id DESC LIMIT ?`, since, ...ACTIVITY_HIDDEN, limit + 1);
      if (page.length > limit) {
        rows = page.slice(0, limit).reverse();
        nextBefore = rows[0].id;
      } else {
        rows = page.reverse();
        if (rows.length > 0) {
          const older = reader.get(`SELECT id FROM activities WHERE id < ? AND ${hidden} ORDER BY id DESC LIMIT 1`, rows[0].id, ...ACTIVITY_HIDDEN);
          if (older) nextBefore = rows[0].id;
        } else {
          const older = reader.get(`SELECT id FROM activities WHERE ${hidden} ORDER BY id DESC LIMIT 1`, ...ACTIVITY_HIDDEN);
          if (older) nextBefore = older.id + 1;
        }
      }
    } else {
      const page = reader.all(`
        SELECT * FROM activities WHERE (? IS NULL OR id < ?) AND ${hidden}
        ORDER BY id DESC LIMIT ?`, before, before, ...ACTIVITY_HIDDEN, limit + 1);
      if (page.length > limit) nextBefore = page[limit - 1].id;
      rows = page.slice(0, limit).reverse();
    }
    const seqs = [...new Set(rows.map((row) => row.inbound_seq).filter((value) => value != null))];
    const hasConnector = reader.hasColumn('connector_events', 'connector_instance');
    const chats = new Map(seqs.length && reader.has('connector_events') ? reader.all(`
      SELECT seq, chat_id, source, ${hasConnector ? 'connector_instance' : 'source'} AS connector
      FROM connector_events WHERE chat_id IS NOT NULL AND seq IN (${marks(seqs)})`, ...seqs)
      .map((row) => [row.seq, { chatId: row.chat_id, source: row.source, connector: row.connector ?? row.source }]) : []);
    const names = new Map(reader.has('chat_sources')
      ? reader.all('SELECT chat_id, name FROM chat_sources WHERE name IS NOT NULL').map((row) => [row.chat_id, row])
      : []);
    let summary = {};
    if (after == null && seq == null && input == null && reader.has('meta')) {
      const router = routerSettings(reader);
      const currentEpoch = currentEpochOf(reader, router);
      const rawContext = contextEstimate(reader);
      const context = rawContext && (rawContext.epoch == null || currentEpoch == null || rawContext.epoch === currentEpoch) ? rawContext : null;
      summary = { router, currentEpoch, context };
    }
    return {
      activities: rows.map((row) => activityView(row, chats, names)),
      nextBefore,
      focus,
      ...summary,
    };
  });
}
