// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { conversationKeyFor } from '../event.mjs';
import { redactSensitive } from '../logger.mjs';

export const DEFAULT_PROGRESS_INTERVAL_MS = 300_000;
export const PROGRESS_BRIEF = 'At a meaningful checkpoint, you may send task_report(state="progress", public_progress=...) with a short, verified update safe to share publicly, even outside the organization. The daemon may send it automatically to the original chat without a review. Use only public facts about this request; omit internal links, repositories, documents, names, private data, raw logs and details from other conversations. If in doubt, leave public_progress out. Keep the internal summary for the router and finish with the normal final report.';

function publicText(text) {
  return redactSensitive(text).replace(/[\s\p{Cc}]+/gu, ' ').trim()
    .replace(/[<>&]/g, (char) => ({ '<': '＜', '>': '＞', '&': '＆' })[char]);
}

// This clock follows worker turns, not the user timers in TimerRepository.
// Missing a tick (restart, suspended machine, slow connector) never replays it.
export class TaskProgress {
  constructor({ eventFor, deliver, logger, separateThread = false,
    intervalMs = DEFAULT_PROGRESS_INTERVAL_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { eventFor, deliver, logger, separateThread, intervalMs, now, setTimer, clearTimer });
    this.turns = new Map();
  }

  originFor(round) {
    if (round.origin_source !== 'lark' || !['group', 'p2p'].includes(round.origin_chat_type)) return null;
    const event = this.eventFor(round.origin_seq);
    if (!event || event.status !== 'DONE' || event.kind !== 'message.created' || event.senderType !== 'user'
      || event.source !== 'lark' || event.chatType !== round.origin_chat_type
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
    if (!entry?.active || typeof text !== 'string' || !text.trim()) return;
    const event = entry.currentOrigin();
    if (event && entry.allowsCheckpoint(event)) entry.text = publicText(text);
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
      if (!entry.active) return;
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
      const topic = this.separateThread && event.chatType === 'group' ? { taskId: entry.taskId, root: entry.topic } : null;
      const openingTopic = topic && !topic.root;
      // A lost connector receipt can mean the reply already landed. Never
      // replay the same checkpoint under the next tick's different outbox key.
      if (update) entry.lastAttemptedText = update;
      try {
        entry.inFlight = Promise.resolve(this.deliver(event, text, purpose, elapsed, topic));
        const result = await entry.inFlight;
        if (result?.topic) entry.topic = result.topic;
      } finally {
        // Without a confirmed root, another attempt might create a second
        // topic. Do not fall back to the original conversation either.
        if (openingTopic && !entry.topic) entry.active = false;
      }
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
