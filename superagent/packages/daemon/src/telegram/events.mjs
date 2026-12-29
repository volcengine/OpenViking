// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { eventMessage } from '../connectors/protocol.mjs';
import { integer } from './api.mjs';

export function localMessageId(botId, chatId, messageId) { return `tg:${botId}:${chatId}:${messageId}`; }

export function privateSender(message) {
  return message?.chat?.type === 'private' && !message.sender_chat && message.from?.is_bot === false
    && Number.isSafeInteger(message.from.id) && message.from.id > 0
    && Number.isSafeInteger(message.chat.id) && message.chat.id > 0;
}

const MAX_MENTIONS = 100;

export function groupChatId(message) {
  return ['group', 'supergroup'].includes(message?.chat?.type) && Number.isSafeInteger(message.chat.id) && message.chat.id < 0
    ? String(message.chat.id) : null;
}

// Who wrote a group line. An anonymous admin or a linked channel posts as a
// chat: Telegram then puts a shared placeholder account in `from`, which must
// not pass for a person. Other bots are ignored, so two bots cannot keep each
// other talking.
function groupActor(message) {
  const chat = message.sender_chat;
  if (chat) {
    if (!Number.isSafeInteger(chat.id) || chat.id >= 0) return null;
    return { id: String(chat.id), type: 'user', name: typeof chat.title === 'string' ? chat.title : null };
  }
  const from = message.from;
  if (from?.is_bot !== false || !Number.isSafeInteger(from.id) || from.id <= 0) return null;
  return { id: String(from.id), type: 'user',
    name: [from.first_name, from.last_name].filter((part) => typeof part === 'string' && part).join(' ') || null };
}

// Whom a line calls, from Telegram's own entities rather than a search for
// "@name" in the text. `/command@bot` calls that bot. Telegram gives no user
// id for "@username", so anyone but this bot keeps the username as the id.
function mentionsOf(message, bot) {
  const text = message.text ?? message.caption;
  const entities = message.entities ?? message.caption_entities;
  const mentions = new Map();
  if (typeof text !== 'string' || !Array.isArray(entities)) return [];
  for (const entity of entities) {
    if (entity?.type === 'text_mention' && Number.isSafeInteger(entity.user?.id)) {
      mentions.set(String(entity.user.id), typeof entity.user.first_name === 'string' ? entity.user.first_name : null);
    } else if (['mention', 'bot_command'].includes(entity?.type)
      && Number.isSafeInteger(entity.offset) && Number.isSafeInteger(entity.length)) {
      const name = /@([A-Za-z0-9_]{1,64})$/.exec(text.slice(entity.offset, entity.offset + entity.length))?.[1];
      if (!name) continue;
      const self = name.toLowerCase() === bot.username?.toLowerCase();
      mentions.set(self ? bot.id : `@${name.toLowerCase()}`, name);
    }
  }
  // The Core takes at most 100. Keep the bot's own, so the line still calls it.
  return [...mentions].map(([id, name]) => ({ id, name }))
    .sort((a, b) => (b.id === bot.id) - (a.id === bot.id)).slice(0, MAX_MENTIONS);
}

// `groups` holds the ids of the connected groups; without it only the owner's
// direct chat is read. `username` is the bot's own, to know when it is called.
export function normalizeUpdate(update, account, instance = 'telegram', { groups = new Set(), username = null } = {}) {
  integer(update?.update_id, 'update id');
  const message = update.message;
  const group = groupChatId(message);
  let actor;
  if (group) {
    if (!groups.has(group)) return null;
    actor = groupActor(message);
    if (!actor) return null;
  } else {
    if (!privateSender(message) || String(message.from.id) !== account.ownerId
      || String(message.chat.id) !== account.chatId) return null;
    actor = { id: account.ownerId, type: 'user' };
  }
  const chatId = group ?? account.chatId;
  const nativeId = integer(message.message_id, 'message id', 1);
  const at = integer(message.date, 'message timestamp') * 1000;
  if (!Number.isSafeInteger(at) || at < account.activatedAt) return null;
  // /start belongs to pairing, not the model (including old one-time secrets).
  if (typeof message.text === 'string' && /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(message.text)) return null;
  let text = message.text;
  let media = null;
  let item;
  if (Array.isArray(message.photo) && message.photo.length) {
    item = message.photo.at(-1);
    media = { kind: 'image', mimeType: 'image/jpeg', name: 'photo.jpg' };
  } else if (message.document) {
    item = message.document;
    media = { kind: 'file', mimeType: item.mime_type, name: item.file_name };
  }
  if (media) {
    if (typeof item?.file_id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(item.file_id)) throw new Error('Invalid Telegram media id');
    if (item.file_size !== undefined) integer(item.file_size, 'file size', 1);
    media = { ...media, id: item.file_id, size: item.file_size,
      name: typeof media.name === 'string' ? media.name.slice(0, 255) : null };
    text = [typeof message.caption === 'string' ? message.caption : '', `[${media.kind} attachment]`].filter(Boolean).join('\n');
  }
  if (typeof text !== 'string' || !text.trim()) return null;
  const id = localMessageId(account.botId, chatId, nativeId);
  const threadId = group && message.is_topic_message === true
    ? integer(message.message_thread_id, 'topic id', 1) : null;
  // Every line in a forum topic replies to the service message that opened the
  // topic unless the person quoted another one. That is not a quote.
  const parent = message.reply_to_message?.message_id === threadId ? null : message.reply_to_message;
  const parentId = parent?.chat?.id === message.chat.id && Number.isSafeInteger(parent.message_id) && parent.message_id > 0
    ? localMessageId(account.botId, chatId, parent.message_id) : null;
  // The Core may no longer hold the bot message a line quotes.
  const addressed = Boolean(group && parentId && String(parent.from?.id) === account.botId);
  return { id, nativeId, chatId, threadId, media, envelope: eventMessage('telegram', {
    instance, id: `${account.botId}:${update.update_id}`, kind: 'message.created', occurred_at: at,
    subject: { type: 'conversation', id: chatId }, actor,
    conversation: { id: chatId, type: group ? 'group' : 'p2p', tenant_id: account.botId,
      thread_id: threadId === null ? null : String(threadId) },
    message: { id, type: media?.kind ?? 'text', parent_id: parentId,
      mentions: group ? mentionsOf(message, { id: account.botId, username }) : [] },
    content: { text, attachments: media ? [{ id: media.id, type: media.kind, name: media.name }] : [] },
    reply_route: { action: 'message.reply', input: { message_id: id } },
    ...(addressed ? { data: { addressed } } : {}),
  }) };
}
