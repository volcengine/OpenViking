// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { eventMessage } from '../connectors/protocol.mjs';
import { dingTalkIdValue, DWS_DIRECT } from './ids.mjs';
const MAX_DIRECT_TEXT_BYTES = 16_384;
const MAX_DIRECT_EVENT_AGE_MS = 300_000;
const MAX_DIRECT_CLOCK_SKEW_MS = 60_000;

const enc = value => Buffer.from(value).toString('base64url');
const dec = value => Buffer.from(value, 'base64url').toString('utf8');
export const directChatId = conversationId => 'dtd_' + enc(conversationId);
export const directMessageId = (conversationId, message) => 'dtp_' + enc(conversationId) + '.' + enc(message);
export function parseDirectMessageTarget(id) {
  const match = /^dtp_([\w-]{1,342})\.([\w-]{1,342})$/.exec(id);
  if (!match) throw new Error('Invalid DingTalk private message ID');
  const conversationId = dec(match[1]);
  const message = dec(match[2]);
  if (!dingTalkIdValue(conversationId) || !dingTalkIdValue(message) || enc(conversationId) !== match[1] || enc(message) !== match[2])
    throw new Error('Invalid DingTalk private message ID');
  return { conversationId, message };
}
export function validDirectRoute(route) {
  return [route?.peerOpenId, route?.selfOpenId, route?.tenantId, route?.conversationId].every(dingTalkIdValue) && route.peerOpenId !== route.selfOpenId;
}
export function normalizeDirectMessage(raw, route, now = Date.now()) {
  if (!validDirectRoute(route) || raw?.type !== DWS_DIRECT || raw.sender_open_dingtalk_id !== route.peerOpenId ||
      raw.conversation_id !== route.conversationId || !dingTalkIdValue(raw.message_id) || typeof raw.content !== 'string' ||
      Buffer.byteLength(raw.content) > MAX_DIRECT_TEXT_BYTES || !raw.content.trim()) return null;
  const time = raw.event_time ?? raw.timestamp;
  if (!Number.isSafeInteger(time) || time < now - MAX_DIRECT_EVENT_AGE_MS || time > now + MAX_DIRECT_CLOCK_SKEW_MS) return null;
  const id = directMessageId(route.conversationId, raw.message_id);
  return eventMessage('dingtalk',{id:'message:'+id,kind:'message.created',occurred_at:time,
    subject:{type:'message',id},actor:{type:'user',id:route.peerOpenId},content:{text:raw.content.trim()},
    conversation:{type:'p2p',id:directChatId(route.conversationId),tenant_id:route.tenantId},message:{id,type:'text'},
    reply_route:{action:'message.reply',input:{message_id:id}}});
}
