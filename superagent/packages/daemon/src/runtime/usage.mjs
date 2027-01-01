// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

const count = value => Number.isSafeInteger(value) && value >= 0;

// Claude, Qoder and DSH report fresh input separately from cache reads.
// Sum the reported tokens, but only expose a turn-wide cache count when
// every contribution is measured. A later zero cannot fill an earlier gap.
export function addInputUsage(total, input, read, write = 0) {
  if (!Object.hasOwn(total, 'inputTokens')) total.cachedInputTokens = 0;
  total.inputTokens = (total.inputTokens ?? 0) + (count(input) ? input : 0)
    + (count(read) ? read : 0) + (count(write) ? write : 0);
  if (!count(input) || !count(read) || !count(write)) delete total.cachedInputTokens;
  else if (total.cachedInputTokens !== undefined) total.cachedInputTokens += read;
}
