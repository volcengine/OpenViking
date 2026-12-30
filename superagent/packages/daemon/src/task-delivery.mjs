// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { conversationKeyFor } from './event.mjs';

// A final reservation has already settled its report, so an unlabelled
// retry may select no reports. Consult the original send's durable binding.
export function uncertainReportReply(db, { connector, key, reportKey, reportIds, named, action, input, inboundSeq, convKey }) {
  const pending = db.prepare(`SELECT o.id, o.idempotency_key, o.action, o.inbound_seq, o.conv_key,
      o.payload_json, j.detail_json FROM outbox o LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
    WHERE o.status = 'UNCERTAIN' AND o.connector = ? AND o.caller != 'receipt'`);
  for (const prior of pending.iterate(connector)) {
    let detail;
    try { detail = JSON.parse(prior.detail_json); } catch { /* Older journals can be incomplete. */ }
    const ids = Array.isArray(detail?.reportIds) ? detail.reportIds.filter(Number.isSafeInteger) : [];
    if (!detail?.reportPart && ids.some(id => reportIds.includes(id))) return true;
    // Explicitly named siblings may send identical content.
    if (named) continue;
    if (detail?.reportKey && detail.reportKey === reportKey) return true;
    // Historical rows lack the label-independent key. An exact payload
    // match must also be for the same operation, input and conversation.
    const sameInput = inboundSeq != null && prior.inbound_seq === inboundSeq
      && prior.action === action && prior.conv_key === convKey;
    if (prior.idempotency_key !== key && prior.idempotency_key !== reportKey
      && !(sameInput && samePayload(prior.payload_json, input))) continue;
    if (ids.length || detail?.reportKey) return true;
    for (const table of ['task_report_deliveries']) {
      if (db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='outbox_id'").get(table)
        && db.prepare(`SELECT 1 FROM ${table} WHERE outbox_id = ? LIMIT 1`).get(prior.id)) return true;
    }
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

// Older routers name the task, not the report. A question and its
// answer share a round. Only narrow that history if the worker took
// the deciding input after the last question and before this answer.
export function answeredQuestions(db, [answer, ...earlier], decisionSeq) {
  if (decisionSeq == null || decisionSeq === answer.origin_seq) return false;
  if (!earlier.every(row => row.task_id === answer.task_id && row.round === answer.round
    && row.state === 'needs_user' && (row.settled_by === 'superseded'
      || reportDelivery(db, row).state === 'sent'))) return false;
  // Old reports have no claim snapshot. Only a single owner input
  // strictly between the two reports is evidence for a legacy answer.
  const input = db.prepare(`SELECT seq FROM task_inputs
    WHERE task_id = ? AND round = ? AND role = 'owner' AND handed_back_at_ms IS NULL
      AND delivered_at_ms IS NOT NULL AND (id = ? OR
        (? IS NULL AND created_at_ms > ? AND seen_at_ms < ?)) LIMIT 2`).all(
    answer.task_id, answer.round, answer.owner_input_id, answer.owner_input_id,
    earlier[0].created_at_ms, answer.created_at_ms);
  return input.length === 1 && input[0].seq === decisionSeq;
}

// Report disposition and transport confirmation have separate lifetimes.
// A reservation suppresses duplicate offers, including after a crash. Only
// the connector's outbox receipt is evidence of a successful send.
const STATES = new Map([['PENDING', 'sending'], ['UNCERTAIN', 'uncertain'], ['FAILED', 'failed'], ['SENT', 'sent']]);

export function reportDelivery(db, row) {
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
