// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { normalizeEvent } from './event.mjs';
import { senderLabel } from './runtime-input.mjs';

const EDIT_WINDOW_MS = 5 * 60_000;
const POLL_MS = 30_000;
const BATCH_SIZE = 50;

// Lark exposes updated text and timestamps through message lookup. Only
// re-read recent, accepted text messages already routed to a task.
export class LarkTaskEdits {
  constructor({ store, tasks, connectors, logger, maxEventBytes, now = Date.now }) {
    Object.assign(this, { store, tasks, connectors, logger, maxEventBytes, now });
    this.inputs = store.db.prepare(`
      SELECT task_id, seq FROM (
        SELECT i.task_id, e.seq, e.received_at_ms,
          ROW_NUMBER() OVER (
            PARTITION BY i.task_id, e.message_id ORDER BY e.create_time_ms DESC, e.seq DESC
          ) AS version_rank
        FROM connector_events original
        JOIN connector_events e ON e.connector_instance = original.connector_instance
          AND e.message_id = original.message_id AND e.kind IN ('message.created', 'message.edited')
        JOIN task_inputs i ON i.seq = e.seq
        JOIN tasks t ON t.id = i.task_id AND t.round = i.round
        WHERE original.connector_instance = 'lark' AND original.source = 'lark'
          AND original.kind = 'message.created' AND original.status = 'DONE'
          AND original.message_type = 'text' AND original.sender_type = 'user'
          AND original.chat_type IN ('p2p', 'group')
          AND e.received_at_ms >= ?
          AND i.role = 'owner' AND i.handed_back_at_ms IS NULL AND t.status NOT IN ('stopped', 'dropped')
      ) WHERE version_rank = 1
      ORDER BY received_at_ms DESC, seq DESC, task_id LIMIT ?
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

  recentInputs(since) {
    return this.inputs.all(since, BATCH_SIZE)
      .map(({ task_id, seq }) => ({ taskId: task_id, event: this.store.inboundBySeq(seq) }));
  }

  async check() {
    if (this.stopped || this.checking || !this.connectors.available('lark')) return;
    this.checking = true;
    try {
      // A new routed revision has its own receive time, so it renews this
      // message's window. Use the same cutoff across the lookup and recheck.
      const since = this.now() - EDIT_WINDOW_MS;
      const messageIds = [...new Set(this.recentInputs(since).map(({ event }) => event.messageId))].filter((id) => /^om_[A-Za-z0-9_-]+$/.test(id));
      if (!messageIds.length) return;
      const result = await this.connectors.invoke('lark', 'message.versions', { message_ids: messageIds }, 10_000);
      if (this.stopped) return;
      const versions = new Map(result.map((version) => [version.id, version]));
      for (const { taskId, event } of this.recentInputs(since)) {
        const version = versions.get(event.messageId);
        if (version) this.routeEdit(taskId, event, version);
      }
    } catch (error) {
      // A permission or network failure does not stall the worker or ingress.
      this.logger.debug('lark_task_edit_check_failed', { code: error.code ?? 'lookup_or_route_failed' });
    } finally {
      this.checking = false;
    }
  }

  routeEdit(taskId, original, { chatId, updatedAt, text }) {
    if (chatId !== original.chatId || !Number.isSafeInteger(updatedAt)
      || updatedAt <= Math.max(original.createTimeMs, original.data.message_updated_at ?? 0)
      || text === original.content) return;
    const event = normalizeEvent({
      ...original.envelope,
      id: `message_edit:${original.messageId}:${updatedAt}`,
      kind: 'message.edited',
      occurred_at: updatedAt,
      content: { text },
      data: { supported: true, message_updated_at: updatedAt },
    });
    if (Buffer.byteLength(JSON.stringify(event.envelope)) > this.maxEventBytes) return;
    this.store.ingest(event, null, this.now());
    const [row] = this.store.acceptedEvents(event.eventId, event.connectorInstance);
    // Route even after a replay of the ledger event: a previous process may
    // have persisted it just before it could add the worker input.
    this.tasks.route(taskId, [row], 'owner', { requester: senderLabel(original) });
    this.store.recordDecision({ row, outcome: 'silent' });
  }
}
