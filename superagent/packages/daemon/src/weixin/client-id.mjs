// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';

// The Core outbox owns the idempotency key; deriving the provider client id
// from it keeps a retried attempt on the same Weixin message id.
export function clientIdFor(idempotencyKey, peerId) {
  const digest = createHash('sha256').update(idempotencyKey).update('\0').update(peerId).digest('hex');
  return `superagent-${digest.slice(0, 32)}`;
}
