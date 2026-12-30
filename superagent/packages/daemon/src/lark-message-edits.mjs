// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { normalizeEvent } from './event.mjs';
import { senderLabel } from './runtime-input.mjs';

const EDIT_WINDOW_MS = 5 * 60_000;
const POLL_MS = 30_000;
const BATCH_SIZE = 50;

// Revisions copy the authenticated identity of the original. A message ID
// alone does not identify a sender or conversation across tenants.
// Unary + keeps SQLite on the message and receive-time indexes even
// without ANALYZE, avoiding a scan of the sender's or connector's history.
const sameMessage = alias => `${alias}.connector_instance = original.connector_instance
  AND ${alias}.message_id = original.message_id AND ${alias}.source = original.source
  AND ${alias}.tenant_key IS original.tenant_key AND ${alias}.chat_id = original.chat_id
  AND ${alias}.chat_type = original.chat_type AND ${alias}.message_type = original.message_type
  AND ${alias}.thread_id IS original.thread_id AND ${alias}.thread_root_id IS original.thread_root_id
  AND ${alias}.root_id IS original.root_id AND ${alias}.sender_type = original.sender_type
  AND +${alias}.sender_id IS original.sender_id`;

// Lark message lookups expose the latest text for known IDs. Watch private
// messages and group messages addressed to, answered by, or assigned by Vika.
export class LarkMessageEdits {
  constructor({ config, store, tasks = null, connectors, router, botId = () => null, logger, maxEventBytes, now = Date.now }) {
    Object.assign(this, { config, store, tasks, connectors, router, botId, logger, maxEventBytes, now });
    this.cursor = '';
    // The task tables only exist on instances that have run the workers scheduler.
    // Count every task that owned any revision, even before the watch
    // window. A return or a new round removes a target, not the history.
    const owners = tasks ? `(
      SELECT json_object('count', COUNT(DISTINCT i.task_id),
        'eligible', json_group_array(DISTINCT i.task_id ORDER BY i.task_id) FILTER (
          WHERE i.handed_back_at_ms IS NULL AND t.round = i.round AND t.status NOT IN ('stopped', 'dropped')
        ))
      FROM connector_events bound JOIN task_inputs i ON i.seq = bound.seq
      JOIN tasks t ON t.id = i.task_id
      WHERE ${sameMessage('bound')} AND bound.status = 'DONE' AND i.role = 'owner'
        AND bound.kind IN ('message.created', 'message.edited', 'message.task_edited')
    )` : `'{"count":0,"eligible":[]}'`;
    // A crash between persisting a worker edit and routing it must leave
    // the preceding version eligible for the next lookup.
    const routedVersion = tasks ? `OR EXISTS (SELECT 1 FROM task_inputs i
      WHERE i.seq = e.seq AND i.role = 'owner')` : '';
    this.inputs = store.db.prepare(`
      WITH versions AS (
        SELECT original.seq AS first_seq, e.seq, e.message_id,
          ROW_NUMBER() OVER (
            PARTITION BY original.seq ORDER BY e.create_time_ms DESC, e.seq DESC
          ) AS version_rank
        FROM connector_events e CROSS JOIN connector_events original
          ON ${sameMessage('e')} AND original.kind = 'message.created' AND original.status = 'DONE'
        WHERE +e.connector_instance = 'lark' AND e.source = 'lark'
          AND e.message_type = 'text' AND e.sender_type = 'user' AND e.chat_type IN ('p2p', 'group')
          AND e.status = 'DONE' AND e.received_at_ms >= ?
          AND e.kind IN ('message.created', 'message.edited', 'message.task_edited')
          AND (e.kind != 'message.task_edited' ${routedVersion})
          AND (? IS NULL OR e.message_id IN (SELECT value FROM json_each(?)))
      ), watched AS MATERIALIZED (
        SELECT v.seq, v.message_id, ${owners} AS owners, original.seq AS first_seq
        FROM versions v JOIN connector_events original ON original.seq = v.first_seq
        WHERE v.version_rank = 1
          -- The version API identifies a message only by its ID and chat.
          -- Do not guess between conflicting origins within the same chat.
          AND NOT EXISTS (SELECT 1 FROM connector_events other
            WHERE other.connector_instance = original.connector_instance AND other.message_id = original.message_id
              AND other.chat_id = original.chat_id AND other.kind = 'message.created' AND other.status = 'DONE'
              AND (other.seq < original.seq OR NOT (${sameMessage('other')})))
      )
      SELECT w.seq, w.message_id, w.owners FROM watched w
      JOIN connector_events original ON original.seq = w.first_seq
      WHERE CASE WHEN json_extract(owners, '$.count') > 0 THEN json_array_length(owners, '$.eligible') > 0
        ELSE original.chat_type = 'p2p'
          OR EXISTS (SELECT 1 FROM json_each(original.mentions_json) WHERE json_extract(value, '$.id') = ?)
          OR EXISTS (
            SELECT 1 FROM decisions d WHERE d.connector_instance = original.connector_instance
              AND d.event_id = original.event_id AND d.outcome = 'delivered'
          )
          OR EXISTS (
            SELECT 1 FROM outbox o WHERE o.connector = original.connector_instance
              AND o.chat_id = original.chat_id AND o.status = 'SENT'
              AND o.remote_message_id = original.parent_id
          )
        END
      ORDER BY w.message_id <= ?, w.message_id LIMIT ?
    `);
  }

  start() {
    this.timer = setInterval(() => void this.check(), POLL_MS);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  recentInputs(since, messageIds = null) {
    const selected = messageIds ? JSON.stringify(messageIds) : null;
    const rows = this.inputs.all(since, selected, selected, this.botId() ?? null, this.cursor, BATCH_SIZE);
    return rows.map(({ seq, message_id, owners }) => {
      const { count, eligible } = JSON.parse(owners);
      return { seq, message_id, task_id: count === 1 ? eligible[0] : null, candidates: count > 1 ? eligible : [] };
    });
  }

  async check() {
    if (this.stopped || this.checking || !this.connectors.available('lark')) return;
    this.checking = true;
    try {
      // A new routed revision has its own receive time, so it renews this
      // message's window. Use the same cutoff across the lookup and recheck.
      const since = this.now() - EDIT_WINDOW_MS;
      const candidates = this.recentInputs(since);
      // Rotate the checked IDs when several chats fill the batch. A burst
      // of new requests should not keep the same older messages off the list.
      this.cursor = candidates.at(-1)?.message_id ?? '';
      const messageIds = [...new Set(candidates.map(({ message_id }) => message_id))].filter((id) => /^om_[A-Za-z0-9_-]+$/.test(id));
      if (!messageIds.length) return;
      const result = await this.connectors.invoke('lark', 'message.versions', { message_ids: messageIds }, 10_000);
      if (this.stopped || !this.connectors.available('lark')) return;
      const versions = new Map();
      for (const version of result) {
        if (Number.isSafeInteger(version.updatedAt) && version.updatedAt > (versions.get(version.id)?.updatedAt ?? -1)) {
          versions.set(version.id, version);
        }
      }
      // Recheck ownership after the asynchronous lookup. Process versions
      // known in this batch oldest first so the newest edit gets the last seq.
      const edited = this.recentInputs(since, messageIds).filter((row) => versions.has(row.message_id))
        .sort((left, right) => versions.get(left.message_id).updatedAt - versions.get(right.message_id).updatedAt);
      for (const { task_id, seq, message_id, candidates: targets } of edited) {
        this.routeEdit(task_id, this.store.inboundBySeq(seq), versions.get(message_id), targets);
      }
    } catch (error) {
      // A permission or network failure does not stall the worker or ingress.
      this.logger.debug('lark_message_edit_check_failed', { code: error.code ?? 'lookup_or_route_failed' });
    } finally {
      this.checking = false;
    }
  }

  routeEdit(taskId, original, { chatId, updatedAt, text, mentions = original.mentions }, candidates = []) {
    if (chatId !== original.chatId || updatedAt <= Math.max(original.createTimeMs, original.data.message_updated_at ?? 0)
      || text === original.content || this.config?.ignoredSenderIds?.has(original.senderId)) return;
    const event = normalizeEvent({
      ...original.envelope,
      id: `message_edit:${original.messageId}:${updatedAt}`,
      kind: taskId ? 'message.task_edited' : 'message.edited',
      occurred_at: updatedAt,
      content: { text },
      message: { ...original.message, mentions },
      data: { supported: true, message_updated_at: updatedAt,
        ...(candidates.length ? { edit_task_ids: candidates } : {}) },
    });
    if (Buffer.byteLength(JSON.stringify(event.envelope)) > this.maxEventBytes) return;
    if (!taskId) {
      this.router(event.envelope);
      return;
    }
    const { inbound } = this.store.ingest(event, null, this.now());
    if (inbound.kind !== event.kind || inbound.scopeKey !== event.scopeKey || inbound.senderId !== event.senderId
      || inbound.threadRootId !== event.threadRootId || inbound.content !== event.content) return;
    const row = this.store.acceptedRow(inbound.seq);
    if (!row) return;
    // Route even after a replay of the ledger event: a previous process may
    // have persisted it just before it could add the worker input.
    this.tasks.route(taskId, [row], 'owner', { requester: senderLabel(original) });
    this.store.recordDecision({ row, outcome: 'silent' });
  }
}
