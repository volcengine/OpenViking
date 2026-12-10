// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { repairedOpenTurn } from '../src/dsh-host/resume.mjs';

// What the session-query service answers for one resumed session.
function query({ ends = [], reason = null, error = null } = {}) {
  const calls = [];
  return {
    calls,
    async filterEvents(sessionId, filters) {
      calls.push(['filterEvents', sessionId, filters]);
      if (error) throw error;
      return ends.map((seq) => ({ sessionId, seq, type: 'turn/end', time: 0, surface: 'current' }));
    },
    async readEvent(request) {
      calls.push(['readEvent', request]);
      if (error) throw error;
      return { target: { type: 'turn/end', seq: request.seq, data: { turn: 1, reason } } };
    },
  };
}

test('a turn the harness had to close reads as repaired', async () => {
  const service = query({ ends: [4, 9], reason: { kind: 'interrupted' } });
  assert.equal(await repairedOpenTurn(service, 'ses-1'), true);
  // The last turn/end decides, not the first, and it is the event that is read.
  assert.deepEqual(service.calls, [
    ['filterEvents', 'ses-1', [{ kind: 'type', values: ['turn/end'] }]],
    ['readEvent', { sessionId: 'ses-1', seq: 9 }],
  ]);
});

test('a turn that ended on its own is not repaired', async () => {
  for (const reason of [{ kind: 'completed' }, { kind: 'error', error: { message: 'x', code: 'UNKNOWN' } },
    { kind: 'blocked' }, { kind: 'aborted', reason: { kind: 'disposed' } }, { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'forked' }]) {
    assert.equal(await repairedOpenTurn(query({ ends: [3], reason }), 'ses-1'), false, JSON.stringify(reason));
  }
});

test('a session with no turn of its own is not repaired', async () => {
  const service = query({ ends: [] });
  assert.equal(await repairedOpenTurn(service, 'ses-1'), false);
  assert.deepEqual(service.calls.map(([method]) => method), ['filterEvents']);
});

test('no query service means no claim either way', async () => {
  assert.equal(await repairedOpenTurn(null, 'ses-1'), false);
  assert.equal(await repairedOpenTurn(undefined, 'ses-1'), false);
  // A composition whose service cannot read events is the same as none.
  assert.equal(await repairedOpenTurn({ filterEvents: () => [] }, 'ses-1'), false);
});
