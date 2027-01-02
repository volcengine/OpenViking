// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { negativeReceipt } from './connectors/operations.mjs';
import { clientIdFor } from './weixin/client-id.mjs';

const id = value => typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value);

// Validate the connector's normalized result, not arbitrary IDs inside it.
// The same contract applies to a live send and to an interrupted settlement.
export function timerReceipt(kind, input, chatId, key, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || negativeReceipt(result) || negativeReceipt(result.data)
    || (result.data && ['message_id', 'chat_id', 'user_id'].some(k => result.data[k] != null && result[k] !== result.data[k]))) return false;
  const chat = chatId ?? input.chat_id;
  if (result.chat_id != null && (!id(result.chat_id) || (chat != null && result.chat_id !== chat))) return false;
  if (result.user_id != null && input.user_id != null && result.user_id !== input.user_id) return false;
  // A provider message ID does not override a different Weixin request ID.
  if (kind === 'weixin' && result.client_id != null
    && (!id(chat) || !id(key) || result.client_id !== clientIdFor(key, chat))) return false;
  if (result.message_id != null) {
    return id(result.message_id) && result.message_id !== input.message_id;
  }
  // Slack may finish sharing before the message appears in files.info.
  if (!id(chat) || result.chat_id !== chat) return false;
  if (kind === 'slack') return input.content?.type === 'file' && id(result.file_id);
  if (kind === 'dingtalk') return !input.user_id && chat.startsWith('dtc_') && id(result.process_query_key);
  // A client-generated ID alone is not an acknowledgement.
  return kind === 'weixin' && result.ret === 0 && id(result.client_id);
}

export function storedTimerReceipt(kind, row) {
  if (row.status !== 'SENT' || row.sent_at_ms == null || row.last_error != null) return false;
  try {
    const result = JSON.parse(row.result_json);
    const input = JSON.parse(row.payload_json);
    return (result.message_id ?? null) === row.remote_message_id
      && timerReceipt(kind, input, row.chat_id, row.idempotency_key, result);
  } catch { return false; }
}
