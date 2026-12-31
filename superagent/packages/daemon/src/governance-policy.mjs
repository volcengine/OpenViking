// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { groupAccess, larkGroup, sameGroup } from './lark-group-access.mjs';
import { knownGroupExternal } from './runtime-input.mjs';

// Do not write an inferred value into the original connector envelope.
// Queueing, delegation and delivery must agree on the effective audience.
export function resolveAudience(db, event) {
  if (!larkGroup(event) || !db || event.external === true) return event;
  // A new observation supersedes history at ingress. Before acting on a
  // stored trigger, also check for a newer change to external membership.
  if (event.external === false && event.seq == null && event.kind === 'message.created') return event;
  const external = knownGroupExternal(db, event.connectorInstance, event.tenantKey, event.chatId);
  return { ...event, external: external ?? event.external };
}

// origin_scope is conversationKeyFor() at creation, retained after event
// cleanup. Only its connector, tenant and group identify the task audience.
export function sameTaskGroup(task, event, store) {
  if (!larkGroup(event) || task?.origin_source !== 'lark' || task.origin_chat_type !== 'group') return false;
  let key;
  try { key = JSON.parse(task.origin_scope); } catch { return false; }
  if (!Number.isSafeInteger(task.origin_seq) || task.origin_seq < 1) return false;
  const origin = store.acceptedRow(task.origin_seq);
  if (origin && (origin.scope_key !== task.origin_scope || origin.source !== task.origin_source
      || origin.connector_instance !== task.origin_instance || origin.chat_id !== task.origin_chat
      || origin.chat_type !== task.origin_chat_type || origin.event_id !== task.origin_event)) return false;
  return Array.isArray(key) && key.length === 5 && key[1] === 'conversation'
    && (key[4] === null || (typeof key[4] === 'string' && key[4].length > 0 && key[4] === task.origin_thread))
    && key[0] === task.origin_instance && key[3] === task.origin_chat
    && sameGroup(event, { connectorInstance: key[0], tenantKey: key[2], chatId: key[3] });
}

export function externalRule(policy, event, target) {
  if (!larkGroup(event) || !larkGroup(target) || event.external !== true || target.external !== true || !sameGroup(event, target)) return null;
  return policy.externalRules?.find(rule => sameGroup(rule, event));
}

function externalNumber(value, offset, text, rule) {
  if (rule?.allowTicketNumber && /^\d{8}$/.test(value) && !/[\w-]/.test(text[offset + 8] ?? '')
      && /(?:^|[\s，。；])工单号[ \t]*[:：][ \t]*$/u.test(text.slice(0, offset))) {
    return value;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + 'T00:00:00Z');
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  return '[号码已隐藏]';
}

// Deterministic outbound masks, in addition to the model's audience rules.
// Do not attempt to inspect arbitrary attachments, cards, rich links or quotes.
export function redactExternal(text, rule) {
  // Substitute only whole, approved document URLs. The marker cannot be
  // supplied by the caller. A surrounding secret or internal-only passage
  // can still remove it along with the rest of that passage.
  const documents = [];
  const safe = text.replaceAll('\0', '')
    .replace(/(?:https?|file|viking):\/\/(?:(?![).,;!]\p{Script=Han})[^\s<>`，。、；：！？（）【】“”‘’])+/giu, url => {
      const address = url.replace(/[).,;!?]+$/, '');
      const suffix = url.slice(address.length);
      if (!rule?.publicDocuments?.includes(address)) return '[链接已隐藏]' + suffix;
      return '\0' + (documents.push(address) - 1) + '\0' + suffix;
    })
    .replace(/(?:内部专用|内部资料|仅限内部|机密|保密|\bconfidential\b|\binternal only\b)[^\n]*/giu, '[内部内容已隐藏]')
    .replace(/(?:\b(?:authorization|api[_ -]?key|access[_ -]?token|token|password|secret)\b(?:[ \t]*[:=：]|[ \t]+(?=[a-z]*[\d_+/-]))|(?:\bbearer\b|口令|密码|密钥|令牌)[ \t:=：]+)[^\r\n，。]+/giu, '[凭据已隐藏]')
    .replace(/(?:[a-z]:(?!\/\/)[\\/]|\\\\|\/(?:home|Users|mnt|var|tmp|opt)\/)[^\r\n，。]+/giu, '[路径已隐藏]')
    .replace(/\b(?:(?:ou|oc|om|sk)[_-]|(?:on|cli|app)(?:_|-(?=[\w-]*\d)))[\w-]{6,}/giu, '[标识已隐藏]')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, '[邮箱已隐藏]')
    .replace(/\+?\d(?:[ ()-]*\d){7,}/gu, (value, offset, source) => externalNumber(value, offset, source, rule));
  return safe.replace(/\0(\d+)\0/g, (_, index) => documents[index]);
}

// A bare chat ID is usable only if the two ends of its indexed range
// agree on tenant and kind. Do not scan a busy chat to find its audience.
function chatTarget(store, connector, chatId) {
  const end = order => store.db.prepare(`SELECT seq, tenant_key, chat_type FROM connector_events
    WHERE chat_id = ? AND connector_instance = ? AND source = 'lark' AND kind = 'message.created'
    ORDER BY tenant_key ${order}, chat_type ${order}, seq ${order} LIMIT 1`).get(chatId, connector);
  // Missing history (null) may have a registered card. Conflicting history (false) may not.
  const last = end('DESC');
  if (!last) return null;
  const first = end('ASC');
  if (last.tenant_key !== first.tenant_key || last.chat_type !== first.chat_type) return false;
  return store.inboundBySeq(last.seq);
}

// Registration survives outbox retention. A card is only a destination
// on the profile and connector which registered the delivered message.
function registeredCard(store, connector, messageId, profile) {
  const row = store.db.prepare('SELECT profile, scope_json FROM lark_cards WHERE message_id = ?').get(messageId);
  if (!row) return null;
  let scope;
  try { scope = JSON.parse(row.scope_json); } catch { return false; }
  if (row.profile !== profile || scope?.instance !== connector || !scope.conversation) return false;
  return { ...scope.conversation, recipient: scope.recipient, threadRootId: scope.threadRootId };
}

// Owner notices are addressed by user ID. Route subsequent actions by the
// returned chat, never by the request's attribution or decision conversation.
export function larkSentScope(store, connector, messageId, profile) {
  const row = store.db.prepare(`SELECT CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.chat_id') END AS chat_id
    FROM outbox WHERE remote_message_id = ? AND connector = ? AND status = 'SENT'
    AND action IN ('message.send', 'message.reply') LIMIT 1`).get(messageId, connector);
  const chatId = row?.chat_id || registeredCard(store, connector, messageId, profile)?.id;
  return chatId ? { connector, chat_id: chatId, conv_key: null } : null;
}

function originalMessage(store, connector, messageId) {
  const rows = store.db.prepare(`SELECT seq FROM connector_events
    WHERE connector_instance = ? AND message_id = ? AND source = 'lark' AND kind = 'message.created' LIMIT 2`)
    .all(connector, messageId);
  if (rows.length > 1) return false;
  return rows.length ? store.inboundBySeq(rows[0].seq) : null;
}

function sentMessages(store, connector, messageId) {
  const rows = store.db.prepare(`SELECT o.chat_id, o.status, o.action, o.payload_json, o.result_json, j.detail_json
    FROM outbox o LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
    WHERE o.connector = ? AND o.remote_message_id = ? AND o.action IN ('message.send', 'message.reply')
    LIMIT 2`).all(connector, messageId);
  // Missing legacy fields can be corroborated. A damaged record cannot.
  try {
    return rows.map(row => {
      const payload = JSON.parse(row.payload_json);
      const receipt = JSON.parse(row.result_json ?? '{}');
      const journal = JSON.parse(row.detail_json ?? '{}');
      return {
        chat_id: row.chat_id, status: row.status, action: row.action, content_type: payload.content?.type,
        recipient: payload.user_id, requested: payload.chat_id, parent: payload.message_id,
        delivered_id: receipt.message_id, destination: receipt.chat_id,
        receiptRecipient: receipt.user_id, receiptThread: receipt.thread_id,
        notify: journal.notify, proof: journal.larkDelivery,
      };
    });
  } catch { return null; }
}

// A first-contact owner card can be marked as a group in older databases.
// Its delivery must be verifiable even when group controls are switched off.
export function needsOwnerCardCheck(store, connector, messageId, profile) {
  const card = registeredCard(store, connector, messageId, profile);
  if (card === false || card?.recipient) return true;
  if (card?.type !== 'group') return false;
  const sent = sentMessages(store, connector, messageId);
  return !sent || sent.some(row => row.recipient || row.notify === 'owner');
}

// Older user-addressed cards were registered as groups before the first DM.
// Consult the same evidence as a reply, without editing the historical scope.
export function ownerCardConversation({ store, connectors }, scope, profile, messageId, operator) {
  const { instance: connector, conversation } = scope;
  const sent = sentMessages(store, connector, messageId);
  if (!sent) throw new Error('invalid card delivery record');
  if (!scope.recipient && !sent.some(row => row.recipient || row.notify === 'owner')) return conversation;
  const owner = connectors.owner?.(connector);
  if (operator !== owner?.id || operator !== owner.target?.user_id) throw new Error('invalid owner card operator');
  const original = originalMessage(store, connector, messageId);
  const account = connectors.connector?.(connector)?.self?.id;
  const target = original !== false && sentTarget(store, {
    connector, chatId: conversation.id, messageId, account, profile, owner, action: 'message.reply',
  }, original, sent);
  if (target?.chatType !== 'p2p') throw new Error('unverified owner card destination');
  return { ...conversation, type: 'p2p', tenant_id: target.tenantKey ?? null };
}

function sentTarget(store, { connector, chatId, messageId, account, profile, owner, action }, original,
  sent = sentMessages(store, connector, messageId)) {
  let card = registeredCard(store, connector, messageId, profile);
  if (!sent || card === false || (card?.recipient && (card.type !== 'p2p' || card.recipient !== owner?.id
      || card.recipient !== owner.target?.user_id))) return null;
  if (!sent.length && !card) return action === 'message.retract' ? null : original;
  const [row] = sent;
  if (sent.length > 1 || (row && row.status !== 'SENT')
      || [row?.chat_id, row?.requested, row?.destination, card?.id].some(id => id != null && id !== chatId)) return null;
  const proof = row?.proof;
  const knownAccount = typeof account === 'string' && account.trim() && account !== '-';
  if (proof && (!knownAccount || proof.connectorInstance !== connector || proof.account !== account)) return null;
  if (original && original.senderId !== account) return null;
  // A legacy receipt proves a destination, not which bot sent it.
  const own = knownAccount && (proof || original);
  if (action === 'message.retract' && (!row || !own)) return null;

  let target;
  if (card && row && (card.recipient || row.notify === 'owner') && !row.recipient) return null;
  if (row?.recipient) {
    if (row.action !== 'message.send' || row.notify !== 'owner' || row.requested || row.destination !== chatId
        || row.delivered_id !== messageId || (card && row.content_type !== 'card') || row.recipient !== owner?.id
        || row.recipient !== owner?.target?.user_id || (proof && proof.recipient !== row.recipient)) return null;
    target = chatTarget(store, connector, chatId);
    if (target === false || (target && target.chatType !== 'p2p')) return null;
    if (card?.type === 'group' && !proof) {
      // A legacy receipt identifies the destination, not the sending bot.
      if (proof !== undefined || !target || !knownAccount || account === 'bot'
          || original?.messageType !== 'interactive'
          || !['app', 'bot'].includes(original.senderType) || original.threadId
          || !sameGroup(original, target) || card.tenant_id !== target.tenantKey) return null;
      // Only a reply or card callback can look past this exact sender echo.
      // Check its immediate predecessor, never search backwards for a grant.
      if (action === 'message.reply' && target.seq === original.seq) {
        const previous = store.db.prepare(`SELECT seq FROM connector_events INDEXED BY connector_events_lark_destination
          WHERE source = 'lark' AND kind = 'message.created' AND chat_id = ? AND connector_instance = ?
            AND tenant_key = ? AND chat_type = 'p2p' AND seq < ? ORDER BY seq DESC LIMIT 1`)
          .get(chatId, connector, target.tenantKey, original.seq);
        target = previous && store.inboundBySeq(previous.seq);
        if (!target || target.chatType !== 'p2p' || !sameGroup(original, target)) return null;
      }
    }
    if (target && target.senderId !== row.recipient) return null;
    if (card?.type === 'group') {
      if (card.thread_id || card.threadRootId || row.chat_id != null || !target || target.senderType !== 'user'
          || row.receiptThread || (row.receiptRecipient != null && row.receiptRecipient !== row.recipient)) return null;
      card = { ...card, type: 'p2p' };
    }
    target ??= { connectorInstance: connector, chatId, chatType: 'p2p', tenantKey: card?.tenant_id ?? null };
  } else if (proof) {
    if (row.chat_id !== chatId) return null;
    target = proof;
  } else {
    // Before delivery proofs, a reply's chat_id could be a decision fallback.
    // Corroborate it with the provider, registered card or exact parent.
    target = chatTarget(store, connector, chatId);
    if (target === false || (target && card?.recipient && target.senderId !== card.recipient)) return null;
    if (!target && card) target = { connectorInstance: connector, chatId, chatType: card.type, tenantKey: card.tenant_id };
    if (!target || (!row?.destination && !card && row?.requested !== chatId
        && !(row?.parent && sameGroup(originalMessage(store, connector, row.parent), target)))) return null;
  }
  if ((original && (original.chatType !== target.chatType || !sameGroup(original, target)))
      || (card && (card.type !== target.chatType || (card.tenant_id && card.tenant_id !== target.tenantKey)))) return null;
  return { source: 'lark', connectorInstance: target.connectorInstance, chatId: target.chatId,
    external: original?.external === true || target.external === true ? true : undefined,
    tenantKey: target.tenantKey, chatType: target.chatType, account: own ? account : null };
}

export function larkTarget(store, options) {
  const { connector, chatId, action, messageId } = options;
  if (!chatId) return null;
  let target;
  if (action === 'message.send') {
    target = chatTarget(store, connector, chatId);
  } else {
    if (!messageId) return null;
    const original = originalMessage(store, connector, messageId);
    if (original === false) return null;
    target = sentTarget(store, options, original);
  }
  if (!target || target.chatId !== chatId || target.connectorInstance !== connector
      || !['group', 'p2p', 'doc_comment'].includes(target.chatType)) return null;
  if (larkGroup(target) && !sameGroup(target, target)) return null;
  return resolveAudience(store.db, target);
}

export function guardDelivery(policy, { event, target, connector, chatId, action, input, interim, owner, toOwner, ownerReport = false, systemAlert = false }) {
  if (!policy) return null;
  const sourceGroup = larkGroup(event);
  if (sourceGroup && !toOwner && (event.connectorInstance !== connector || event.chatId !== chatId)) return 'other_chat';
  if (sourceGroup && toOwner) {
    if (groupAccess(policy, event) !== 'delegate') return 'other_chat';
    if (owner && !systemAlert) return null;
    if ((!ownerReport && !systemAlert) || action !== 'message.send' || chatId || input?.content?.type !== 'markdown'
      || input.content.mentions?.length || typeof input.content.text !== 'string') return 'other_chat';
    return null;
  }
  if (sourceGroup && !toOwner && (!larkGroup(target) || !sameGroup(event, target))) return 'other_chat';
  if (!larkGroup(target)) return null;
  if (event?.source === 'lark' && (event.connectorInstance !== connector || event.tenantKey !== target.tenantKey)) return 'other_chat';
  const access = groupAccess(policy, target);
  if (access === 'observe_only') return 'observe_only';
  if (interim && policy.hideIntermediateToolNoise) return 'intermediate_output_disabled';
  if (action === 'message.retract') return sourceGroup && target.account ? null : 'other_chat';
  if (action === 'message.react' || action === 'reaction.remove') return null;
  if (access !== 'external_redacted' && groupAccess(policy, event) !== 'external_redacted') return null;
  if (!['message.send', 'message.reply'].includes(action) || input?.content?.type !== 'markdown'
      || typeof input.content.text !== 'string'
      || /<at\b|@(?:all\b|所有人|全体成员)/iu.test(input.content.text)) return 'external_content_blocked';
  const mentions = input.content.mentions;
  if (mentions?.length && !(externalRule(policy, event, target)?.allowSenderMention
      && action === 'message.reply' && event.kind === 'message.created' && event.senderType === 'user'
      && event.seq === target.seq && input.message_id === event.messageId && /^ou_[A-Za-z0-9_-]{8,}$/.test(event.senderId)
      && mentions.length === 1 && mentions[0].id === event.senderId)) return 'external_content_blocked';
  return null;
}
