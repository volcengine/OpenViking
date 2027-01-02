// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { isDeepStrictEqual } from 'node:util';
import { larkGroup, sameGroup } from './lark-group-access.mjs';
import { resolveAudience } from './governance-policy.mjs';

export function deliveryBinding(store, id) {
  const row = store.db.prepare('SELECT detail_json FROM cognition_journal WHERE dedupe_key = ?').get('outbox:' + id);
  try { return JSON.parse(row.detail_json).larkDelivery; } catch { return false; }
}

// Never reuse a provider key after switching the account or destination.
export function sameDelivery(store, id, binding) {
  return isDeepStrictEqual(deliveryBinding(store, id), binding);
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
  return { ...scope.conversation, account: scope.account, recipient: scope.recipient, threadRootId: scope.threadRootId };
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

// A missing pre-upgrade field can be corroborated, conflicting deliveries cannot.
function sentMessage(store, connector, messageId) {
  const rows = store.db.prepare(`SELECT o.chat_id, o.status, o.action, o.caller, o.payload_json, o.result_json, j.detail_json
    FROM outbox o LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
    WHERE o.connector = ? AND o.remote_message_id = ? AND o.action IN ('message.send', 'message.reply')
    LIMIT 2`).all(connector, messageId);
  if (!rows.length) return null;
  const [row] = rows;
  if (rows.length !== 1 || row.status !== 'SENT') return false;
  try {
    const input = JSON.parse(row.payload_json);
    const receipt = JSON.parse(row.result_json);
    const { notify, larkDelivery: proof } = JSON.parse(row.detail_json ?? '{}');
    if (!input || receipt?.message_id !== messageId || proof === null) return false;
    return { ...row, input, receipt, proof, notify };
  } catch { return false; }
}

// Only an old first-contact card could have been registered as a group.
// Without an account binding, require this exact bot echo and an adjacent
// owner DM. Never look further back for a matching sender.
function legacyCard(store, card, row, target, original, action) {
  if (!target || card.thread_id || card.threadRootId || row.chat_id || row.receipt.thread_id
      || row.notify !== 'owner' || card.tenant_id !== target.tenantKey) return false;
  if (!row.proof) {
    if (original?.messageType !== 'interactive' || original.threadId
        || !sameGroup(original, target)) return false;
    if (target.seq === original.seq && action === 'message.reply') {
      const previous = store.db.prepare(`SELECT sender_id, sender_type FROM connector_events
        WHERE source = 'lark' AND kind = 'message.created' AND chat_id = ? AND connector_instance = ?
          AND tenant_key = ? AND chat_type = 'p2p' AND seq < ? ORDER BY seq DESC LIMIT 1`)
        .get(target.chatId, target.connectorInstance, target.tenantKey, target.seq);
      return previous?.sender_type === 'user' && previous.sender_id === row.input.user_id;
    }
  }
  return target.senderType === 'user' && target.senderId === row.input.user_id;
}

function ownerMatches(owner, recipient) {
  return Boolean(recipient && owner?.id === recipient && owner.target?.user_id === recipient);
}

function privateCardMatches(card, row, { account, connector, owner }) {
  const binding = row?.proof;
  return card.type === 'p2p' && (!owner?.id || owner.id === card.recipient)
    && (!owner?.target?.user_id || owner.target.user_id === card.recipient)
    && (!row || (row.input.user_id === card.recipient && row.receipt.chat_id === card.id))
    && (!binding || (binding.connectorInstance === connector && binding.recipient === card.recipient
      && (!account || binding.account === account)));
}

// The registration already binds profile, connector and operator. Do not
// require live identities for DMs, but reject conflicting known identities.
export function cardConversation({ store, connectors }, scope, profile, messageId, operator) {
  const { instance: connector, conversation, recipient } = scope;
  const account = connectors.connector?.(connector)?.self?.id;
  const owner = connectors.owner?.(connector);
  if (scope.account && account && scope.account !== account) return null;
  // Before recipient registration, notify_owner used the same scope as an
  // ordinary card in an existing DM. Only an unthreaded card can be one.
  if (!recipient && (conversation.thread_id || !['group', 'p2p'].includes(conversation.type))) return conversation;
  const row = scope.account && recipient ? null : sentMessage(store, connector, messageId);
  if (row === false || (row?.proof && account && row.proof.account !== account)) return null;
  if (recipient) {
    return privateCardMatches({ ...conversation, recipient }, row, { account, connector, owner }) ? conversation : null;
  }
  if (!row?.input.user_id && row?.notify !== 'owner') return conversation;
  if (operator !== row.input.user_id || (conversation.type === 'group' && !ownerMatches(owner, operator))) return null;
  const target = larkTarget(store, { connector, chatId: conversation.id, messageId, account, profile, owner,
    action: 'message.reply', enabled: true }, row);
  return target?.chatType === 'p2p' ? { ...conversation, type: 'p2p', tenant_id: target.tenantKey } : null;
}

function sentTarget(store, { connector, chatId, account, owner, action, fence }, original, row, card) {
  const retract = action === 'message.retract';
  if (retract && !row) return null;
  if (!row && !card) return original;
  const { input, receipt, proof } = row ?? {};
  if ([row?.chat_id, input?.chat_id, receipt?.chat_id, card?.id].some(id => id != null && id !== chatId)) return null;
  if (row?.notify === 'owner' && !input.user_id) return null;
  if (proof && (proof.connectorInstance !== connector || !proof.account || (account && proof.account !== account))) return null;
  if (original && (original.senderId !== (account || proof?.account) || !['app', 'bot'].includes(original.senderType))) return null;
  const own = account && account !== '-' && account !== 'bot' && (proof || original);
  let target;
  if (input?.user_id) {
    const recipient = input.user_id;
    const registered = card?.recipient === recipient || (own && proof?.recipient === recipient);
    const ownerRoute = card?.type === 'p2p' && !card.recipient && row.notify === 'owner'
      ? privateCardMatches({ ...card, recipient }, row, { account, connector, owner })
      : ownerMatches(owner, recipient) || (!owner && registered);
    if (!ownerRoute || row.action !== 'message.send' || input.chat_id || receipt.chat_id !== chatId
        || (receipt.user_id != null && receipt.user_id !== recipient) || (proof && proof.recipient !== recipient)
        || (card && input.content?.type !== 'card') || (row.notify !== 'owner' && row.caller !== 'daemon')) return null;
    target = chatTarget(store, connector, chatId);
    if (target === false || (target && target.chatType !== 'p2p')) return null;
    if (card?.type === 'group') {
      if (!own || !legacyCard(store, card, row, target, original, action)) return null;
    } else if (target && target.senderId !== recipient
        && !(target.senderId === (account || proof?.account) && ['app', 'bot'].includes(target.senderType))) return null;
    target ??= { connectorInstance: connector, chatId, chatType: 'p2p', tenantKey: card?.tenant_id ?? null };
  } else if (proof) {
    if (row.chat_id !== chatId || (!account && proof.chatType !== 'p2p')) return null;
    target = proof;
  } else {
    // A legacy reply can carry its decision chat. Verify the actual parent.
    target = chatTarget(store, connector, chatId);
    if (target === false) return null;
    if (!target && card) target = { connectorInstance: connector, chatId, chatType: card.type, tenantKey: card.tenant_id };
    if (!target || (!receipt?.chat_id && !card && input?.chat_id !== chatId
        && !(input?.message_id && sameGroup(originalMessage(store, connector, input.message_id), target)))) return null;
  }
  if ((original && (original.chatType !== target.chatType || !sameGroup(original, target)))
      || (card && ((!input?.user_id && card.type !== target.chatType) || (card.tenant_id && card.tenant_id !== target.tenantKey)))) return null;
  // Preserve the pre-upgrade private route only for a confirmed same-DM
  // delivery. Group and user-addressed retractions always need the sender.
  if (retract && !own) {
    if (!account || account === '-' || account === 'bot' || proof || input.user_id || card || target.chatType !== 'p2p'
        || row.chat_id !== chatId || (!receipt.chat_id && !input.chat_id && !input.message_id)
        || fence?.source !== 'lark' || fence.chat_type !== 'p2p' || !sameGroup(store.inboundBySeq(fence.seq), target)) return null;
  }
  return { source: 'lark', connectorInstance: target.connectorInstance, chatId: target.chatId,
    external: original?.external === true || target.external === true ? true : undefined,
    tenantKey: target.tenantKey, chatType: target.chatType, account: own ? account : null };
}

// A conflict (false) blocks even with group rules disabled. An unknown
// destination (null) grants no authority under enabled group controls.
export function larkTarget(store, options, sent) {
  const { connector, chatId, action, messageId } = options;
  if (!chatId) return null;
  let target;
  if (action === 'message.send') {
    target = chatTarget(store, connector, chatId);
  } else {
    if (!messageId) return null;
    const card = registeredCard(store, connector, messageId, options.profile);
    if (card === false || (card && card.id !== chatId)) return false;
    if (card?.account && options.account && card.account !== options.account) return false;
    if (!options.enabled && card?.recipient && card.account && action !== 'message.retract') {
      if (!privateCardMatches(card, null, options)) return false;
      return { source: 'lark', connectorInstance: connector, chatId, chatType: 'p2p', tenantKey: card.tenant_id };
    }
    // An owner notification never starts in a group thread. With the policy
    // off and no account to bind, ordinary replies need no delivery history.
    if (!options.enabled && !options.account && !card?.recipient && (!card || card.thread_id)) return null;
    const row = sent ?? sentMessage(store, connector, messageId);
    if (row === false) return card ? false : null;
    if (row?.proof && options.account && row.proof.account !== options.account) return false;
    if (card?.recipient && !privateCardMatches(card, row, options)) return false;
    const legacy = card && !card.recipient && (row?.input.user_id || row?.notify === 'owner');
    if (!options.enabled && !legacy && !card?.recipient && (action !== 'message.reply' || !options.account)) return null;
    const original = originalMessage(store, connector, messageId);
    target = original !== false && sentTarget(store, options, original, row, card);
    if ((legacy || (card?.recipient && action === 'message.retract')) && !target) return false;
  }
  if (!target || target.chatId !== chatId || target.connectorInstance !== connector
      || !['group', 'p2p', 'doc_comment'].includes(target.chatType)) return null;
  if (larkGroup(target) && !sameGroup(target, target)) return null;
  return resolveAudience(store.db, target);
}
