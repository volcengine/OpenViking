// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { resolveReplyTarget } from '../runtime-input.mjs';

export function eligibleReceipt(service, e) {
  if (e?.source !== 'lark' || e.kind !== 'message.created' || e.senderType !== 'user'
      || !e.conversationKey || !e.messageId || e.data?.context_only || e.listen === 'held'
      || e.replyRoute?.action !== 'message.reply' || e.replyRoute.input?.message_id !== e.messageId) return false;
  const settings = service.receiptSettings;
  if (!settings?.enabled || !settings[e.chatType]) return false;
  return e.chatType === 'p2p' || (e.chatType === 'group' &&
    (['me', 'mixed'].includes(service.connectors.mentionTarget?.(e)) || resolveReplyTarget(service.store, e)?.kind === 'me'));
}

// Only the Router chooses to take work. A message reaching the inbox, by
// itself, is never a reason to react or to infer intent from its words.
export function receiptHint(service, event) {
  if (!eligibleReceipt(service, event)) return '';
  return '[daemon] Feishu working receipts enabled. For work you take on yourself that warrants acknowledgement, '
    + 'use react_to_message with temporary=true and OnIt once instead of acknowledgement text. '
    + 'Creating or routing owner work handles that receipt for you. Set acknowledge=false for quiet work. '
    + 'Respect silence, privacy and any request to skip acknowledgement.';
}

// Automatic task receipts and Router temporary reactions share one key and
// the ActionService temporaryReactions registry. An advancing decision fence
// must never change the key for the same target message.
export async function workingReceipt(service, event, caller, fence = null) {
  const { seq, connectorInstance: connector, messageId, chatId, conversationKey: scope } = event;
  const settings = service.receiptSettings;
  const current = service.temporaryReactions.get(seq);
  if (current) return { duplicate: true, pending: !current.reactionId };
  const spec = service.actionSpec(connector, 'message.react', chatId);
  if (!spec || spec.approval) return { skipped: true };
  const token = { connector, messageId, scope, seq };
  service.temporaryReactions.set(seq, token);
  const base = {
    connector, fence, inboundSeq: seq, final: false,
    scope: { chatId, threadId: event.threadId ?? null, convKey: scope },
    metadata: { acknowledgement: true },
  };
  try {
    let result;
    try {
      result = await service.deliver({
        ...base, caller, action: 'message.react', input: { message_id: messageId, emoji_type: 'OnIt' },
        key: service.key(null, 'working-receipt', connector, messageId), summary: '[reaction OnIt]',
      });
    } catch (error) {
      // A structured, definite rejection is the only safe reason to send text.
      if (!caller.trace.invoked) throw error;
      if (!caller.trace.rejected || error.code !== 'reaction_rejected') {
        return { skipped: true, status: 'UNCERTAIN' };
      }
      if (!settings.textFallback || !service.receiptSettings?.textFallback || !eligibleReceipt(service, event)
          || service.temporaryReactions.get(seq) !== token || service.store.decisionOutcome(seq) === 'delivered') {
        return { skipped: true };
      }
      const reply = service.actionSpec(connector, 'message.reply', chatId);
      const inThread = Boolean(event.threadId || event.threadRootId);
      if (!reply?.content?.includes('markdown') || reply.approval || reply.interim === false || (inThread && !reply.thread)) {
        return { skipped: true };
      }
      const content = typeof event.content === 'string' ? event.content : event.content?.text ?? '';
      const text = /\p{Script=Han}/u.test(content) ? '已收到，正在处理。' : 'Got it, I’m working on it.';
      if (text.length > Math.min(service.config.maxReplyChars, reply.max_text_chars ?? Infinity)) return { skipped: true };
      const fallback = await service.deliver({
        ...base, caller, action: 'message.reply', summary: text,
        input: { message_id: messageId, content: { type: 'markdown', text }, reply_in_thread: inThread },
        key: service.key(null, 'working-receipt-text', connector, messageId),
      });
      return { ...fallback, fallback: true };
    }
    if (settings.autoRemove && result.reaction_id && !result.duplicate && !result.dry_run) {
      token.reactionId = result.reaction_id;
      token.outboxId = result.outbox_id;
      if (service.temporaryReactions.get(seq) !== token) await service.deleteTemporaryReaction(token, scope, 'late');
    }
    return result;
  } finally {
    if (!token.reactionId && service.temporaryReactions.get(seq) === token) service.temporaryReactions.delete(seq);
  }
}

export function acknowledgeTask(service, task, rows, input) {
  if (input.acknowledge === false) return ' Keep the request free of acknowledgements.';
  if (!service.receiptSettings?.enabled || service.tasks.reportsToOwner(task)) return '';
  let handled = false;
  for (const row of rows) {
    const event = service.store.inboundBySeq(row.seq);
    if (!eligibleReceipt(service, event) || event.status !== 'DONE') continue;
    handled = true;
    if (service.store.decisionOutcome(row.seq) || service.store.db.prepare(
      "SELECT 1 FROM outbox WHERE inbound_seq=? AND action IN ('message.reply','message.send','message.react') LIMIT 1"
    ).get(row.seq)) continue;
    const work = workingReceipt(service, event, { trace: { tool: 'task_receipt' } })
      .catch(error => service.logger.warn('receipt_skipped', { seq: row.seq, code: error.code ?? 'unavailable' }));
    service.receiptWork.add(work);
    void work.finally(() => service.receiptWork.delete(work));
  }
  return handled ? ' Feishu handles the working receipt. Do not send another acknowledgement.' : '';
}
