// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { readReceipts } from '../lark-receipt-settings.mjs';
import { resolveReplyTarget } from '../runtime-input.mjs';

// An automatic receipt acknowledges admission, never a decision or a final answer.
// Track each message separately, including two requests in the same chat.
export class LarkReceipts {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.work = new Set();
  }

  accept(items) {
    for (const { seq } of items) {
      if (seq == null || this.pending.has(seq)) continue;
      const work = this.send(seq).catch(error => {
        this.service.logger.warn('receipt_skipped', { seq, code: error.code ?? 'unavailable' });
      });
      this.work.add(work);
      void work.finally(() => this.work.delete(work));
    }
  }

  eligible(seq) {
    const { store, connectors } = this.service;
    const e = store.inboundBySeq(seq);
    if (!e || e.source !== 'lark' || e.status !== 'DONE' || e.kind !== 'message.created'
        || e.senderType !== 'user' || !['p2p', 'group'].includes(e.chatType) || !e.conversationKey
        || e.data?.context_only || e.listen === 'held' || !e.messageId || e.replyRoute?.action !== 'message.reply'
        || e.replyRoute.input?.message_id !== e.messageId || store.decisionOutcome(seq)) return;
    const text = typeof e.content === 'string' ? e.content : e.content?.text ?? '';
    if (/不用表情|不要加?表情|免打扰|静默|勿回|别回|(?:无需|不用|不要|不必)(?:回复|回执|表情|确认|进度)|(?:只|仅)(?:回复|返回|输出|给)|no (?:reply|reaction|acknowledg|updates)|do not (?:reply|send)|silent|only\b/i.test(text)) return;
    if (e.chatType === 'group' && (/私聊|私下|私信|不要在群|别在群|privately|direct message/i.test(text)
        || (!['me', 'mixed'].includes(connectors.mentionTarget?.(e)) && resolveReplyTarget(store, e)?.kind !== 'me'))) return;
    if (store.db.prepare("SELECT 1 FROM outbox WHERE inbound_seq=? AND action IN ('message.reply','message.send')").get(seq)) return;
    return e;
  }

  async send(seq) {
    const s = this.service;
    const settings = readReceipts(s.config.dataDir);
    if (!settings.enabled) return;
    const e = this.eligible(seq);
    if (!e || !settings[e.chatType]) return;
    if (s.store.db.prepare("SELECT 1 FROM outbox WHERE inbound_seq=? AND action='message.react'").get(seq)) return;
    const { connectorInstance: connector, messageId, chatId, conversationKey: convKey } = e;
    const scope = { chatId, threadId: e.threadId ?? null, convKey };
    const base = { connector, scope, inboundSeq: seq, final: false };
    const entry = { active: true };
    this.pending.set(seq, entry);
    try {
      const spec = s.actionSpec(connector, 'message.react', chatId);
      if (!spec || spec.approval) return;
      const caller = { trace: { tool: 'lark_receipt' } };
      const ref = [connector, e.eventId];
      let result;
      try {
        result = await s.deliver({
          ...base, caller, action: 'message.react', input: { message_id: messageId, emoji_type: 'OnIt' },
          key: s.key(null, 'reaction', connector, ref, ref, messageId, 'OnIt', true),
          metadata: { acknowledgement: true, temporary: settings.autoRemove }, summary: '[reaction OnIt]',
        });
      } catch (error) {
        // A policy veto, timeout or lost connection must not trigger a second delivery.
        if (!caller.trace.invoked || /timed? ?out|timeout|uncertain|recalled|withdrawn|230011|ECONNRESET|socket hang up/i.test(error.message)) throw error;
      }
      if (result) {
        if (result.dry_run || result.duplicate || !settings.autoRemove || !result.reaction_id) return;
        entry.token = { connector, messageId, scope: convKey, reactionId: result.reaction_id, outboxId: result.outbox_id };
        this.sweep();
        return;
      }
      if (!settings.textFallback || !entry.active) return;
      const latest = readReceipts(s.config.dataDir);
      if (!latest.enabled || !latest[e.chatType] || !latest.textFallback || this.eligible(seq)?.messageId !== messageId) return;
      const reply = s.actionSpec(connector, 'message.reply', chatId);
      const inThread = Boolean(e.threadId || e.threadRootId);
      const text = '已收到，正在处理这项请求。';
      if (!reply?.content?.includes('markdown') || reply.approval || reply.interim === false || (inThread && !reply.thread)
          || text.length > Math.min(s.config.maxReplyChars, reply.max_text_chars ?? Infinity)) return;
      await s.deliver({
        ...base, caller: { trace: { tool: 'lark_receipt' } }, action: 'message.reply',
        input: { message_id: messageId, content: { type: 'markdown', text }, reply_in_thread: inThread },
        key: s.key(null, 'lark-receipt', connector, seq), summary: text, metadata: { interim: true, acknowledgement: true },
      });
    } finally {
      if (!entry.token) this.pending.delete(seq);
    }
  }

  finish(seqs = []) {
    for (const seq of seqs) {
      const entry = this.pending.get(seq);
      if (entry) entry.active = false;
    }
    this.sweep();
  }

  // A worker can outlive its router turn. A late reaction can also arrive
  // after both ended, so sweep again when the connector returns its ID.
  sweep(force = false) {
    const { tasks } = this.service;
    for (const [seq, { active, token }] of this.pending) {
      if (!token || (active && !force)) continue;
      if (!force && tasks?.db.prepare(`SELECT 1 FROM task_rounds r JOIN tasks t ON t.id=r.task_id AND t.round=r.round
        WHERE r.origin_seq=? AND t.status IN ('queued','running') LIMIT 1`).get(seq)) continue;
      this.pending.delete(seq);
      void this.service.deleteTemporaryReaction(token, token.scope, force ? 'shutdown' : 'turn_end');
    }
  }

  async close() {
    for (const entry of this.pending.values()) entry.active = false;
    await Promise.allSettled([...this.work]);
    this.sweep(true);
  }
}
