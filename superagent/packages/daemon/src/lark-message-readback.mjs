// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mentionTarget } from './runtime-input.mjs';

// Feishu has no event for an edited message: the receive event keeps the text
// from the moment it was sent, and only a lookup exposes the current one. The
// edit watcher (lark-message-edits.mjs) polls for revisions after the fact;
// this reads the message once as it arrives, so the first answer already uses
// the text the sender left behind. Only messages the agent is likely to answer
// are looked up, and a lookup that fails or is throttled stops the reads for a
// while instead of pressing on: the watcher still catches later revisions.
const LOOKUP_TIMEOUT_MS = 2_000;
const FAILURE_PAUSE_MS = 30_000;
// A throttled call answers 429 (or the older 400 with code 99991400) and says
// how long to wait; the wait it names is the safe lower bound to hold to.
const RATE_LIMIT_PAUSE_MS = 60_000;
const MESSAGE_ID = /^om_[A-Za-z0-9_-]+$/;

// A private message, or a group line that calls the bot by @mention. A reply
// to the bot in a group carries no mention the Connector can read before the
// store does, so those stay with the edit watcher.
export function readBackWanted(envelope, botId) {
  if (!envelope || envelope.kind !== 'message.created') return false;
  if (envelope.message?.type !== 'text') return false;
  if (envelope.actor?.type !== 'user') return false;
  const messageId = envelope.message?.id;
  if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) return false;
  const chatType = envelope.conversation?.type;
  if (chatType === 'p2p') return true;
  return chatType === 'group'
    && ['me', 'mixed'].includes(mentionTarget(envelope.message?.mentions, botId));
}

// The same message, read later. It is not a second event: the text replaces
// the one the receive event carried, and the recorded update time lets the edit
// watcher skip a revision it has already been given.
export function applyMessageVersion(envelope, version) {
  if (!version || version.chatId !== envelope.conversation?.id) return envelope;
  if (!Number.isSafeInteger(version.updatedAt) || version.updatedAt <= envelope.occurred_at) return envelope;
  const text = typeof version.text === 'string' ? version.text : '';
  if (!text || text === envelope.content?.text) return envelope;
  return {
    ...envelope,
    content: { ...envelope.content, text },
    data: { ...envelope.data, message_updated_at: version.updatedAt },
  };
}

export class LarkMessageReadBack {
  constructor({ lookup, botId, logger = null, now = Date.now, timeoutMs = LOOKUP_TIMEOUT_MS }) {
    Object.assign(this, { lookup, botId, logger, now, timeoutMs });
    this.pausedUntil = 0;
  }

  async refresh(envelope) {
    if (this.now() < this.pausedUntil || !readBackWanted(envelope, this.botId())) return envelope;
    const messageId = envelope.message.id;
    let versions;
    try {
      versions = await this.withTimeout(this.lookup([messageId]));
    } catch (error) {
      // The pause keeps a failing or throttled account from adding one call
      // per incoming message; the watcher's scheduled batch resumes later.
      const message = String(error?.message ?? error);
      const throttled = /429|frequency limit|99991400/i.test(message);
      this.pausedUntil = this.now() + (throttled ? RATE_LIMIT_PAUSE_MS : FAILURE_PAUSE_MS);
      this.logger?.debug('lark_message_read_back_skipped', {
        reason: error?.code === 'LOOKUP_TIMEOUT' ? 'timeout' : throttled ? 'throttled' : 'lookup_failed',
        pausedMs: throttled ? RATE_LIMIT_PAUSE_MS : FAILURE_PAUSE_MS,
      });
      return envelope;
    }
    const version = Array.isArray(versions) ? versions.find((value) => value?.id === messageId) : null;
    const refreshed = version ? applyMessageVersion(envelope, version) : envelope;
    if (refreshed !== envelope) this.logger?.info('lark_message_read_back_applied', { updatedAt: version.updatedAt });
    return refreshed;
  }

  withTimeout(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('message version lookup timed out');
        error.code = 'LOOKUP_TIMEOUT';
        reject(error);
      }, this.timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
}

// Emits chat events in the order they arrived. A read back adds a lookup to one
// event's path; the events behind it wait, so a reaction or a recall is never
// placed against a message the Core has not stored yet. A refresh that throws
// still emits its event unchanged, and the stream goes on.
export function orderedEmit({ refresh, write, onError = null }) {
  let pending = Promise.resolve();
  return (envelope) => {
    pending = pending.then(() => refresh(envelope)).then(
      (value) => write(value),
      (error) => { onError?.(error); return write(envelope); },
    );
    return pending;
  };
}
