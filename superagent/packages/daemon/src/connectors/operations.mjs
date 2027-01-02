// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { AsyncLocalStorage } from 'node:async_hooks';

// A single send can involve multiple concurrent CLI/API calls. Do not let
// stricter response checks leak to an ordinary message on the same client.
export const timerSend = new AsyncLocalStorage();

export function negativeReceipt(value, allowPending = false) {
  const status = String(value?.status ?? '').trim().toLowerCase();
  return Boolean(value?.error || value?.ok === false || value?.success === false || value?.sent === false
    || value?.dry_run || value?.dryRun || value?.timedOut || value?.timeout
    || (!allowPending && (status === 'pending' || status === 'queued'))
    || ['failed', 'rejected', 'uncertain', 'error', 'timeout', 'unconfirmed', 'unknown'].includes(status)
    || [value?.code, value?.ret, value?.errcode, value?.err_code, value?.error_code, value?.retcode].some(code => code != null && code !== 0 && code !== '0'));
}

// Connector operation name -> client call. Outbound actions and queries arrive
// here only after the Core has checked authority, freshness, content and
// idempotency; a client exposes only the operations its manifest declares.
const OPERATIONS = {
  'message.send': (client, input) => client.sendMessage(input),
  'message.reply': (client, input) => client.replyMessage(input),
  'message.react': (client, input) => client.reactMessage(input),
  'message.reaction.delete': (client, input) => client.deleteReaction(input),
  'message.retract': (client, input) => client.retractMessage(input),
  'message.media': (client, input) => client.getMedia(input),
  'message.versions': (client, input) => client.getMessageVersions(input),
  'chat.list': (client, input) => client.listChats(input),
  'chat.messages': (client, input) => client.listChatMessages(input),
  'message.search': (client, input) => client.searchMessages(input),
  'thread.messages': (client, input) => client.listThreadMessages(input),
  'chat.members.list': (client, input) => client.listChatMembers(input.chat_id, input),
  'chat.get': (client, input) => client.getChatName(input.chat_id),
  'card.update': (client, input) => client.updateCard(input.message_id, input.card, input.header_icon),
  'meeting.join': (client, input) => client.joinMeeting(input),
  'meeting.leave': (client, input) => client.leaveMeeting(input.meeting_id),
  'meeting.events.list': (client, input) => client.listMeetingEvents(input),
};

export async function invokeOperation(client, name, input) {
  const operation = OPERATIONS[name];
  if (!operation) throw new Error(`unsupported connector action: ${name}`);
  if (input?.require_receipt && (name === 'message.send' || name === 'message.reply')) {
    return timerSend.run(true, operation, client, input);
  }
  return await operation(client, input);
}
