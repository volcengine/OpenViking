// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { redactSensitive } from '../logger.mjs';

export const DEFAULT_PROGRESS_INTERVAL_MS = 300_000;
export const PROGRESS_BRIEF = 'At a meaningful checkpoint, you may send task_report(state="progress", public_progress=...) with a short, verified update safe to share in this request\'s group. Include impact if known, what changed and what you will check next. Never include private data, raw logs, or details from another chat. Continue your work, and use the normal final report when done.';

function publicText(text) {
  return redactSensitive(text).replace(/[\s\p{Cc}]+/gu, ' ').trim()
    .replace(/[\\`*_~[\]()<>&]/g, (char) => ({ '<': '＜', '>': '＞', '&': '＆' })[char] ?? `\\${char}`);
}

// This clock follows worker turns, not the user timers in TimerRepository.
// Missing a tick (restart, suspended machine, slow connector) never replays it.
export class TaskProgress {
  constructor({ groups = [], instanceId, eventFor, deliver, logger,
    intervalMs = DEFAULT_PROGRESS_INTERVAL_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { eventFor, deliver, logger, intervalMs, now, setTimer, clearTimer });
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
      || (event.threadId ?? null) !== (round.origin_thread ?? null)
      || event.replyRoute?.action !== 'message.reply' || event.replyRoute.input?.message_id !== event.messageId) return null;
    return event;
  }

  start(taskId, round, turn, event, startedAt, isCurrent) {
    if (!event) return;
    const entry = { taskId, round, turn, event, startedAt, isCurrent, active: true,
      timer: null, inFlight: null, text: '', lastText: '' };
    this.turns.set(taskId, entry);
    this.schedule(entry);
  }

  update(taskId, text) {
    const entry = this.turns.get(taskId);
    if (entry?.active && typeof text === 'string' && text.trim()) entry.text = publicText(text);
  }

  schedule(entry) {
    if (!entry.active) return;
    const age = Math.max(0, this.now() - entry.startedAt);
    const tick = Math.floor(age / this.intervalMs) + 1;
    entry.timer = this.setTimer(() => {
      entry.timer = null;
      if (!entry.active || !entry.isCurrent()) return;
      entry.inFlight = this.publish(entry, tick).finally(() => {
        entry.inFlight = null;
        this.schedule(entry);
      });
    }, Math.max(1, tick * this.intervalMs - age));
    entry.timer?.unref?.();
  }

  async publish(entry, tick) {
    const age = Math.max(1, Math.floor((this.now() - entry.startedAt) / 60_000));
    const update = entry.text && entry.text !== entry.lastText ? entry.text : '';
    const text = `排查中，本轮已运行 ${age} 分钟。${update ? ` ${update}` : ' 暂无新确认。'}`;
    const purpose = `task-progress:${entry.taskId}:${entry.round}:${entry.turn}:${tick}`;
    try {
      const result = await this.deliver(entry.event, text, purpose);
      if (result?.ok && update) entry.lastText = update;
    } catch {
      this.logger?.warn('task_progress_send_failed', { task: entry.taskId, round: entry.round, tick });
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
