// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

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

export function canDelegate(policy, event) {
  if (!policy) return true;
  if (!event) return false;
  return !larkGroup(event) || groupAccess(policy, event) === 'delegate';
}

// This tag belongs to one accepted input. Observe-only groups never reach the Router.
export function groupInputFacts(policy, event) {
  return groupAccess(policy, event) === 'external_redacted' ? { groupReplyOnly: true } : {};
}

export const GROUP_WORK_DENIED = 'This source cannot delegate work. No task was created or changed. '
  + 'Do not retry or do the work locally. If a reply is allowed, briefly explain the limit. Handle other inputs independently.';
