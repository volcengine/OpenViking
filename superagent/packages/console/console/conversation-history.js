// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Show the "viewing a past session" banner only after the user explicitly
// paged back into older rounds that cross into an epoch before currentEpoch.
// The initial default page may span a recent /new boundary while still
// displaying live activity; inline session dividers already mark that boundary.
export function historyBannerTarget({ rounds, currentEpoch, loadedOlder }) {
  if (!loadedOlder || currentEpoch == null || !Array.isArray(rounds)) return null;
  const oldest = rounds.find((round) => round?.epoch != null);
  if (!oldest || oldest.epoch >= currentEpoch) return null;
  const runtime = rounds.find((round) => round?.epoch === oldest.epoch && round.runtime)?.runtime
    ?? oldest.runtime
    ?? null;
  return {
    epoch: oldest.epoch,
    at: oldest.at,
    runtime,
  };
}
