// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { conversationKeyFor } from './event.mjs';

// The outbox can survive a change of scheduler. Only a matching legacy
// candidate needs a binding lookup. Refresh it after a schema change.
const bindings = new WeakMap();
function bindingChecks(db) {
  const version = db.prepare('PRAGMA schema_version').get().schema_version;
  let cached = bindings.get(db);
  if (cached?.version !== version) {
    const tables = ['task_report_deliveries', 'task_report_parts'];
    const checks = tables.filter(table => db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='outbox_id'").get(table))
      .map(table => db.prepare(`SELECT 1 FROM ${table} WHERE outbox_id = ? LIMIT 1`));
    cached = { version, checks };
    bindings.set(db, cached);
  }
  return cached.checks;
}

// Start with the unique caller key, the original input, or the journal
// evidence for a relabelled send. Do not walk a connector's other timeouts.
export function uncertainReportReply(db, { connector, key, reportKey, reportIds, named, action, input, inboundSeq, convKey }) {
  const candidates = named ? [] : [
    'SELECT id FROM outbox WHERE connector = :connector AND idempotency_key IN (:key, :reportKey)',
    `SELECT id FROM outbox WHERE status = 'UNCERTAIN' AND connector = :connector
       AND inbound_seq = :seq AND action = :action AND conv_key IS :conv`,
    `SELECT CAST(substr(dedupe_key, 8) AS INTEGER) AS id FROM cognition_journal
       WHERE kind = 'outbound' AND status = 'UNCERTAIN'
         AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.reportKey') END = :reportKey`,
  ];
  const params = { ':connector': connector };
  if (!named) Object.assign(params, { ':key': key, ':reportKey': reportKey, ':seq': inboundSeq, ':action': action, ':conv': convKey });
  if (reportIds.length) {
    // An interim report can have no final outbox binding yet.
    candidates.push(`SELECT CAST(substr(dedupe_key, 8) AS INTEGER) AS id FROM cognition_journal
      WHERE kind = 'outbound' AND status = 'UNCERTAIN'
        AND CASE WHEN json_valid(detail_json) THEN json_type(detail_json, '$.reportIds') END = 'array'
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(detail_json) THEN detail_json END, '$.reportIds')
          WHERE type = 'integer' AND value IN (SELECT value FROM json_each(:ids)))`);
    params[':ids'] = JSON.stringify(reportIds);
  }
  if (!candidates.length) return false;
  const pending = db.prepare(`SELECT o.id, o.idempotency_key, o.action, o.inbound_seq, o.conv_key,
      o.payload_json, j.detail_json FROM (${candidates.join(' UNION ')}) c
    CROSS JOIN outbox o ON o.id = c.id LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
    WHERE o.status = 'UNCERTAIN' AND o.connector = :connector AND o.caller != 'receipt'`);
  let checks;
  for (const prior of pending.iterate(params)) {
    let detail;
    try { detail = JSON.parse(prior.detail_json); } catch { /* Older journals can be incomplete. */ }
    const ids = Array.isArray(detail?.reportIds) ? detail.reportIds.filter(Number.isSafeInteger) : [];
    if (!detail?.reportPart && ids.some(id => reportIds.includes(id))) return true;
    if (named) continue;
    if (detail?.reportKey && detail.reportKey === reportKey) return true;
    const sameInput = inboundSeq != null && prior.inbound_seq === inboundSeq
      && prior.action === action && prior.conv_key === convKey;
    if (prior.idempotency_key !== key && prior.idempotency_key !== reportKey
      && !(sameInput && samePayload(prior.payload_json, input))) continue;
    if (ids.length || detail?.reportKey) return true;
    checks ??= bindingChecks(db);
    if (checks.some(check => check.get(prior.id))) return true;
  }
  return false;
}

function samePayload(stored, input) {
  if (stored === JSON.stringify(input)) return true;
  // File snapshots have temporary paths. With no historical digest,
  // hold a same-name attachment at the exact same destination for review.
  if (input?.content?.type !== 'file') return false;
  let prior;
  try { prior = JSON.parse(stored); } catch { return false; }
  if (prior?.content?.type !== 'file') return false;
  const withoutPath = value => JSON.stringify({ ...value, content: { ...value.content, path: undefined } });
  return withoutPath(prior) === withoutPath(input);
}

// A request can acquire a thread after it was recorded. Keep the original
// scope intact and verify the adopted thread against the same account and tenant.
export function reportDestination(db, row, scope) {
  if (scope?.approvalSeq != null) return !row.origin_chat && row.origin_seq === scope.approvalSeq;
  if (!scope) return true;
  if (scope.requiresThread && !scope.inThread) return false;
  if (scope.unknown || scope.connector !== row.origin_instance || (scope.chatId ?? null) !== row.origin_chat) return false;
  if (!row.origin_chat) return row.origin_message === scope.messageId;
  // Freshness was checked against the decision. Its scope must be
  // where the reply lands, including a root that later gained a thread.
  if (row.origin_scope === scope.convKey && scope.decisionScope === scope.convKey
    && row.origin_thread === (scope.threadId ?? null)) return true;
  if (!row.origin_thread) return false;
  const event = db.prepare('SELECT tenant_key, thread_root_id FROM connector_events WHERE seq = ?').get(row.origin_seq);
  if (!event) return false;
  const thread = conversationKeyFor(row.origin_instance, {
    id: row.origin_chat, tenant_id: event.tenant_key, thread_id: row.origin_thread,
  });
  if (scope.decisionScope !== thread) return false;
  if (scope.convKey === thread) return true;
  // A task can start at a root that acquires a thread or inside an
  // existing thread. In either case the root reply must stay in it.
  const root = conversationKeyFor(row.origin_instance, { id: row.origin_chat, tenant_id: event.tenant_key });
  const rootId = row.origin_scope === thread ? event.thread_root_id : row.origin_message;
  return Boolean(scope.inThread && rootId && rootId === scope.messageId && scope.convKey === root);
}

// The freshness fence may be later group chatter. Require an actual
// worker claim for the attributed, covered input and a unique open answer.
export function answeredQuestions(db, [answer, ...earlier], responseSeq, scope) {
  if (responseSeq == null || responseSeq === answer.origin_seq || answer.while_working) return false;
  for (const row of earlier) {
    if (row.task_id !== answer.task_id || row.round !== answer.round) return false;
    if (row.state === 'needs_user' && row.settled_by === 'superseded') continue;
    if (row.state !== 'needs_user' && !row.while_working) return false;
    if (reportDelivery(db, row).state !== 'sent') return false;
    if (row.while_working && (row.owner_input_id == null || !(answer.owner_input_id > row.owner_input_id))) return false;
    // A catch-up draft and its successor can answer the very same event.
    // Do not give a retry of the draft a new key and the final binding.
    if (scope?.payload) {
      const prior = db.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(row.outbox_id);
      if (!prior || samePayload(prior.payload_json, scope.payload)) return false;
    }
  }
  // Old reports have no claim snapshot. Only a single owner input
  // strictly between the two reports is evidence for a legacy answer.
  const input = db.prepare(`SELECT seq FROM task_inputs
    WHERE task_id = ? AND round = ? AND role = 'owner' AND handed_back_at_ms IS NULL
      AND delivered_at_ms IS NOT NULL AND (id = ? OR
        (? IS NULL AND created_at_ms > ? AND seen_at_ms < ?)) LIMIT 2`).all(
    answer.task_id, answer.round, answer.owner_input_id, answer.owner_input_id,
    earlier[0].created_at_ms, answer.created_at_ms);
  return input.length === 1 && input[0].seq === responseSeq;
}

// Report disposition and transport confirmation have separate lifetimes.
// A reservation suppresses duplicate offers, including after a crash. Only
// the connector's outbox receipt is evidence of a successful send.
const STATES = new Map([['PENDING', 'sending'], ['UNCERTAIN', 'uncertain'], ['FAILED', 'failed'], ['SENT', 'sent']]);

function receipts(db, reportId) {
  // Older task-only stores have no transport status column. The common
  // single-send path does not need to depend on that schema.
  if (!db.prepare('SELECT 1 FROM task_report_parts WHERE report_id = ? LIMIT 1').get(reportId)) return [];
  const rows = db.prepare(`SELECT p.part, p.total, p.outbox_id, p.destination, o.status
    FROM task_report_parts p LEFT JOIN outbox o ON o.id = p.outbox_id
    WHERE p.report_id = ? ORDER BY p.part`).all(reportId);
  // Apply the same evidence checks to display, replay and continuation.
  // One send can cover several reports, but not two parts of one report.
  const seen = new Set();
  for (const [index, row] of rows.entries()) {
    if (!Number.isInteger(row.total) || row.total < 2 || row.part !== index + 1
      || row.total !== rows[0].total || row.part > row.total || !row.destination
      || row.destination !== rows[0].destination || seen.has(row.outbox_id)) row.status = 'UNCERTAIN';
    seen.add(row.outbox_id);
  }
  return rows;
}

export function reportDelivery(db, row) {
  const rows = receipts(db, row.id);
  if (!rows.length) return disposition(db, row);
  const parts = rows.map(item => ({
    index: item.part, total: item.total, outboxId: item.outbox_id,
    state: STATES.get(item.status) ?? 'uncertain',
  }));
  if (row.outbox_id == null) {
    const next = parts.find(p => p.state !== 'sent');
    return { parts, state: next?.state ?? (parts.length < parts[0].total ? 'partial' : 'uncertain') };
  }
  const result = disposition(db, row);
  if (result.state === 'sent' && (parts.length !== parts[0].total || parts.at(-1).outboxId !== row.outbox_id
    || parts.some(p => p.state !== 'sent'))) {
    return { parts, state: 'settled' };
  }
  return { parts, ...result };
}

export function partSummary(parts) {
  return parts?.length ? { confirmed: parts.filter(p => p.state === 'sent').length, total: parts[0].total } : null;
}

function disposition(db, row) {
  if (row.settled_by === 'stay_silent') return { state: 'silent' };
  if (row.outbox_id != null) {
    const out = db.prepare('SELECT * FROM outbox WHERE id = ?').get(row.outbox_id);
    const state = STATES.get(out?.status) ?? 'settled';
    if (state !== 'sent') return { state };
    let content;
    try { content = JSON.parse(out.payload_json ?? '{}').content; } catch { /* older payload */ }
    const text = typeof content === 'string' ? content : content?.text
      ?? (content?.type === 'file' && content.name ? `[file ${content.name}]` : content?.type ? `[${content.type}]` : '');
    return { state, sent: { at: out.sent_at_ms ?? row.settled_at_ms, messageId: out.remote_message_id,
      chatId: out.chat_id, text: String(text) } };
  }
  if (row.settled_by === 'unrelayed') return { state: 'unrelayed' };
  if (row.settled_at_ms != null) return { state: 'settled' };
  return { state: row.inbox_id != null ? 'offered' : 'pending' };
}

// Only a contiguous sequence of confirmed parts can advance. A missing
// earlier receipt takes precedence over a successful later attempt.
export function partBoundary(db, reportId) {
  const parts = receipts(db, reportId);
  return parts.find(part => part.status !== 'SENT') ?? parts.at(-1);
}

function partConflict() {
  return Object.assign(new Error('Check the report and prior receipts. Send only the next numbered part to the same destination after confirmed delivery.'),
    { code: 'report_part_conflict' });
}

// Called inside the outbox transaction for NEW reservations only. Identical
// retries go through the connector's existing idempotency policy. A new
// payload cannot replace an already attempted part, even after a restart.
export function bindParts(db, reports, part, destination, outboxId) {
  for (const report of reports) {
    const last = partBoundary(db, report.id);
    if (!part) {
      if (last) throw partConflict();
      continue;
    }
    if (report.settled_at_ms != null && report.settled_by !== 'unrelayed') throw partConflict();
    if (part.index !== (last?.part ?? 0) + 1 || (last && (last.status !== 'SENT'
      || last.total !== part.total || last.destination !== destination))) throw partConflict();
    db.prepare(`INSERT INTO task_report_parts(report_id, part, total, destination, outbox_id)
      VALUES (?, ?, ?, ?, ?)`).run(report.id, part.index, part.total, destination, outboxId);
  }
}
