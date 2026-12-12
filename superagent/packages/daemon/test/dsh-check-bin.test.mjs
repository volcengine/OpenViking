// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveCheckDshBin } from '../scripts/dsh-check-bin.mjs';

test('check:dsh takes DSH_BIN and never resolves a managed install beside it', () => {
  let calls = 0;
  const out = resolveCheckDshBin({
    env: { DSH_BIN: '/opt/dsh' },
    managed: () => { calls += 1; return '/managed/dsh'; },
  });
  assert.deepEqual(out, { bin: '/opt/dsh', skipped: null });
  assert.equal(calls, 0);
});

test('check:dsh uses the managed install when no DSH_BIN is set', () => {
  assert.deepEqual(resolveCheckDshBin({ env: {}, managed: () => '/managed/dsh' }),
    { bin: '/managed/dsh', skipped: null });
});

test('check:dsh falls back to PATH and reports why the managed install was skipped', () => {
  const skipped = resolveCheckDshBin({
    env: {},
    managed: () => { throw new Error('Managed DSH version mismatch: expected 0.3.0-rc.1, found 0.2.2-rc.5'); },
  });
  assert.equal(skipped.bin, 'dsh');
  assert.match(skipped.skipped, /version mismatch.*0\.2\.2-rc\.5/,
    'the reason reaches the operator instead of a silent fallback');
});
