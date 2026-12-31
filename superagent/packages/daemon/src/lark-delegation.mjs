// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';

const KEY = 'lark_direct_delegation';

export function directDelegation(store) {
  const raw = store.getSetting(KEY);
  if (raw === null) return { ownerOnly: false, revision: 'initial' };
  let value;
  try { value = JSON.parse(raw); } catch { /* A damaged value must not open access. */ }
  if (typeof value?.ownerOnly !== 'boolean' || typeof value.revision !== 'string' || !value.revision.trim()
    || value.revision === 'invalid' || value.revision === 'initial') {
    return { ownerOnly: true, revision: 'invalid' };
  }
  return { ownerOnly: value.ownerOnly, revision: value.revision };
}

export function updateDirectDelegation(store, body) {
  if (!body || typeof body.ownerOnly !== 'boolean' || typeof body.expected !== 'string'
    || Object.keys(body).length !== 2) return { status: 400, body: { error: 'invalid_body' } };
  return store.transaction(() => {
    if (body.expected !== directDelegation(store).revision) {
      return { status: 409, body: { error: 'delegation_changed' } };
    }
    const next = { ownerOnly: body.ownerOnly, revision: randomUUID() };
    store.setSetting(KEY, JSON.stringify(next));
    return { status: 200, body: next };
  });
}

// An input hint only. The action itself always checks current access.
export function directInputFacts(store, event, owner, scheduler) {
  if (scheduler !== 'workers' || event.source !== 'lark' || event.chatType !== 'p2p'
    || !directDelegation(store).ownerOnly) return { owner };
  const verified = Boolean(owner && event.senderType === 'user' && event.senderId);
  return { owner: verified, delegationDenied: !verified };
}

// Authorize the actual sender for this connector account, including edits.
// This check deliberately has no dependency on listening or group policy.
export function allowsDirectDelegation(store, connectors, event) {
  if (!event) return false;
  if (event.source !== 'lark' || event.chatType !== 'p2p' || !directDelegation(store).ownerOnly) return true;
  if (event.senderType !== 'user' || !event.senderId) return false;
  return connectors.isOwner?.(event) ?? connectors.owner?.(event.connectorInstance ?? event.source)?.id === event.senderId;
}
