// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// When the listen gate (listen.mjs) hands a conversation's waiting lines to
// the model. The Core refuses a reply once a newer input arrived in that
// conversation, so a busy group woken line by line would keep every answer
// stale: waiting lines go once the conversation has been quiet for a moment.
// This is quiet timing alone: which lines wait is in connector_events.listen,
// and a line that wakes the model at once is handed over by the caller.

export const MAX_HOLD_MS = 45_000;
export const TURN_GRACE_MS = 20_000;

export class ReleaseGate {
  // `settleMs` is how long a chat must be quiet. `release(chat)` must deliver
  // every line staged in that chat; the gate counts the chat as released when
  // it calls it. The clock is monotonic: a wall clock stepped back would
  // re-arm a waiting chat for as long as it stepped, past MAX_HOLD.
  constructor({ settleMs, release, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.settleMs = settleMs;
    this.release = release;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.chats = new Map();
    this.timer = null;
    this.timerAt = null;
    this.releasing = false;
  }

  chat(id) {
    let state = this.chats.get(id);
    if (!state) {
      state = { lastActivity: -Infinity, lastRelease: null, grace: false, firstWaiting: null };
      this.chats.set(id, state);
    }
    return state;
  }

  // A waiting line arrived in `chat`: activity, and the wait starts if none runs.
  staged(chat) {
    const state = this.chat(chat);
    state.lastActivity = this.now();
    state.firstWaiting ??= state.lastActivity;
    this.run();
  }

  // The caller handed the chat's lines over itself (a line woke the model at
  // once): a release like the gate's own, and activity, without the callback.
  released(chat) {
    const now = this.now();
    Object.assign(this.chat(chat), { lastActivity: now, firstWaiting: null, lastRelease: now, grace: true });
    this.run();
  }

  // The agent sent to `chat`: the grace ends, and the chat must then be quiet
  // after the send. A chat with nothing staged has nothing to schedule.
  sent(chat) {
    const state = this.chats.get(chat);
    if (!state) return;
    state.lastActivity = this.now();
    state.grace = false;
    this.run();
  }

  // The last release in `chat` woke nobody, so no turn will answer it: the
  // grace ends, which is not activity.
  unanswered(chat) {
    const state = this.chats.get(chat);
    if (!state) return;
    state.grace = false;
    this.run();
  }

  stop() {
    this.chats.clear();
    this.cancel();
  }

  due(state) {
    if (state.firstWaiting === null) return null;
    const grace = state.grace ? state.lastRelease + TURN_GRACE_MS : -Infinity;
    return Math.min(Math.max(state.lastActivity + this.settleMs, grace), state.firstWaiting + MAX_HOLD_MS);
  }

  // Releases every chat that is due, earliest first, then arms one timer for
  // the next. A release that stages more lines (or stops the gate) is picked
  // up by this same loop rather than re-entering it.
  run() {
    if (this.releasing) return;
    this.releasing = true;
    try {
      for (;;) {
        const now = this.now();
        let next = null;
        for (const [chat, state] of this.chats) {
          const due = this.due(state);
          if (due !== null && due <= now && (!next || due < next.due)) next = { chat, state, due };
        }
        if (!next) break;
        Object.assign(next.state, { firstWaiting: null, lastRelease: now, grace: true });
        this.release(next.chat);
      }
    } finally {
      this.releasing = false;
      this.schedule();
    }
  }

  schedule() {
    let next = null;
    for (const state of this.chats.values()) {
      const due = this.due(state);
      if (due !== null && (next === null || due < next)) next = due;
    }
    if (next === this.timerAt) return;
    this.cancel();
    if (next === null) return;
    this.timerAt = next;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.timerAt = null;
      this.run();
    }, Math.max(0, next - this.now()));
  }

  cancel() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.timerAt = null;
  }
}
