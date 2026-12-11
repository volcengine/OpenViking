// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { MAX_HOLD_MS, ReleaseGate, TURN_GRACE_MS } from '../src/release-gate.mjs';

// A clock and timer table the gate runs on, advanced by hand.
function fakeTime(start = 1_000_000) {
  let now = start;
  let next = 0;
  const timers = new Map();
  const cleared = [];
  return {
    timers, cleared,
    now: () => now,
    setTimer: (fn, ms) => { timers.set(++next, { at: now + ms, fn }); return next; },
    clearTimer: (id) => { cleared.push(id); timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (!timer || timer.at > end) break;
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
      now = end;
    },
  };
}

function gate(time, { settle = 3000, onRelease = () => {} } = {}) {
  const released = [];
  const lines = new Map();
  const instance = new ReleaseGate({
    settleMs: settle, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
    release: (chat) => {
      released.push([chat, time.now(), lines.get(chat) ?? []]);
      lines.delete(chat);
      onRelease(chat);
    },
  });
  // Staging as the Core does it: the line is stored, then the gate is told.
  const stage = (chat, label = 'line') => {
    lines.set(chat, [...(lines.get(chat) ?? []), label]);
    instance.staged(chat);
  };
  return { gate: instance, released, stage };
}

test('release gate waits for a quiet chat before releasing its waiting lines', () => {
  const time = fakeTime();
  const { released, stage } = gate(time);
  const t0 = time.now();
  stage('group:2', 'a1');
  time.advance(2000);
  stage('group:2', 'a2');
  time.advance(2999);
  assert.deepEqual(released, []);
  time.advance(1);
  assert.deepEqual(released, [['group:2', t0 + 5000, ['a1', 'a2']]]);
});

test('release gate caps the wait at MAX_HOLD from the first waiting line', () => {
  const time = fakeTime();
  const { released, stage } = gate(time);
  const t0 = time.now();
  stage('group:1');
  for (let elapsed = 2000; elapsed < MAX_HOLD_MS + 10_000; elapsed += 2000) {
    time.advance(2000);
    if (released.length) break;
    stage('group:1');
  }
  assert.equal(released.length, 1);
  assert.equal(released[0][1], t0 + MAX_HOLD_MS);
  // The next line waits out the grace of that release, not a cap left over
  // from the lines already delivered.
  stage('group:1');
  time.advance(released[0][1] + TURN_GRACE_MS - 1 - time.now());
  assert.equal(released.length, 1);
  time.advance(1);
  assert.equal(released.length, 2);
  assert.equal(released[1][1], t0 + MAX_HOLD_MS + TURN_GRACE_MS);
  // Under endless chatter the cap counts from the first line waiting since then.
  const t1 = time.now() + 1000;
  for (let elapsed = 0; elapsed < MAX_HOLD_MS + 10_000 && released.length === 2; elapsed += 1000) {
    time.advance(1000);
    if (released.length === 2) stage('group:1');
  }
  assert.equal(released[2][1], t1 + MAX_HOLD_MS);
});

test('release gate: a release by the caller ends the wait and opens a grace, without the callback', () => {
  const time = fakeTime();
  const { gate: g, released, stage } = gate(time);
  stage('group:1');
  time.advance(1000);
  g.released('group:1');
  const at = time.now();
  assert.equal(time.timers.size, 0, 'nothing waits any more');
  time.advance(TURN_GRACE_MS - 5000);
  assert.deepEqual(released, []);
  stage('group:1');
  time.advance(3000);
  assert.deepEqual(released, [], 'the grace of that release still holds');
  time.advance(at + TURN_GRACE_MS - time.now());
  assert.deepEqual(released.map(([chat, when]) => [chat, when]), [['group:1', at + TURN_GRACE_MS]]);
});

test('release gate holds waiting lines through the grace after a release until the agent sends', () => {
  const time = fakeTime();
  const { gate: g, released, stage } = gate(time);
  const t0 = time.now();
  g.released('group:1');
  time.advance(1000);
  stage('group:1');
  time.advance(TURN_GRACE_MS - 1001);
  assert.equal(released.length, 0, 'still inside the grace');
  time.advance(1);
  assert.equal(released.length, 1);
  assert.equal(released[0][1], t0 + TURN_GRACE_MS);

  // The agent answers: the grace ends early, but the chat must then be quiet
  // for settleMs after that send.
  const t1 = time.now();
  time.advance(1000);
  stage('group:1');
  time.advance(4000);
  g.sent('group:1');
  const sentAt = time.now();
  time.advance(2999);
  assert.equal(released.length, 1);
  time.advance(1);
  assert.deepEqual(released.map(([, when]) => when), [t0 + TURN_GRACE_MS, sentAt + 3000]);
  assert.ok(sentAt + 3000 < t1 + TURN_GRACE_MS);

  // A later release opens a new grace.
  time.advance(500);
  stage('group:1');
  const t2 = time.now();
  time.advance(5000);
  assert.equal(released.length, 2, 'a new grace started with the last release');
  time.advance(TURN_GRACE_MS);
  assert.equal(released.length, 3);
  assert.equal(released[2][1], t2 - 500 + TURN_GRACE_MS);
});

test('release gate: an unanswered release ends the grace without counting as activity', () => {
  const time = fakeTime();
  const { gate: g, released, stage } = gate(time);
  g.released('group:1');
  time.advance(1000);
  stage('group:1');
  time.advance(4000);
  g.unanswered('group:1');
  assert.equal(released.length, 1, 'quiet since the line, so it goes at once');
  assert.equal(released[0][1], time.now());
});

test('release gate runs on a monotonic clock, so a wall clock stepped back holds nothing', async () => {
  const released = [];
  const wall = Date.now;
  let back = 0;
  Date.now = () => wall() - back;
  const g = new ReleaseGate({ settleMs: 20, release: (chat) => released.push(chat) });
  try {
    g.staged('group:1');
    back = 3_600_000;
    await delay(100);
    assert.deepEqual(released, ['group:1']);
  } finally {
    Date.now = wall;
    g.stop();
  }
});

test('release gate: a send where nothing was staged keeps no state', () => {
  const time = fakeTime();
  const { gate: g, released, stage } = gate(time);
  g.sent('dm:1');
  assert.equal(g.chats.size, 0);
  assert.equal(time.timers.size, 0);
  stage('group:1');
  time.advance(1000);
  g.sent('group:1');
  time.advance(2999);
  assert.equal(released.length, 0, 'a send is activity the chat must be quiet after');
  time.advance(1);
  assert.equal(released.length, 1);
});

test('release gate keeps one timer for the nearest due chat', () => {
  const time = fakeTime();
  const { released, stage } = gate(time);
  const t0 = time.now();
  stage('group:1');
  time.advance(1000);
  stage('group:2');
  assert.equal(time.timers.size, 1);
  assert.equal([...time.timers.values()][0].at, t0 + 3000);
  time.advance(2000);
  assert.deepEqual(released.map(([chat, when]) => [chat, when]), [['group:1', t0 + 3000]]);
  assert.equal([...time.timers.values()][0].at, t0 + 4000);
  time.advance(1000);
  assert.deepEqual(released.map(([chat, when]) => [chat, when]), [['group:1', t0 + 3000], ['group:2', t0 + 4000]]);
  assert.equal(time.timers.size, 0);
});

test('release gate: stop cancels everything', () => {
  const time = fakeTime();
  const { gate: g, released, stage } = gate(time);
  stage('group:1');
  assert.equal(time.timers.size, 1);
  g.stop();
  assert.equal(time.timers.size, 0);
  assert.equal(time.cleared.length, 1);
  time.advance(MAX_HOLD_MS * 2);
  assert.equal(released.length, 0);
});

test('release gate does not re-enter a release that stages more lines or stops the gate', () => {
  const time = fakeTime();
  let depth = 0;
  let maxDepth = 0;
  let restaged = false;
  const harness = gate(time, {
    onRelease: (chat) => {
      depth++;
      maxDepth = Math.max(maxDepth, depth);
      if (chat === 'group:1' && !restaged) {
        restaged = true;
        harness.stage('group:1', 'late');
        harness.stage('group:2', 'other');
      }
      depth--;
    },
  });
  harness.stage('group:1', 'first');
  time.advance(3000);
  assert.deepEqual(harness.released.map(([chat, , lines]) => [chat, lines]), [['group:1', ['first']]]);
  assert.equal(time.timers.size, 1, 'the lines staged inside the release wait on one timer');
  time.advance(3000);
  assert.equal(maxDepth, 1);
  assert.deepEqual(harness.released.map(([chat, , lines]) => [chat, lines]), [['group:1', ['first']], ['group:2', ['other']]]);

  const stopping = gate(time, { onRelease: () => stopping.gate.stop() });
  stopping.stage('group:3');
  stopping.stage('group:4');
  time.advance(3000);
  assert.equal(stopping.released.length, 1, 'stop inside a release cancels the other waiting chat');
  time.advance(MAX_HOLD_MS);
  assert.equal(stopping.released.length, 1);
});

test('release gate exports its bounds', () => {
  assert.equal(MAX_HOLD_MS, 45_000);
  assert.equal(TURN_GRACE_MS, 20_000);
});
