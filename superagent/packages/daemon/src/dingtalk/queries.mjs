// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { chatId, dwsFileAttachment, dwsFileLabel, messageId, parseChatId } from './events.mjs';

export function dwsQueryGroup(policy, id) {
  if (!id) throw new Error('DingTalk DWS queries require chat_id');
  const group = parseChatId(id);
  if (policy.route(group).channel !== 'dws') {
    throw new Error('DingTalk queries require a group enabled for DWS');
  }
  return group;
}

function rows(page, key) {
  if (!Array.isArray(page?.[key])) throw new Error(`DingTalk DWS query returned invalid ${key} array`);
  return page[key];
}

export function dwsChatPage(page, policy, query, limit) {
  const needle = query.toLowerCase();
  const chats = rows(page, 'groups').filter(group => policy.route(group.conversationId).channel === 'dws'
    && (group.name ?? '').toLowerCase().includes(needle))
    .map(group => ({
      chat_id: chatId(group.conversationId), name: group.name ?? null, chat_status: 'normal',
      tenant_key: policy.dws.tenantId,
    }));
  return { chats: chats.slice(0, limit), has_more: chats.length > limit || incomplete(page) };
}

export function dwsHistoryPage(page, group, tenantId) {
  const id = chatId(group);
  const messages = rows(page, 'messages').flatMap(message => {
    if (message.conversationId !== group) throw new Error('DingTalk DWS returned a message outside the requested group');
    const fallback = dwsFileAttachment(message.text);
    const listed = (message.resourceRefs ?? []).filter(ref => ref.resourceIdType === 'fileId')
      .map(ref => ({ id: ref.resourceId, type: 'file', name: ref.name }));
    const attachments = listed.length ? listed : fallback ? [fallback] : [];
    const text = typeof message.text === 'string' && !fallback ? message.text : '';
    if (!text && !attachments.length) return [];
    const message_id = messageId(group, message.messageId);
    return [{
      message_id,
      chat_id: id,
      tenant_key: tenantId,
      conversation: { id, type: 'group', tenant_id: tenantId },
      create_time: message.createTime,
      msg_type: attachments.length ? 'file' : 'text',
      sender: { id: message.senderId ?? null, name: message.sender ?? null, type: 'unknown' },
      content: [text, ...attachments.map(file => dwsFileLabel(file, message_id))].filter(Boolean).join('\n'),
      ...(attachments.length ? { attachments } : {}),
    }];
  });
  return { chat_id: id, messages, has_more: incomplete(page) };
}

export function dwsMemberPage(page, group, userId, limit) {
  if (page.conversationId !== group) throw new Error('DingTalk DWS returned members outside the requested group');
  const members = [...rows(page, 'users').map(member => dwsMember(member, false, userId)),
    ...rows(page, 'bots').map(member => dwsMember(member, true, userId))];
  return { members: members.slice(0, limit), has_more: members.length > limit || incomplete(page) };
}

function dwsMember(member, isBot, userId) {
  return { user_id: member.openDingtalkId, name: member.name ?? null, is_bot: isBot,
    is_self: isBot ? false : userId ? member.openDingtalkId === userId : null, deleted: null };
}

function incomplete(page) {
  return page.hasMore === true || page.partial === true || page.complete === false
    || (Array.isArray(page.failures) && page.failures.length > 0);
}
