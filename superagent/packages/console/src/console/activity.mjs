// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { batchMembers } from './router-batch.mjs';
import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { contextEstimate, currentEpochOf, routerSettings } from './status.mjs';
import { messageText, outboxText } from './text.mjs';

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

function eventActorName(eventJson) {
  const raw = parseJson(eventJson ?? '', null);
  const name = raw?.actor?.name ?? raw?.sender?.name ?? raw?.from?.name ?? null;
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : null;
}

function collectSendersFromInput(input, msgIds, eventIds, byMsg, byEvent) {
  if (typeof input !== 'string') return;
  for (const line of input.split('\n')) {
    if (!line.startsWith('[')) continue;
    const close = line.indexOf(']');
    if (close < 2) continue;
    const head = line.slice(1, close);
    const fromMatch = /\bfrom=([^\s\]]+)/.exec(head);
    if (!fromMatch) continue;
    const sender = fromMatch[1].slice(0, 64);
    const msgMatch = /\b(?:message_id|msg)=([^\s\]]+)/.exec(head);
    if (msgMatch && msgIds.has(msgMatch[1]) && !byMsg.has(msgMatch[1])) byMsg.set(msgMatch[1], sender);
    const evMatch = /\bevent=([^\s\]]+)/.exec(head);
    if (evMatch && eventIds.has(evMatch[1]) && !byEvent.has(evMatch[1])) byEvent.set(evMatch[1], sender);
  }
}

function activityView(row, detail, chats, names, outboxMap, inboundMap) {
  const chat = chatOfConversation(row.conv_key) ?? chats.get(row.inbound_seq) ?? null;
  const known = chat ? names.get(chat.chatId) : null;
  const inbound = row.inbound_seq != null ? inboundMap.get(row.inbound_seq) ?? null : null;
  const box = row.outbox_id != null ? outboxMap.get(row.outbox_id) ?? null : null;
  const action = row.kind.startsWith('delivery.') ? (box?.action ?? detail.action ?? null) : null;
  const payload = box ? parseJson(box.payload_json ?? '', {}) : null;
  const reaction = action === 'message.react'
    ? String(payload?.emoji_type ?? row.summary ?? '').replace(/^\[reaction |\]$/g, '') || null
    : null;
  const replyText = row.kind.startsWith('delivery.') && action !== 'message.react' && row.kind !== 'delivery.silent'
    ? clip(outboxText(payload) || row.summary, ACTIVITY_TEXT_CHARS)
    : null;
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
    sourceType: row.source_type ?? inbound?.chatType ?? null,
    sourceName: known?.name ?? row.source_name ?? inbound?.chatName ?? null,
    chatId: chat?.chatId ?? inbound?.chatId ?? null,
    source: chat?.source ?? inbound?.source ?? null,
    connector: chat?.connector ?? chat?.source ?? inbound?.connector ?? null,
    at: row.occurred_at_ms,
    detail: trimDetail(detail),
    ...(row.kind === 'message.received' && inbound ? { sender: inbound.sender, messageType: inbound.messageType, text: inbound.text } : {}),
    ...(row.kind.startsWith('delivery.') ? { action, replyText, reaction } : {}),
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
    const details = new Map();
    const seqSet = new Set();
    const outboxIds = new Set();
    const taskIdSet = new Set();
    for (const row of rows) {
      const parsed = parseJson(row.detail_json, null);
      const detail = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      details.set(row.id, detail);
      if (row.inbound_seq != null) seqSet.add(row.inbound_seq);
      if (Array.isArray(detail.inboundSeqs)) {
        for (const s of detail.inboundSeqs) {
          const num = Number(s);
          if (Number.isFinite(num)) seqSet.add(num);
        }
      }
      if (row.outbox_id != null) outboxIds.add(row.outbox_id);
      const taskRef = typeof detail.task === 'string' ? detail.task : (typeof detail.taskId === 'string' ? detail.taskId : null);
      if (taskRef && /^t\d{1,6}$/.test(taskRef)) taskIdSet.add(taskRef);
      if (typeof detail.input === 'string') {
        for (const m of detail.input.matchAll(/\btask=(t\d{1,6})\b/g)) taskIdSet.add(m[1]);
      }
    }
    const seqs = [...seqSet];
    const names = new Map(reader.has('chat_sources')
      ? reader.all('SELECT chat_id, name FROM chat_sources WHERE name IS NOT NULL').map((row) => [row.chat_id, row])
      : []);
    const chats = new Map();
    const inboundMap = new Map();
    if (seqs.length && reader.has('connector_events')) {
      const hasCol = (col) => reader.hasColumn('connector_events', col);
      const cols = [
        'seq',
        hasCol('chat_id') ? 'chat_id' : 'NULL AS chat_id',
        hasCol('source') ? 'source' : 'NULL AS source',
        hasCol('connector_instance') ? 'connector_instance AS connector' : (hasCol('source') ? 'source AS connector' : 'NULL AS connector'),
        hasCol('chat_type') ? 'chat_type' : 'NULL AS chat_type',
        hasCol('content') ? 'content' : 'NULL AS content',
        hasCol('message_type') ? 'message_type' : 'NULL AS message_type',
        hasCol('sender_type') ? 'sender_type' : 'NULL AS sender_type',
        hasCol('message_id') ? 'message_id' : 'NULL AS message_id',
        hasCol('event_id') ? 'event_id' : 'NULL AS event_id',
        hasCol('mentions_json') ? 'mentions_json' : 'NULL AS mentions_json',
        hasCol('event_json') ? 'event_json' : 'NULL AS event_json',
        hasCol('create_time_ms') ? 'create_time_ms' : 'NULL AS create_time_ms',
        hasCol('received_at_ms') ? 'received_at_ms' : 'NULL AS received_at_ms',
      ];
      const eventRows = reader.all(`SELECT ${cols.join(', ')} FROM connector_events WHERE seq IN (${marks(seqs)})`, ...seqs);
      const msgIds = new Set(eventRows.map((row) => row.message_id).filter(Boolean));
      const eventIds = new Set(eventRows.map((row) => row.event_id).filter(Boolean));
      const sendersByMsg = new Map();
      const sendersByEvent = new Map();
      for (const row of rows) {
        if (row.kind === 'agent.turn_started' || row.kind === 'agent.steered') {
          collectSendersFromInput(details.get(row.id)?.input, msgIds, eventIds, sendersByMsg, sendersByEvent);
        }
      }
      for (const row of eventRows) {
        const connector = row.connector ?? row.source ?? null;
        if (row.chat_id) chats.set(row.seq, { chatId: row.chat_id, source: row.source, connector });
        const sender = (row.message_id ? sendersByMsg.get(row.message_id) : null)
          ?? (row.event_id ? sendersByEvent.get(row.event_id) : null)
          ?? eventActorName(row.event_json)
          ?? (row.sender_type === 'app' ? 'Bot' : null);
        const chatName = row.chat_id ? names.get(row.chat_id)?.name ?? null : null;
        inboundMap.set(row.seq, {
          seq: row.seq,
          at: row.create_time_ms ?? row.received_at_ms ?? null,
          sender,
          text: messageText(row, ACTIVITY_TEXT_CHARS),
          messageType: row.message_type ?? null,
          chatId: row.chat_id ?? null,
          source: row.source ?? null,
          connector,
          chatType: row.chat_type ?? null,
          chatName,
        });
      }
    }
    const outboxMap = new Map(outboxIds.size && reader.has('outbox')
      ? reader.all(`SELECT id, action, payload_json FROM outbox WHERE id IN (${marks([...outboxIds])})`, ...outboxIds)
        .map((row) => [row.id, row])
      : []);
    const tasks = {};
    if (taskIdSet.size && reader.has('tasks')) {
      const hasRuntime = reader.hasColumn('tasks', 'runtime');
      for (const row of reader.all(
        `SELECT id, title, status, ${hasRuntime ? 'runtime' : 'NULL AS runtime'} FROM tasks WHERE id IN (${marks([...taskIdSet])})`,
        ...taskIdSet,
      )) {
        tasks[row.id] = { id: row.id, title: row.title, status: row.status, runtime: row.runtime ?? null };
      }
    }
    const decisions = {};
    if (seqs.length && reader.has('decisions')) {
      const hasCovered = reader.hasColumn('decisions', 'covered_by') && reader.has('connector_events') && reader.hasColumn('connector_events', 'event_id');
      const dRows = hasCovered
        ? reader.all(`
            SELECT d.seq, d.outcome, d.decided_at_ms, c.seq AS covered_by_seq
            FROM decisions d LEFT JOIN connector_events c ON c.event_id = d.covered_by
            WHERE d.seq IN (${marks(seqs)})`, ...seqs)
        : reader.all(`SELECT seq, outcome, decided_at_ms, NULL AS covered_by_seq FROM decisions WHERE seq IN (${marks(seqs)})`, ...seqs);
      for (const row of dRows) {
        decisions[row.seq] = { outcome: row.outcome, decidedAt: row.decided_at_ms, coveredBySeq: row.covered_by_seq ?? null };
      }
    }
    const queuedSeqs = seqs.length && reader.has('inbox_pending')
      ? reader.all(`SELECT seq FROM inbox_pending WHERE seq IN (${marks(seqs)})`, ...seqs).map((row) => row.seq)
      : [];
    const inbound = Object.fromEntries(inboundMap);
    let summary = {};
    if (after == null && seq == null && input == null && reader.has('meta')) {
      const router = routerSettings(reader);
      const currentEpoch = currentEpochOf(reader, router);
      const rawContext = contextEstimate(reader);
      const context = rawContext && (rawContext.epoch == null || currentEpoch == null || rawContext.epoch === currentEpoch) ? rawContext : null;
      summary = { router, currentEpoch, context };
    }
    return {
      activities: rows.map((row) => activityView(row, details.get(row.id), chats, names, outboxMap, inboundMap)),
      nextBefore,
      focus,
      tasks,
      decisions,
      queuedSeqs,
      inbound,
      ...summary,
    };
  });
}
