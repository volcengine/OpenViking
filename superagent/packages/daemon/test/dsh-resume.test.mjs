// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { CONTINUATION_TEXT, continuationText, pendingInputText, repairedOpenTurn } from '../src/dsh-host/resume.mjs';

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

test('input that was waiting in the inbox goes on with the continuation', () => {
  const message = (...blocks) => ({ content: blocks });
  // A steer the harness wrote into the inbox but never read.
  assert.equal(pendingInputText([message({ type: 'text', text: '  also fix the second one  ' })]),
    'also fix the second one');
  // Every text block, in the order the harness would have read them.
  assert.equal(pendingInputText([
    message({ type: 'text', text: 'first' }, { type: 'image', source: {} }),
    message({ type: 'text', text: 'second' }),
  ]), 'first\n\nsecond');
  // Nothing waiting, and nothing that is only whitespace or not text at all.
  assert.equal(pendingInputText([]), '');
  assert.equal(pendingInputText(undefined), '');
  assert.equal(pendingInputText([message({ type: 'text', text: '   ' }), message({ type: 'image' })]), '');
  // The continuation keeps saying what happened even when nothing was waiting.
  assert.match(CONTINUATION_TEXT, /interrupted before it finished/);
  assert.match(CONTINUATION_TEXT, /task_report/);
});

test('only a task channel is asked to go on, and it keeps what was waiting', () => {
  // A conversation waits for the next message: its turn was reported failed and
  // the person has not asked anything since, so anything queued stays unsent.
  assert.equal(continuationText({ kind: 'conversation', pending: 'left over' }), null);
  // A task goes on with its own work, and the input the lost turn never read.
  assert.equal(continuationText({ kind: 'task', pending: '' }), CONTINUATION_TEXT);
  const carried = continuationText({ kind: 'task', pending: 'also fix the second one' });
  assert.ok(carried.startsWith(CONTINUATION_TEXT));
  assert.match(carried, /never read[^]*also fix the second one$/);
});

test('a run that brings input of its own sends that input instead', () => {
  // The daemon routed something new to the task while the session was lost: its
  // prompt holds it, and a continuation as well would be a second instruction.
  assert.equal(continuationText({ kind: 'task', pending: 'left over', continues: false }), null);
  assert.equal(continuationText({ kind: 'conversation', continues: false }), null);
  // Nothing says otherwise: the run is the lost turn's continuation.
  assert.equal(continuationText({ kind: 'task', continues: undefined }), CONTINUATION_TEXT);
  assert.equal(continuationText({ kind: 'task', continues: true }), CONTINUATION_TEXT);
});
