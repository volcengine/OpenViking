// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared by the live ledger and the Console's TEMP archive projections.
// A flow orders by provider time. Case evidence orders by local receipt.
// The expression for topics must match reviewTimeline, including empty IDs.
const targets = {
  connector_events_chat_thread: `connector_events(NULLIF(thread_id,''), chat_id, seq, connector_instance, kind)`,
  connector_events_all_time: `connector_events(chat_id, COALESCE(NULLIF(create_time_ms,0),received_at_ms), seq)
    WHERE kind='message.created'`,
  connector_events_chat_time: `connector_events(chat_id, NULLIF(thread_id,''), COALESCE(NULLIF(create_time_ms,0),received_at_ms), seq)
    WHERE kind='message.created'`,
  connector_events_catalog: `connector_events(json_array(connector_instance, source), seq DESC)
    WHERE kind='message.created' AND chat_id IS NOT NULL AND chat_id!=''`,
  connector_events_chat_received: `connector_events(chat_id, received_at_ms) WHERE kind = 'message.created'`,
  outbox_fallback: `outbox(chat_id, inbound_seq) WHERE json_valid(conv_key) IS NOT 1`,
  outbox_chat_time: `outbox(chat_id, COALESCE(sent_at_ms,created_at_ms), id)
    WHERE action IN ('message.reply','message.send') AND status IN ('SENT','UNCERTAIN')`,
  outbox_chat_thread: `outbox(chat_id, CASE WHEN json_valid(conv_key) THEN NULLIF(json_extract(conv_key,'$[4]'),'') END,
    COALESCE(sent_at_ms,created_at_ms), id)`,
  outbox_chat_sent: `outbox(chat_id, sent_at_ms) WHERE status = 'SENT' AND sent_at_ms IS NOT NULL`,
  outbox_conversation: `outbox(conv_key) WHERE conv_key IS NOT NULL`,
  outbox_inbound: `outbox(inbound_seq) WHERE inbound_seq IS NOT NULL`,
};

export function hasReviewIndexes(indexes) {
  return Object.keys(targets).every((name) => indexes.has(name));
}

export function reviewIndexes(prefix = '') {
  return Object.entries(targets).map(([name, target]) =>
    `CREATE INDEX IF NOT EXISTS ${name} ON ${prefix}${target};`).join('\n');
}
