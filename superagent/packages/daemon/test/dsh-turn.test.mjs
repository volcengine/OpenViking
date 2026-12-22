// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH turn reducer: one verdict for the router driver and the worker pool.
// These tests pin the terminal table, the OVSA payload effects each consumer
// reads, the eventsLost failure-first rule and the wait loop's consumption
// proof, without starting DSH or a process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DSH_FORKED_WAIT_ROUNDS, DSH_TERMINAL_KINDS, DSH_UNCONFIRMED_WAIT_ROUNDS,
  applyDshTurnEvent, cancelDshTurn, dshTurnOutcome, dshTurnState, dshTurnTerminal,
  markDshEntryObserved, waitForDshTurn,
} from '../src/dsh-turn.mjs';

// OVSA event shape: `{type, payload}` (the daemon reads no DSH `data` envelope).
const event = (type, payload = {}) => ({ type, payload });
const assistant = (text, { reasoning = '', usage } = {}) => event('assistant/message', {
  text, reasoning, ...(usage === undefined ? {} : { usage }),
});

const here = path.dirname(fileURLToPath(import.meta.url));

test('the driver and the worker only adapt the one reducer', () => {
  const files = [
    path.join(here, '..', 'src', 'runtime', 'drivers', 'dsh.mjs'),
    path.join(here, '..', 'src', 'dsh-worker.mjs'),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /from ['"](?:\.\/|(?:\.\.\/)+)dsh-turn\.mjs['"]/, file);
    // Neither edge may re-grow its own reading of the turn events.
    assert.doesNotMatch(source, /['"]assistant\/message['"]/, file);
    assert.doesNotMatch(source, /['"]turn\/end['"]/, file);
  }
});

test('the terminal table is one closed vocabulary', () => {
  assert.deepEqual([...DSH_TERMINAL_KINDS], ['completed', 'max-tokens', 'cancelled', 'error']);

  const cases = [
    ['completed', 'completed', false, null],
    ['max-tokens', 'max-tokens', true, null],
    ['aborted', 'cancelled', false, 'dsh turn ended: aborted'],
    ['cancelled', 'cancelled', false, 'dsh turn ended: cancelled'],
  ];
  for (const [reason, kind, truncated, message] of cases) {
    const turn = dshTurnState();
    applyDshTurnEvent(turn, event('turn/end', { reason: { kind: reason } }));
    const terminal = dshTurnTerminal(turn);
    assert.equal(terminal.kind, kind, reason);
    assert.equal(terminal.truncated, truncated, reason);
    assert.equal(terminal.error?.message ?? null, message, reason);
  }
});

test('max-tokens is a truncated success, not a failed turn', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, assistant('cut off', { usage: { outputTokens: 4 } }));
  applyDshTurnEvent(turn, event('turn/end', { reason: { kind: 'max-tokens' } }));
  const outcome = dshTurnOutcome(turn);
  assert.equal(outcome.error, null);
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.terminal.kind, 'max-tokens');
  assert.equal(outcome.text, 'cut off');
});

test('an error reason carries the provider failure; an abort is cancelled', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, event('turn/end', {
    reason: { kind: 'error', error: { message: 'rate limited', code: 'rate_limit_error', status: 429 } },
  }));
  const outcome = dshTurnOutcome(turn);
  assert.equal(outcome.error.message, 'rate limited');
  assert.deepEqual(outcome.failure, { status: 429, code: 'RATE_LIMIT_ERROR' });
  assert.equal(outcome.terminal.kind, 'error');

  const cancelled = dshTurnState();
  applyDshTurnEvent(cancelled, event('turn/end', { reason: { kind: 'cancelled' } }));
  assert.equal(dshTurnTerminal(cancelled).kind, 'cancelled');

  const abortedWithDetail = dshTurnState();
  applyDshTurnEvent(abortedWithDetail, event('turn/end', {
    reason: { kind: 'aborted', error: { message: 'stopped', code: 'RATE_LIMIT', status: 429 } },
  }));
  const cancelledDetail = dshTurnTerminal(abortedWithDetail);
  assert.equal(cancelledDetail.kind, 'cancelled');
  // Cancellation is not a provider failure to retry.
  assert.equal(cancelledDetail.failure, null);
});

test('forked is a step boundary that keeps waiting, not a terminal verdict', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, event('turn/end', { reason: { kind: 'forked' } }));
  assert.equal(turn.forked, 1);
  assert.equal(turn.reason, null);
  // No turn/end: the fork alone is not a success or a failure verdict.
  assert.equal(dshTurnTerminal(turn).kind, 'error');
  assert.match(dshTurnTerminal(turn).error.message, /missing terminal event/);

  applyDshTurnEvent(turn, assistant('parent'));
  applyDshTurnEvent(turn, event('turn/end', { reason: { kind: 'completed' } }));
  assert.equal(dshTurnTerminal(turn).kind, 'completed');
});

test('an error event is a fallback for a missing turn/end, never its replacement', () => {
  const withEnd = dshTurnState();
  applyDshTurnEvent(withEnd, event('error', { message: 'provider hiccup' }));
  applyDshTurnEvent(withEnd, event('turn/end', { reason: { kind: 'completed' } }));
  assert.equal(dshTurnTerminal(withEnd).kind, 'completed');
  assert.equal(dshTurnOutcome(withEnd).error, null);

  const withoutEnd = dshTurnState();
  applyDshTurnEvent(withoutEnd, event('error', { message: 'provider hiccup' }));
  const terminal = dshTurnTerminal(withoutEnd);
  assert.equal(terminal.kind, 'error');
  assert.equal(terminal.error.message, 'provider hiccup');

  const empty = dshTurnState();
  assert.match(dshTurnTerminal(empty).error.message, /missing terminal event/);
});

test('unknown terminal kinds fail as errors with the kind in the message', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, event('turn/end', { reason: { kind: 'bogus' } }));
  const terminal = dshTurnTerminal(turn);
  assert.equal(terminal.kind, 'error');
  assert.match(terminal.error.message, /dsh turn ended: bogus/);
});

test('text is the last assistant message; usage is summed and an unreported cache reading voids the subset', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, assistant('first', {
    reasoning: 'think', usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2 },
  }));
  applyDshTurnEvent(turn, assistant('final', {
    usage: { inputTokens: 1, outputTokens: 3, reasoningTokens: 7 },
  }));
  assert.equal(turn.text, 'final');
  assert.equal(turn.reasoning, 'think');
  // Input still includes the measured cache reads; the step without a cache
  // reading leaves the turn's cache subset unknown, so it is removed instead of
  // keeping a number the panel cannot trust.
  assert.deepEqual(turn.usage, { inputTokens: 15, outputTokens: 5, reasoningTokens: 7 });
  assert.equal(Object.hasOwn(turn.usage, 'cachedInputTokens'), false);
});

test('effects carry text, reasoning, usage, tool calls and results for the driver to forward', () => {
  const turn = dshTurnState();
  const assistantEffects = applyDshTurnEvent(turn, event('assistant/message', {
    text: 'hello', reasoning: 'why', usage: { inputTokens: 2, outputTokens: 1 },
  }));
  assert.deepEqual(assistantEffects.map(effect => effect.type), ['reasoning', 'text', 'usage']);
  assert.deepEqual(assistantEffects[0], { type: 'reasoning', text: 'why' });
  assert.deepEqual(assistantEffects[1], { type: 'text', text: 'hello' });
  assert.equal(assistantEffects[2].usage.inputTokens, 2);

  const [call] = applyDshTurnEvent(turn, event('tool/call', {
    id: 'c1', name: 'mcp__fs__read_file', input: { path: 'a.txt' },
  }));
  assert.deepEqual(call, {
    type: 'tool-call', id: 'c1', name: 'read_file', server: 'fs', input: { path: 'a.txt' },
  });

  const [result] = applyDshTurnEvent(turn, event('tool/result', {
    id: 'c1', failed: false, output: 'contents',
  }));
  assert.deepEqual(result, { type: 'tool-result', id: 'c1', failed: false, output: 'contents' });
});

test('an empty or missing assistant text does not erase an earlier answer', () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, assistant('kept'));
  applyDshTurnEvent(turn, event('assistant/message', { text: '', reasoning: 'more' }));
  assert.equal(turn.text, 'kept');
  assert.equal(turn.reasoning, 'more');
});

test('user messages are the consumption proof an accepted input is matched against', () => {
  const turn = dshTurnState();
  const [effect] = applyDshTurnEvent(turn, event('user/message', { id: 'm1' }));
  assert.deepEqual(effect, { type: 'user-message', id: 'm1' });
  assert.equal(turn.seen.has('m1'), true);
  const entry = { id: 'm1', observed: false };
  assert.equal(markDshEntryObserved(turn, entry), true);
  assert.equal(entry.observed, true);
  // An id the session never reported stays unobserved.
  assert.equal(markDshEntryObserved(turn, { id: 'm2', observed: false }), false);
});

test('eventsLost overrides completed and max-tokens with an explicit gap error', () => {
  for (const kind of ['completed', 'max-tokens']) {
    const turn = dshTurnState();
    applyDshTurnEvent(turn, assistant('partial'));
    applyDshTurnEvent(turn, event('turn/end', { reason: { kind } }));
    const lost = [
      { kind: 'gap', fromSeq: 3, toSeq: 4, reason: 'oversized' },
      { kind: 'gap', fromSeq: 9, toSeq: 9, reason: 'serialize_failed' },
    ];
    const outcome = dshTurnOutcome(turn, { eventsLost: lost });
    assert.equal(outcome.terminal.kind, 'error', kind);
    assert.equal(outcome.truncated, false, `${kind} must not stay a truncated success`);
    assert.equal(outcome.failure, null, 'a gap is not a model failure to retry');
    assert.equal(outcome.error.message, 'dsh event stream gap: seq 3..4, 9..9');
    assert.deepEqual(outcome.error.eventsLost, lost);
    assert.equal(outcome.text, 'partial', 'partial text may remain for diagnostics, never as success');
  }

  // An out-of-order/duplicate-only loss has its own wording.
  const disorder = dshTurnState();
  applyDshTurnEvent(disorder, event('turn/end', { reason: { kind: 'completed' } }));
  const outcome = dshTurnOutcome(disorder, {
    eventsLost: [{ kind: 'out-of-order', seq: 2, expected: 3 }],
  });
  assert.equal(outcome.terminal.kind, 'error');
  assert.equal(outcome.error.message, 'dsh event stream out of order: seq 2 (expected 3)');

  // No loss: the normal verdict is untouched.
  const clean = dshTurnState();
  applyDshTurnEvent(clean, event('turn/end', { reason: { kind: 'completed' } }));
  assert.equal(dshTurnOutcome(clean, { eventsLost: [] }).terminal.kind, 'completed');
});

test('missing terminal evidence and a gap are reported together without losing the gap', () => {
  const turn = dshTurnState();
  const outcome = dshTurnOutcome(turn, {
    eventsLost: [{ kind: 'gap', fromSeq: 1, toSeq: 2, reason: 'unannounced' }],
  });
  assert.equal(outcome.terminal.kind, 'error');
  assert.equal(outcome.error.message, 'dsh event stream gap: seq 1..2');
});

test('the wait loop requires every accepted input to be reported consumed', async () => {
  const turn = dshTurnState();
  const entry = { id: 'm1', observed: false, sent: Promise.resolve() };
  // The first idle leaves it unobserved; the loop retries, and the event lands
  // before the second look.
  let waits = 0;
  const request = async (method) => {
    if (method !== 'session/wait') return {};
    waits += 1;
    if (waits === 2) applyDshTurnEvent(turn, event('user/message', { id: 'm1' }));
    return {};
  };
  const result = await waitForDshTurn({ request, sessionId: 's1', turn, entries: [entry] });
  assert.equal(result.status, 'idle');
  assert.equal(waits, 2);
  assert.equal(entry.observed, true);
});

test('accepted input never reported consumed fails after the bounded retries', async () => {
  const turn = dshTurnState();
  const entry = { id: 'lost', observed: false, sent: Promise.resolve() };
  let waits = 0;
  const request = async (method) => {
    if (method === 'session/wait') waits += 1;
    return {};
  };
  const result = await waitForDshTurn({ request, sessionId: 's1', turn, entries: [entry] });
  assert.equal(result.status, 'unconfirmed');
  assert.equal(waits, DSH_UNCONFIRMED_WAIT_ROUNDS);
  assert.deepEqual(result.entries.map(item => item.id), ['lost']);
});

test('a cancelled turn does not demand consumption before it can end', async () => {
  const turn = dshTurnState();
  turn.cancelled = true;
  const entry = { id: 'never-seen', observed: false, sent: Promise.resolve() };
  let waits = 0;
  const request = async () => { waits += 1; return {}; };
  const result = await waitForDshTurn({ request, sessionId: 's1', turn, entries: [entry] });
  assert.equal(result.status, 'idle');
  assert.equal(waits, 1);
});

test('a steer accepted during the wait restarts it instead of settling early', async () => {
  const turn = dshTurnState();
  const entries = [{ id: 'm1', observed: true, sent: Promise.resolve() }];
  let waits = 0;
  const request = async () => {
    waits += 1;
    if (waits === 1) entries.push({ id: 'm2', observed: true, sent: Promise.resolve() });
    return {};
  };
  const result = await waitForDshTurn({ request, sessionId: 's1', turn, entries });
  assert.equal(result.status, 'idle');
  assert.equal(waits, 2);
});

test('a fork keeps the wait alive, bounded, and reports idle for the missing terminal', async () => {
  const turn = dshTurnState();
  applyDshTurnEvent(turn, event('turn/end', { reason: { kind: 'forked' } }));
  let waits = 0;
  const request = async () => { waits += 1; return {}; };
  const result = await waitForDshTurn({ request, sessionId: 's1', turn, entries: [] });
  assert.equal(result.status, 'idle');
  assert.equal(waits, DSH_FORKED_WAIT_ROUNDS);
  assert.equal(dshTurnTerminal(turn).kind, 'error');
});

test('the wait loop surfaces a lost wait and a superseded turn', async () => {
  const lost = new Error('dsh exited');
  const failed = await waitForDshTurn({
    request: async (method) => { if (method === 'session/wait') throw lost; return {}; },
    sessionId: 's1', turn: dshTurnState(), entries: [],
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, lost);

  const stale = await waitForDshTurn({
    request: async () => ({}), sessionId: 's1', turn: dshTurnState(),
    entries: [], isCurrent: () => false,
  });
  assert.equal(stale.status, 'stale');
});

test('cancel sends the session id and waits for idle before resolving', async () => {
  const turn = dshTurnState();
  const calls = [];
  let released;
  const request = (method, params, timeout) => {
    calls.push({ method, params, timeout });
    if (method === 'session/cancel') return Promise.resolve({ cancelled: true });
    return new Promise((resolve) => { released = resolve; });
  };
  const pending = cancelDshTurn({ request, sessionId: 's1', turn });
  await Promise.resolve();
  assert.deepEqual(calls[0], {
    method: 'session/cancel', params: { sessionId: 's1', keepInbox: false }, timeout: undefined,
  });
  assert.equal(turn.cancelled, true);
  let settled = false;
  pending.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'cancel must wait for session/wait');
  assert.deepEqual(calls[1], { method: 'session/wait', params: { sessionId: 's1' }, timeout: Infinity });
  released({});
  await pending;
});
