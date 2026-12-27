// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { knownGroupExternal } from './runtime-input.mjs';

// Do not write an inferred value into the original connector envelope.
// Queueing, delegation and delivery must agree on the effective audience.
export function resolveAudience(db, event) {
  if (!larkGroup(event) || !db || event.external === true) return event;
  // A new observation supersedes history at ingress. Before acting on a
  // stored trigger, also check for a newer change to external membership.
  if (event.external === false && event.seq == null) return event;
  const external = knownGroupExternal(db, event.connectorInstance, event.tenantKey, event.chatId);
  return { ...event, external: external ?? event.external };
}

// Only connector metadata may identify a group. Neither a mention nor an
// external=false flag makes a chat a member of the owner's allow list.
export function larkGroup(event) {
  return event?.source === 'lark' && event.chatType === 'group';
}

// Missing tenant metadata (including Lark's "-" placeholder) never grants access.
export function sameGroup(a, b) {
  return Boolean(a?.tenantKey && a.tenantKey !== '-' && a.connectorInstance && a.chatId
    && a.connectorInstance === b?.connectorInstance && a.tenantKey === b.tenantKey && a.chatId === b.chatId);
}

export function groupAccess(policy, event) {
  if (!policy || !larkGroup(event)) return null;
  if (policy.invalid) return 'observe_only';
  if (event.external === true) return 'external_redacted';
  if (event.external !== false || !policy.whitelist.some(group => sameGroup(group, event))) return 'observe_only';
  return policy.internalAccess;
}

export function canDelegate(policy, event, owner) {
  if (!policy) return true;
  if (!event) return false;
  if (event.source !== 'lark') return true;
  if (larkGroup(event)) return groupAccess(policy, event) === 'delegate';
  return event.chatType !== 'p2p' || owner;
}

// Deterministic outbound masks, in addition to the model's audience rules.
// Do not attempt to inspect arbitrary attachments, cards, rich links or quotes.
export function redactExternal(text) {
  return text
    .replace(/(?:https?|file|viking):\/\/[^\s<>，。]+/giu, '[链接已隐藏]')
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|mnt|var|tmp|opt)\/)[^\r\n，。]+/giu, '[路径已隐藏]')
    .replace(/\b(?:ou|oc|on|om|cli|app|sk)[_-][\w-]{6,}/giu, '[标识已隐藏]')
    .replace(/(?:\b(?:authorization|api[_ -]?key|access[_ -]?token|token|password|secret|bearer)\b|口令|密码|密钥|令牌)[ \t:=：]+[^\r\n，。]+/giu, '[凭据已隐藏]')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, '[邮箱已隐藏]')
    .replace(/\+?\d(?:[ ()-]*\d){7,}/gu, '[号码已隐藏]')
    .replace(/(?:内部专用|内部资料|仅限内部|机密|保密|confidential|internal only)[^\n]*/giu, '[内部内容已隐藏]');
}

export function guardDelivery(policy, { event, target, connector, chatId, action, input, interim, owner, toOwner }) {
  if (!policy) return null;
  const sourceGroup = larkGroup(event);
  if (sourceGroup && !toOwner && (event.connectorInstance !== connector || event.chatId !== chatId)) return 'other_chat';
  if (sourceGroup && toOwner && !owner) return 'other_chat';
  if (sourceGroup && !toOwner && (!larkGroup(target) || !sameGroup(event, target))) return 'other_chat';
  if (!larkGroup(target)) return null;
  const access = groupAccess(policy, target);
  if (access === 'observe_only') return 'observe_only';
  if (interim && policy.hideIntermediateToolNoise) return 'intermediate_output_disabled';
  if (action === 'message.react' || action === 'reaction.remove') return null;
  if (access !== 'external_redacted') return null;
  if (!['message.send', 'message.reply'].includes(action) || input?.content?.type !== 'markdown'
      || input.content.mentions?.length || typeof input.content.text !== 'string') return 'external_content_blocked';
  return null;
}
