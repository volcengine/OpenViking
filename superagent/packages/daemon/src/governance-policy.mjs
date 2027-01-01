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
    .replace(/(?:https?|file|viking):\/\/(?:(?!\):|[).,;!]\p{Script=Han})[^\s<>"'`，。、；：！？（）【】“”‘’])+/giu, url => {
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
