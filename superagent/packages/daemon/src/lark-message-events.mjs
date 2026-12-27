// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { normalizeEvent } from './event.mjs';

export const LARK_MESSAGE_EVENT_KINDS = new Set(['message.recalled', 'message.reaction.created', 'message.reaction.deleted']);

// A person the Lark event does not name (a reaction, a card click or a recall
// names only who did it, and the Connector's read of a sender's name can time
// out) keeps the name they last had in this Connector's events.
export function withLastKnownName(store, event) {
  if (!event.actor || event.senderName || event.senderId === 'bot' || event.data?.supported === false) return event;
  const name = store.latestSenderName(event.connectorInstance, event.senderId);
  if (!name) return event;
  const actor = { ...event.actor, name };
  return { ...event, actor, senderName: name, envelope: { ...event.envelope, actor } };
}

// Places a Lark recall or reaction in the conversation of the message it is
// about, from the daemon's own history: a recall by the message someone sent
// here, a reaction only by the bot's newest message in that chat/thread, where
// people answer it with an OK. Reactions name no chat, and a recall's thread
// is only known here. Anything else (an unknown message, a reaction on another
// message, the bot's own reaction, the recall of the bot's own message) is not
// shown to the Agent.
export function resolveLarkMessageEvent(db, event) {
  const target = event.data.target_message_id;
  const instance = event.connectorInstance;
  const ignore = () => ({ ...event, data: { ...event.data, supported: false } });
  const inbound = event.kind !== 'message.recalled' ? null : db.prepare(`SELECT chat_id, chat_type, tenant_key, thread_id, thread_root_id, sender_id, sender_type
    FROM connector_events WHERE connector_instance = ? AND message_id = ? AND kind = 'message.created'
    ORDER BY seq DESC LIMIT 1`).get(instance, target);
  let place = inbound;
  if (!place) {
    const own = db.prepare(`SELECT chat_id, thread_id FROM cognition_journal
      WHERE COALESCE(json_extract(detail_json, '$.connectorInstance'), json_extract(detail_json, '$.source'), 'lark') = ?
        AND message_id = ? AND actor = 'me' AND chat_id IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(instance, target);
    if (!own || event.kind === 'message.recalled') return ignore();
    const newest = db.prepare(`SELECT message_id FROM cognition_journal
      WHERE COALESCE(json_extract(detail_json, '$.connectorInstance'), json_extract(detail_json, '$.source'), 'lark') = ?
        AND actor = 'me' AND chat_id = ? AND thread_id IS ? AND message_id IS NOT NULL AND status = 'COMMITTED'
        AND COALESCE(json_extract(detail_json, '$.action'), 'message.send') IN ('message.send', 'message.reply')
      ORDER BY seq DESC LIMIT 1`).get(instance, own.chat_id, own.thread_id ?? null);
    if (newest && newest.message_id !== target) return ignore();
    const chat = db.prepare(`SELECT chat_type, tenant_key FROM connector_events
      WHERE connector_instance = ? AND chat_id = ? AND kind = 'message.created' ORDER BY seq DESC LIMIT 1`).get(instance, own.chat_id);
    if (!chat) return ignore();
    place = { ...chat, chat_id: own.chat_id, thread_id: own.thread_id, thread_root_id: null };
  }
  if (event.data.chat_id && event.data.chat_id !== place.chat_id) return ignore();
  // A recall names no one; its author is who recalled it unless an admin did.
  const actor = event.actor ?? (event.data.recall_type === 'message_owner' && place.sender_id
    ? { id: place.sender_id, type: place.sender_type || 'user' } : null);
  return normalizeEvent({
    ...event.envelope,
    actor,
    conversation: { id: place.chat_id, type: place.chat_type, tenant_id: place.tenant_key ?? null,
      thread_id: place.thread_id ?? null },
    message: { ...event.envelope.message, parent_id: target, root_id: place.thread_root_id ?? null,
      thread_root_id: place.thread_root_id ?? null },
    reply_route: event.kind === 'message.recalled' ? null : { action: 'message.reply', input: { message_id: target } },
  });
}
