// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OVSA event stream continuity for one bound DSH session (S1). The sessions
// plugin numbers every event that should enter the OVSA stream (seq 1, 2, 3, …)
// and answers a knowingly undeliverable event with `ovsa/session/gap`. This
// module owns the daemon-side half of that contract for one lease:
//
//   - strict baseline: a new lease expects seq 1; a first event above 1 or a
//     first gap above 1 is missing data, not a new baseline;
//   - continuity: a jump records `[expected, seq-1]` as lost, a regular gap
//     records its inclusive `[fromSeq, toSeq]`, and a duplicate/out-of-order
//     event is recorded and NOT forwarded to the reducer;
//   - turn attribution: losses observed while a turn is open belong to that
//     turn, losses observed between turns are pending and are inherited by the
//     next turn that starts on this lease (`noteTurnStart`); `takeEventsLost`
//     hands the accumulated losses to the turn's outcome and clears them;
//   - status is not part of the event stream and never touches the tracker.
//
// The wire names live here so the daemon side does not depend on the bridge
// package; `dsh-contract.mjs` remains the wire-side contract and may re-export
// the same values after the two branches merge.

export const DSH_OVSA_NOTIFICATIONS = Object.freeze({
  event: 'ovsa/session/event',
  status: 'ovsa/session/status',
  gap: 'ovsa/session/gap',
});

// The types a subscribed bridge advertises in `hello.capabilities.events` and
// the only types that take an OVSA `seq`.
export const DSH_OVSA_EVENT_TYPES = Object.freeze([
  'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
]);

// The closed set of gap reasons the wire layer may send. An unknown reason is
// still treated as lost data, never as a protocol error.
export const DSH_OVSA_GAP_REASONS = Object.freeze([
  'translate_failed', 'serialize_failed', 'oversized',
]);

/**
 * The materialised cost of one OVSA stream gap: either a range the sender
 * declared with `gap`, a range inferred from a seq jump, or an event that was
 * received but could not be reduced. `unannounced` is a jump without a gap;
 * `invalid_gap`/`invalid_event` are protocol errors; `processing_failed` is a
 * listener (reducer) exception on an otherwise valid event.
 * @typedef {{kind: 'gap', fromSeq: number, toSeq: number, reason: string}
 *   | {kind: 'out-of-order', seq: number, expected: number, reason?: string}} DshEventLoss
 */

/**
 * Build the turn-level error for accumulated losses (`dsh-event-loss-policy.md`
 * §3.6). Missing ranges are inclusive, merged ascending and rendered as
 * `X..Y`; duplicates/out-of-order events are reported beside them. Returns
 * null when there is nothing to report.
 * @param {readonly DshEventLoss[]} lost
 * @returns {Error & {eventsLost: DshEventLoss[]} | null}
 */
export function dshEventsLostError(lost) {
  if (!Array.isArray(lost) || lost.length === 0) return null;
  const gaps = lost
    .filter(entry => entry?.kind === 'gap'
      && Number.isSafeInteger(entry.fromSeq) && Number.isSafeInteger(entry.toSeq)
      && entry.fromSeq >= 1 && entry.fromSeq <= entry.toSeq)
    .map(({ fromSeq, toSeq }) => ({ fromSeq, toSeq }));
  gaps.sort((left, right) => left.fromSeq - right.fromSeq || left.toSeq - right.toSeq);
  const merged = [];
  for (const range of gaps) {
    const last = merged.at(-1);
    if (last && range.fromSeq <= last.toSeq + 1) last.toSeq = Math.max(last.toSeq, range.toSeq);
    else merged.push({ ...range });
  }
  const disorder = lost.filter(entry => entry?.kind === 'out-of-order');
  const ranges = merged.map(range => `${range.fromSeq}..${range.toSeq}`).join(', ');
  let message;
  if (merged.length > 0) {
    message = `dsh event stream gap: seq ${ranges}`;
    if (disorder.length > 0) {
      message += `; out of order: seq ${disorder[0].seq} (expected ${disorder[0].expected})`;
    }
  } else if (disorder.length > 0) {
    message = `dsh event stream out of order: seq ${disorder[0].seq} (expected ${disorder[0].expected})`;
  } else {
    return null;
  }
  const error = new Error(message);
  error.eventsLost = lost.map(entry => ({ ...entry }));
  return error;
}

/**
 * Continuity state for one lease's OVSA stream. Created with the lease, before
 * bind/open, so no event can arrive before it is watching.
 */
export class DshEventStream {
  constructor({ sessionId = null } = {}) {
    this.sessionId = sessionId;
    // A bind's first eligible event is seq 1. Keeping that expectation from
    // the start (instead of taking the first observed seq as the baseline)
    // makes a lost first event visible even when its gap was lost too.
    this.expectedSeq = 1;
    // Losses observed while no turn is open, and while one is open. The next
    // `noteTurnStart` adopts pending losses so the turn fails with them.
    this.pendingLost = [];
    this.eventsLost = [];
    this.inTurn = false;
  }

  /** Open a turn on this lease; pending losses become this turn's losses. */
  noteTurnStart() {
    this.inTurn = true;
    if (this.pendingLost.length > 0) {
      this.eventsLost.push(...this.pendingLost);
      this.pendingLost.length = 0;
    }
    return [...this.eventsLost];
  }

  /** Close the turn window; losses now accumulate as pending for the next one. */
  noteTurnEnd() {
    this.inTurn = false;
    return [...this.eventsLost];
  }

  /** All losses accumulated since the last take (turn losses, then pending). */
  peekEventsLost() {
    return [...this.eventsLost, ...this.pendingLost];
  }

  /** Hand the accumulated losses to the caller and clear them. */
  takeEventsLost() {
    // Turn losses were observed before any pending losses recorded after the
    // turn window closed, so keeping turn-first preserves arrival order in the
    // common case; the error formatter sorts ranges regardless.
    const lost = [...this.eventsLost, ...this.pendingLost];
    this.pendingLost.length = 0;
    this.eventsLost.length = 0;
    this.inTurn = false;
    return lost;
  }

  _record(entry) {
    (this.inTurn ? this.eventsLost : this.pendingLost).push(entry);
  }

  /**
   * Account for one `ovsa/session/event`. Returns true when the event should be
   * forwarded to the reducer; a duplicate/out-of-order event is recorded and
   * withheld so the same text/tool effect can never be applied twice.
   * @param {{seq?: unknown}} params
   */
  observeEvent(params) {
    const seq = params?.seq;
    if (!Number.isSafeInteger(seq) || seq < 1) {
      // Without a usable seq the event is unplaceable: record a one-seq hole
      // at the expected position rather than crashing or silently advancing.
      this._record({ kind: 'gap', fromSeq: this.expectedSeq, toSeq: this.expectedSeq, reason: 'invalid_event' });
      return false;
    }
    const expected = this.expectedSeq;
    if (seq === expected) {
      this.expectedSeq = seq + 1;
      return true;
    }
    if (seq > expected) {
      this._record({ kind: 'gap', fromSeq: expected, toSeq: seq - 1, reason: 'unannounced' });
      this.expectedSeq = seq + 1;
      return true;
    }
    this._record({ kind: 'out-of-order', seq, expected });
    return false;
  }

  /**
   * Account for one `ovsa/session/gap` (inclusive, 1-based range, not
   * consuming a seq). A malformed notification is a protocol error: it marks a
   * loss at the expected position and does not move `expectedSeq`.
   * @param {{fromSeq?: unknown, toSeq?: unknown, reason?: unknown}} params
   */
  observeGap(params) {
    const fromSeq = params?.fromSeq;
    const toSeq = params?.toSeq;
    const reason = typeof params?.reason === 'string' && params.reason !== '' ? params.reason : 'unknown';
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) {
      this._record({ kind: 'gap', fromSeq: this.expectedSeq, toSeq: this.expectedSeq, reason: 'invalid_gap' });
      return;
    }
    const expected = this.expectedSeq;
    if (fromSeq > expected) {
      // The sender declared a later range but left an unannounced hole before
      // it: both the hole and the declared range are lost.
      this._record({ kind: 'gap', fromSeq: expected, toSeq: fromSeq - 1, reason: 'unannounced' });
      this._record({ kind: 'gap', fromSeq, toSeq, reason });
      this.expectedSeq = toSeq + 1;
      return;
    }
    if (toSeq >= expected) {
      // F <= expected <= T: the part already consumed is not lost again, but
      // the gap still contradicts a delivered seq; any uncovered tail is lost.
      this._record({ kind: 'gap', fromSeq: expected, toSeq, reason });
      this.expectedSeq = toSeq + 1;
      return;
    }
    // Entirely before the expected seq: a late/duplicate gap. Record the
    // inconsistency without letting it move the stream backwards.
    this._record({ kind: 'out-of-order', seq: fromSeq, expected, reason: 'stale_gap' });
  }

  /**
   * A valid event was delivered but a listener threw while reducing it. The
   * seq is already consumed; mark it lost so the turn fails with a gap error
   * instead of reducing a half-applied event.
   */
  recordProcessingFailure(seq) {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this._record({ kind: 'gap', fromSeq: seq, toSeq: seq, reason: 'processing_failed' });
  }
}
