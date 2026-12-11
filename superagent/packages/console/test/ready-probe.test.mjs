// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeReadyProbeError, waitUntilReady } from '../src/pm2.mjs';

const URL_ = 'http://127.0.0.1:3738/ready';
const refused = () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3738'), { code: 'ECONNREFUSED' }) });

test('a closed port is reported as not listening yet, with the address, the wait and the checks', async () => {
  let now = 0;
  const error = await waitUntilReady(URL_, async () => { now += 1000; throw refused(); }, {
    attempts: 3, intervalMs: 0, clock: () => now,
  }).catch((caught) => caught);
  assert.equal(error.code, 'DAEMON_NOT_READY');
  assert.equal(error.answered, false);
  assert.equal(error.waitedSeconds, 3);
  assert.equal(error.message,
    `daemon did not become ready: nothing is listening yet (connection refused) (${URL_}, waited 3s, 3 checks)`);
  assert.doesNotMatch(error.message, /fetch failed/);
});

test('a daemon that answers but is not ready says so, and counts as answered', async () => {
  const error = await waitUntilReady(URL_, async () => ({ ok: false, status: 503 }), { attempts: 2, intervalMs: 0 })
    .catch((caught) => caught);
  assert.equal(error.answered, true);
  assert.match(error.message, /daemon did not become ready: ready endpoint returned 503 \(http:\/\/127\.0\.0\.1:3738\/ready, waited \d+s, 2 checks\)/);
});

test('a port that opens late is still waited for', async () => {
  let calls = 0;
  await waitUntilReady(URL_, async () => {
    calls += 1;
    if (calls < 3) throw refused();
    return { ok: true };
  }, { attempts: 5, intervalMs: 0 });
  assert.equal(calls, 3);
});

test('probe errors read as words, not a bare fetch failed', () => {
  assert.equal(describeReadyProbeError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'no answer within 1.5s');
  assert.equal(describeReadyProbeError(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })), 'fetch failed (ECONNRESET)');
  assert.equal(describeReadyProbeError(null), 'unknown error');
});
