// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Chats: what each chat looks like from this instance, from the messages its
// connectors delivered (connector_events) and what the bot sent there
// (outbox). Only what the bot received or sent is here, not the chat's full
// history.

import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { messageText, outboxText } from './text.mjs';

const WEEK_MS = 7 * 86_400_000;
// What counts as something the bot said in a chat.
const SAID = "action IN ('message.send', 'message.reply') AND status IN ('SENT', 'UNCERTAIN')";
const CREATED = "kind = 'message.created'";
const EVENT_AT = 'COALESCE(create_time_ms, received_at_ms)';
const SENT_AT = 'COALESCE(sent_at_ms, created_at_ms)';

// Names come from the router's input lines ([… message_id=om_x … from=Ada …]); the
// database keeps only sender ids.
export function namesFromTurns(reader, chatId, { since = null, until = null, limit = 400, connector = null } = {}) {
  const byMessage = new Map();
  const range = [since != null ? 'AND occurred_at_ms >= ?' : '', until != null ? 'AND occurred_at_ms <= ?' : ''].join(' ');
  const connectorScope = connector == null ? '' : `AND EXISTS (
    SELECT 1 FROM connector_events e WHERE e.seq=activities.inbound_seq AND e.connector_instance=?
  )`;
  // Order just the IDs in the visible range first. Fetching the full input
  // text before ordering would read every prompt in a months-long thread,
  // even after finding enough recent matches for the page.
  const byTime = since != null && until != null;
  const kinds = "kind IN ('agent.turn_started','agent.steered')";
  // Keep the original LIKE semantics (including _ and %). A short ID may
  // match a longer pattern across the delimiter. Recheck all possible hits
  // in the original text before limiting by activity ID.
  const archive = reader.hasIndex('archive_prompt_time');
  const prefix = archive ? chatId.split('%', 1)[0] : '';
  const promptIds = archive
    ? `SELECT id FROM temp.prompt_times WHERE chat_hint IN (
         SELECT id FROM temp.prompt_chats WHERE id=0 OR length(chat_id)<length(?) OR chat_id LIKE ?)`
    : byTime && reader.hasIndex('activities_prompt_time')
      ? `SELECT id FROM activities INDEXED BY activities_prompt_time WHERE ${kinds}` : null;
  const selection = promptIds ? `id IN (${promptIds} ${range})`
    : `${byTime && until - since <= 86_400_000 ? '+' : ''}${kinds} ${range}`;
  const params = [connector, ...(archive ? [prefix, prefix + '%'] : []), since, until];
  const rows = reader.all(`SELECT detail_json FROM activities
    WHERE detail_json LIKE ? ${connectorScope} AND ${selection}
    ORDER BY id DESC LIMIT ?`, `%chat=${chatId}%`, ...params.filter(value => value != null), limit);
  const line = new RegExp(`\\[chat=${chatId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[^\\]\\n]*\\]`, 'g');
  for (const row of rows) {
    const input = parseJson(row.detail_json, {})?.input;
    if (typeof input !== 'string') continue;
    for (const [meta] of input.matchAll(line)) {
      const msg = /\b(?:message_id|msg)=(\S+)/.exec(meta)?.[1];
      const from = /\bfrom=([^\]\s]+)/.exec(meta)?.[1];
      if (msg && from && !byMessage.has(msg)) byMessage.set(msg, from.slice(0, 64));
    }
  }
  return byMessage;
}

// Every chat this instance has heard from or spoken in, newest first.
export function readChats(agent, { now = Date.now() } = {}) {
  return withDatabase(agent, (reader) => {
    const inbound = reader.all(`
      SELECT chat_id, MAX(chat_type) AS chat_type, MAX(source) AS source, COUNT(*) AS n,
             SUM(CASE WHEN ${EVENT_AT} >= ? THEN 1 ELSE 0 END) AS week, MAX(seq) AS last_seq, MAX(${EVENT_AT}) AS last_at
      FROM connector_events WHERE chat_id IS NOT NULL AND ${CREATED} GROUP BY chat_id`, now - WEEK_MS);
    const outbound = reader.all(`
      SELECT chat_id, MAX(connector) AS source, COUNT(*) AS n, SUM(CASE WHEN ${SENT_AT} >= ? THEN 1 ELSE 0 END) AS week,
             MAX(${SENT_AT}) AS last_at, MAX(id) AS last_id
      FROM outbox WHERE chat_id IS NOT NULL AND ${SAID} GROUP BY chat_id`, now - WEEK_MS);
    const lastSeqs = inbound.map((row) => row.last_seq);
    const lastIn = new Map(reader.all(`
      SELECT seq, content, message_type, mentions_json FROM connector_events WHERE seq IN (${marks(lastSeqs)})`, ...lastSeqs)
      .map((row) => [row.seq, row]));
    const lastIds = outbound.map((row) => row.last_id);
    const lastOut = new Map(reader.all(`SELECT id, payload_json FROM outbox WHERE id IN (${marks(lastIds)})`, ...lastIds)
      .map((row) => [row.id, row]));
    const names = new Map(reader.all('SELECT chat_id, chat_type, name FROM chat_sources').map((row) => [row.chat_id, row]));
    const chats = new Map();
    for (const row of inbound) {
      const last = lastIn.get(row.last_seq);
      chats.set(row.chat_id, {
        id: row.chat_id,
        source: row.source ?? null,
        type: row.chat_type ?? names.get(row.chat_id)?.chat_type ?? null,
        name: names.get(row.chat_id)?.name ?? null,
        received: row.n,
        sent: 0,
        week: row.week ?? 0,
        lastAt: row.last_at,
        preview: last ? clip(messageText(last).replace(/\s+/g, ' '), 120) : '',
        previewFromBot: false,
      });
    }
    for (const row of outbound) {
      const chat = chats.get(row.chat_id) ?? {
        id: row.chat_id, source: row.source ?? null, type: names.get(row.chat_id)?.chat_type ?? null,
        name: names.get(row.chat_id)?.name ?? null, received: 0, sent: 0, week: 0, lastAt: null, preview: '', previewFromBot: false,
      };
      chat.sent = row.n;
      chat.week += row.week ?? 0;
      if (row.last_at != null && (chat.lastAt == null || row.last_at > chat.lastAt)) {
        chat.lastAt = row.last_at;
        chat.preview = clip(outboxText(parseJson(lastOut.get(row.last_id)?.payload_json ?? '', {})).replace(/\s+/g, ' '), 120);
        chat.previewFromBot = true;
      }
      chats.set(row.chat_id, chat);
    }
    // A private chat has no name of its own: it is the person on the other side.
    for (const chat of chats.values()) {
      if (chat.type === 'p2p' && !chat.name) chat.peer = [...namesFromTurns(reader, chat.id, { limit: 40 }).values()][0] ?? null;
    }
    const list = [...chats.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
    const sources = {};
    for (const chat of list) {
      const key = chat.source ?? 'unknown';
      const entry = sources[key] ??= { groups: 0, direct: 0, documents: 0, week: 0, lastAt: null };
      if (chat.type === 'p2p') entry.direct += 1;
      else if (chat.type === 'doc_comment') entry.documents += 1;
      else entry.groups += 1;
      entry.week += chat.week;
      if (chat.lastAt != null && (entry.lastAt == null || chat.lastAt > entry.lastAt)) entry.lastAt = chat.lastAt;
    }
    // Mail has a thread subject, not a chat_id. Count it on the channel card only.
    const mailboxes = agent.emailAccounts?.map(({ id }) => id);
    if (mailboxes?.length) {
      // A sender's clock can be ahead. Bound the mail date by receipt so a
      // future-dated message cannot re-enter the window when that date arrives.
      const mail = reader.all(`
        SELECT connector_instance, MAX(mail_at) AS last_at,
               SUM(CASE WHEN mail_at >= ? THEN 1 ELSE 0 END) AS week
        FROM (
          SELECT connector_instance,
                 CASE WHEN create_time_ms > received_at_ms THEN received_at_ms
                      ELSE ${EVENT_AT} END AS mail_at
          FROM connector_events
          WHERE chat_id IS NULL AND source = 'email' AND kind IN ('email.received', 'email.list')
            AND connector_instance IN (${marks(mailboxes)})
        )
        WHERE mail_at <= ?
        GROUP BY connector_instance`, now - WEEK_MS, ...mailboxes, now);
      for (const row of mail) {
        sources[row.connector_instance] = { groups: 0, direct: 0, documents: 0, week: row.week, lastAt: row.last_at };
      }
    }
    return { chats: list, sources };
  });
}

// One chat's messages, newest page last; null when this instance never saw
// the chat. `before` pages back by time.
export function readChat(agent, chatId, { before = null, limit = 50 } = {}) {
  return withDatabase(agent, (reader) => {
    const until = before ?? Number.MAX_SAFE_INTEGER;
    const inbound = reader.all(`
      SELECT seq, message_id, sender_id, sender_type, content, message_type, mentions_json, thread_id, chat_type, source, ${EVENT_AT} AS at
      FROM connector_events WHERE chat_id = ? AND ${CREATED} AND ${EVENT_AT} < ?
      ORDER BY seq DESC LIMIT ?`, chatId, until, limit + 1);
    const outbound = reader.all(`
      SELECT id, action, payload_json, status, remote_message_id, ${SENT_AT} AS at
      FROM outbox WHERE chat_id = ? AND ${SAID} AND ${SENT_AT} < ?
      ORDER BY id DESC LIMIT ?`, chatId, until, limit + 1);
    const known = reader.get('SELECT chat_type, name FROM chat_sources WHERE chat_id = ?', chatId);
    if (!inbound.length && !outbound.length && before == null && !known) return null;

    const merged = [
      ...inbound.map((row) => ({ kind: 'in', at: row.at ?? 0, order: row.seq, row })),
      ...outbound.map((row) => ({ kind: 'out', at: row.at ?? 0, order: row.id, row })),
    ].sort((a, b) => b.at - a.at || b.order - a.order);
    const more = merged.length > limit;
    const page = merged.slice(0, limit).reverse();

    // What the bot did to the messages on this page: reactions and recalls.
    const reactions = new Map();
    const recalled = new Set();
    for (const row of page.length ? reader.all(`SELECT action, payload_json FROM outbox
      WHERE chat_id = ? AND action IN ('message.react', 'message.retract') AND status = 'SENT'`, chatId) : []) {
      const payload = parseJson(row.payload_json, {});
      if (row.action === 'message.retract' && payload.message_id) recalled.add(payload.message_id);
      if (row.action === 'message.react' && payload.message_id && payload.emoji_type) {
        if (!reactions.has(payload.message_id)) reactions.set(payload.message_id, []);
        reactions.get(payload.message_id).push(String(payload.emoji_type).slice(0, 32));
      }
    }
    const times = page.map((item) => item.at).filter(Boolean);
    const byMessage = page.length ? namesFromTurns(reader, chatId, {
      since: Math.min(...times) - 60_000, until: Math.max(...times) + 30 * 60_000, limit: 1_000 }) : new Map();
    const bySender = new Map();
    for (const item of page) {
      if (item.kind !== 'in') continue;
      const name = byMessage.get(item.row.message_id);
      if (name && item.row.sender_id && !bySender.has(item.row.sender_id)) bySender.set(item.row.sender_id, name);
    }
    const type = known?.chat_type ?? inbound.find((row) => row.chat_type)?.chat_type ?? null;
    const messages = page.map((item) => {
      const row = item.row;
      if (item.kind === 'out') {
        return {
          id: `out:${row.id}`,
          from: 'bot',
          at: item.at,
          text: clip(outboxText(parseJson(row.payload_json, {})), 4_000),
          reply: row.action === 'message.reply',
          uncertain: row.status === 'UNCERTAIN',
          recalled: Boolean(row.remote_message_id && recalled.has(row.remote_message_id)),
        };
      }
      return {
        id: `in:${row.seq}`,
        from: row.sender_type === 'app' || row.sender_type === 'bot' ? 'other-bot' : 'person',
        sender: byMessage.get(row.message_id) ?? bySender.get(row.sender_id) ?? null,
        senderId: row.sender_id ? String(row.sender_id).slice(-6) : null,
        at: item.at,
        text: messageText(row),
        messageType: row.message_type,
        thread: Boolean(row.thread_id),
        reactions: reactions.get(row.message_id) ?? [],
      };
    });
    const totals = reader.get(`SELECT COUNT(*) AS n FROM connector_events WHERE chat_id = ? AND ${CREATED}`, chatId);
    return {
      id: chatId,
      source: inbound.find((row) => row.source)?.source ?? null,
      type,
      name: known?.name ?? null,
      peer: type === 'p2p' ? [...bySender.values()][0] ?? null : null,
      received: totals.n,
      botName: agent.displayName,
      messages,
      nextBefore: more && page.length ? page[0].at : null,
    };
  });
}
