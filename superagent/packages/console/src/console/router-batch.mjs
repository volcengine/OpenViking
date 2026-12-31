// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { batchMembers, numericMember } from '../../../daemon/src/activity-batches.mjs';

export { numericMember };
export const batchRows = batchMembers('a');
export const hasBatchInput = `EXISTS (SELECT 1 FROM ${batchRows} m WHERE ${numericMember} AND m.value = ?)`;

// Both branches take the same two bindings. Restrict callers to the
// activity kinds covered by the batch index.
export function matchesInput(reader) {
  return reader.has('activity_batch_members')
    ? `a.id IN (SELECT id FROM ${reader.activityIndex} WHERE inbound_seq = ?
        UNION ALL SELECT activity_id FROM activity_batch_members WHERE inbound_seq = ?)`
    : `(a.inbound_seq = ? OR ${hasBatchInput})`;
}
