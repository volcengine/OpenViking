// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { historyBannerTarget } from '../console/conversation-history.js';

test('history banner stays hidden on initial load even when default rounds cross an epoch boundary', () => {
  const rounds = [
    { seq: 1, epoch: 23, at: 1000, runtime: 'agy' },
    { seq: 2, epoch: 24, at: 2000, runtime: 'agy' },
  ];
  assert.equal(historyBannerTarget({ rounds, currentEpoch: 24, loadedOlder: false }), null);
  assert.equal(historyBannerTarget({
    rounds: [{ seq: 1, epoch: 23, at: 1000, runtime: 'agy' }],
    currentEpoch: 24,
    loadedOlder: false,
  }), null);
});

test('history banner appears after loading older rounds into a previous epoch and falls back for missing runtime', () => {
  const sameEpoch = [
    { seq: 10, epoch: 24, at: 1000, runtime: 'agy' },
    { seq: 11, epoch: 24, at: 2000, runtime: 'agy' },
  ];
  assert.equal(historyBannerTarget({ rounds: sameEpoch, currentEpoch: 24, loadedOlder: true }), null);

  const crossed = [
    { seq: 1, epoch: 23, at: 1000, runtime: null },
    { seq: 2, epoch: 23, at: 1500, runtime: 'agy' },
    { seq: 3, epoch: 24, at: 2000, runtime: 'codex' },
  ];
  assert.deepEqual(historyBannerTarget({ rounds: crossed, currentEpoch: 24, loadedOlder: true }), {
    epoch: 23,
    at: 1000,
    runtime: 'agy',
  });
});

test('history banner stays hidden when epoch metadata is absent', () => {
  assert.equal(historyBannerTarget({ rounds: [{ seq: 1, epoch: 23, at: 1000, runtime: 'agy' }], currentEpoch: null, loadedOlder: true }), null);
  assert.equal(historyBannerTarget({ rounds: [{ seq: 1, epoch: null, at: 1000, runtime: 'agy' }], currentEpoch: 24, loadedOlder: true }), null);
});
