// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { canDelegate, groupAccess, larkGroup } from './lark-group-access.mjs';
import { resolveAudience, sameTaskGroup } from './governance-policy.mjs';
import { normalizeEvent } from './event.mjs';
import { senderLabel } from './runtime-input.mjs';

const EDIT_WINDOW_MS = 5 * 60_000;
const POLL_MS = 30_000;
const BATCH_SIZE = 50;

// Lark message lookups expose the latest text for known IDs. Watch private
// messages and group messages addressed to, answered by, or assigned by Vika.
export class LarkMessageEdits {
  constructor({ config, store, tasks = null, connectors, router, botId = () => null, logger, maxEventBytes, now = Date.now }) {
    Object.assign(this, { config, store, tasks, connectors, router, botId, logger, maxEventBytes, now });
    this.cursor = '';
    // The task tables only exist on instances that have run the workers scheduler.
    const taskJoin = tasks ? `
        LEFT JOIN task_inputs i ON i.id = (
          SELECT input.id FROM task_inputs input
          JOIN connector_events bound ON bound.seq = input.seq
          WHERE bound.connector_instance = original.connector_instance
            AND bound.message_id = original.message_id AND input.role = 'owner'
            AND input.handed_back_at_ms IS NULL
          ORDER BY input.id DESC LIMIT 1
        )
        LEFT JOIN tasks t ON t.id = i.task_id` : '';
    const routedVersion = tasks ? `
          OR EXISTS (
            SELECT 1 FROM task_inputs routed
            WHERE routed.task_id = t.id AND routed.seq = e.seq AND routed.handed_back_at_ms IS NULL
          )` : '';
    this.inputs = store.db.prepare(`
      SELECT task_id, seq, message_id FROM (
        SELECT ${tasks ? 't.id' : 'NULL'} AS task_id, e.seq, e.message_id,
          ROW_NUMBER() OVER (
            PARTITION BY e.message_id ORDER BY e.create_time_ms DESC, e.seq DESC
          ) AS version_rank
        FROM connector_events e
        JOIN connector_events original ON original.seq = (
          SELECT first.seq FROM connector_events first
          WHERE first.connector_instance = e.connector_instance AND first.message_id = e.message_id
            AND first.kind = 'message.created' AND first.status = 'DONE'
          ORDER BY first.seq LIMIT 1
        )
        ${taskJoin}
        WHERE original.connector_instance = 'lark' AND original.source = 'lark'
          AND original.message_type = 'text' AND original.sender_type = 'user'
          AND original.chat_type IN ('p2p', 'group')
          AND e.status = 'DONE' AND e.received_at_ms >= ?
          AND e.kind IN ('message.created', 'message.edited', 'message.task_edited')
          AND (e.kind != 'message.task_edited' ${routedVersion})
          ${tasks ? "AND (t.id IS NULL OR (t.round = i.round AND t.status NOT IN ('stopped', 'dropped')))" : ''}
          AND (${tasks ? 't.id IS NOT NULL OR' : ''} original.chat_type = 'p2p'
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
          )
      ) WHERE version_rank = 1 AND (? IS NULL OR message_id IN (SELECT value FROM json_each(?)))
      ORDER BY message_id <= ?, message_id LIMIT ?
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
    return this.inputs.all(since, this.botId() ?? null, selected, selected, this.cursor, BATCH_SIZE);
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
      const messageIds = candidates.map(({ message_id }) => message_id).filter((id) => /^om_[A-Za-z0-9_-]+$/.test(id));
      if (!messageIds.length) return;
      const result = await this.connectors.invoke('lark', 'message.versions', { message_ids: messageIds }, 10_000);
      if (this.stopped) return;
      const versions = new Map(result.filter(({ updatedAt }) => Number.isSafeInteger(updatedAt))
        .map((version) => [version.id, version]));
      // Recheck ownership after the asynchronous lookup. Process versions
      // known in this batch oldest first so the newest edit gets the last seq.
      const edited = this.recentInputs(since, messageIds).filter((row) => versions.has(row.message_id))
        .sort((left, right) => versions.get(left.message_id).updatedAt - versions.get(right.message_id).updatedAt);
      for (const { task_id, seq, message_id } of edited) {
        this.routeEdit(task_id, this.store.inboundBySeq(seq), versions.get(message_id));
      }
    } catch (error) {
      // A permission or network failure does not stall the worker or ingress.
      this.logger.debug('lark_message_edit_check_failed', { code: error.code ?? 'lookup_or_route_failed' });
    } finally {
      this.checking = false;
    }
  }

  routeEdit(taskId, original, { chatId, updatedAt, text, mentions = original.mentions }) {
    if (chatId !== original.chatId || updatedAt <= Math.max(original.createTimeMs, original.data.message_updated_at ?? 0)
      || text === original.content) return;
    // The lookup awaited. A previous grant and the copied envelope's
    // external flag cannot authorize an edit under the current policy.
    const policy = this.config?.governance;
    if (policy && larkGroup(original)) {
      const current = resolveAudience(this.store.db, original);
      if (groupAccess(policy, current) === 'observe_only') return;
      if (taskId && (!canDelegate(policy, current) || !sameTaskGroup(this.tasks.roundOf(this.tasks.get(taskId)), current, this.store))) return;
    }
    const event = normalizeEvent({
      ...original.envelope,
      id: `message_edit:${original.messageId}:${updatedAt}`,
      kind: taskId ? 'message.task_edited' : 'message.edited',
      occurred_at: updatedAt,
      content: { text },
      message: { ...original.message, mentions },
      data: { supported: true, message_updated_at: updatedAt },
    });
    if (Buffer.byteLength(JSON.stringify(event.envelope)) > this.maxEventBytes) return;
    if (!taskId) {
      this.router(event.envelope);
      return;
    }
    this.store.ingest(event, null, this.now());
    const [row] = this.store.acceptedEvents(event.eventId, event.connectorInstance);
    // Route even after a replay of the ledger event: a previous process may
    // have persisted it just before it could add the worker input.
    this.tasks.route(taskId, [row], 'owner', { requester: senderLabel(original) });
    this.store.recordDecision({ row, outcome: 'silent' });
  }
}
