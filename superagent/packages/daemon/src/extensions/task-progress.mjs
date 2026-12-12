// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { conversationKeyFor } from '../event.mjs';
import { redactSensitive } from '../logger.mjs';

export const DEFAULT_PROGRESS_INTERVAL_MS = 300_000;
export const PROGRESS_BRIEF = 'At a meaningful checkpoint, you may send task_report(state="progress", public_progress=...) with a short, verified update safe to share in this request\'s conversation. Include impact if known, what changed and what you will check next. Never include private data, raw logs, or details from another chat or thread. Keep findings from private reads in the internal summary for the router. Continue your work, and use the normal final report when done.';

function publicText(text) {
  return redactSensitive(text).replace(/[\s\p{Cc}]+/gu, ' ').trim()
    .replace(/[<>&]/g, (char) => ({ '<': '＜', '>': '＞', '&': '＆' })[char]);
}

// This clock follows worker turns, not the user timers in TimerRepository.
// Missing a tick (restart, suspended machine, slow connector) never replays it.
export class TaskProgress {
  constructor({ groups = [], instanceId, eventFor, isInternalGroup, deliver, logger,
    intervalMs = DEFAULT_PROGRESS_INTERVAL_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { eventFor, isInternalGroup, deliver, logger, intervalMs, now, setTimer, clearTimer });
    const prefix = `${instanceId}:`;
    this.chats = new Set(groups.filter((item) => item.startsWith(prefix)).map((item) => item.slice(prefix.length))
      .filter((id) => /^oc_[A-Za-z0-9_-]+$/.test(id)));
    this.turns = new Map();
  }

  originFor(round) {
    if (!this.chats.has(round.origin_chat) || round.origin_chat_type !== 'group' || round.origin_source !== 'lark') return null;
    const event = this.eventFor(round.origin_seq);
    if (!event || event.status !== 'DONE' || event.kind !== 'message.created' || event.senderType !== 'user'
      || event.source !== 'lark' || event.external || event.chatType !== 'group'
      || event.chatId !== round.origin_chat || event.connectorInstance !== round.origin_instance
      || event.eventId !== round.origin_event || event.messageId !== round.origin_message
      || (event.threadId && event.threadId !== round.origin_thread)
      || event.replyRoute?.action !== 'message.reply' || event.replyRoute.input?.message_id !== event.messageId) return null;
    // Keep only the reply address; the original message body is not needed
    // again while this worker runs.
    const { seq, eventId, messageId, source, connectorInstance, tenantKey, chatId, chatType,
      threadId, threadRootId, conversationKey, replyRoute } = event;
    return this.onThread({ seq, eventId, messageId, source, connectorInstance, tenantKey, chatId, chatType,
      threadId, threadRootId, conversationKey, replyRoute }, round.origin_thread);
  }

  onThread(origin, threadId) {
    // The group may open a thread on the root after that message arrived.
    if (!threadId || origin.threadId === threadId) return origin;
    const conversation = { id: origin.chatId, tenant_id: origin.tenantKey, thread_id: threadId };
    return { ...origin, threadId, conversationKey: conversationKeyFor(origin.connectorInstance, conversation) };
  }

  start(taskId, round, turn, startedAt, { currentOrigin, allowsCheckpoint }) {
    const entry = { taskId, round, turn, startedAt, currentOrigin, allowsCheckpoint, active: true,
      timer: null, inFlight: null, text: '', lastAttemptedText: '' };
    this.turns.set(taskId, entry);
    this.schedule(entry);
  }

  update(taskId, text) {
    const entry = this.turns.get(taskId);
    if (entry?.active && typeof text === 'string' && text.trim()) entry.text = publicText(text);
  }

  invalidate(taskId) {
    const entry = this.turns.get(taskId);
    if (entry) entry.text = '';
  }

  schedule(entry) {
    if (!entry.active) return;
    const age = Math.max(0, this.now() - entry.startedAt);
    const tick = Math.floor(age / this.intervalMs) + 1;
    entry.timer = this.setTimer(() => {
      entry.timer = null;
      if (!entry.active) return;
      void this.publish(entry, tick).finally(() => this.schedule(entry));
    }, Math.max(1, tick * this.intervalMs - age));
    entry.timer?.unref?.();
  }

  async publish(entry, tick) {
    try {
      const origin = entry.currentOrigin();
      if (!origin || await this.isInternalGroup(origin) !== true || !entry.active) return;
      // The task can finish, receive a new request or gain a thread while the
      // connector verifies the group. Read its current route before sending.
      const event = entry.currentOrigin();
      if (!event) return;
      const age = Math.max(1, Math.floor((this.now() - entry.startedAt) / 60_000));
      const elapsed = `排查中，本轮已运行 ${age} 分钟。`;
      let update = entry.text && entry.text !== entry.lastAttemptedText ? entry.text : '';
      if (update && !entry.allowsCheckpoint(event)) {
        // The router handles results derived from outside this conversation.
        entry.text = '';
        update = '';
      }
      const text = `${elapsed}${update ? ` ${update}` : ' 暂无新确认。'}`;
      const purpose = `task-progress:${entry.taskId}:${entry.round}:${entry.turn}:${tick}`;
      // A lost connector receipt can mean the reply already landed. Never
      // replay the same checkpoint under the next tick's different outbox key.
      if (update) entry.lastAttemptedText = update;
      entry.inFlight = Promise.resolve(this.deliver(event, text, purpose, elapsed));
      await entry.inFlight;
    } catch {
      this.logger?.warn('task_progress_send_failed', { task: entry.taskId, round: entry.round, tick });
    } finally {
      entry.inFlight = null;
    }
  }

  stop(taskId) {
    const entry = this.turns.get(taskId);
    if (!entry) return null;
    entry.active = false;
    this.clearTimer(entry.timer);
    return entry.inFlight;
  }

  end(taskId) {
    const pending = this.stop(taskId);
    this.turns.delete(taskId);
    return pending;
  }

  shutdown() {
    for (const taskId of this.turns.keys()) this.end(taskId);
  }
}
