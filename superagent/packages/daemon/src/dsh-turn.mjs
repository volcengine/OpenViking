// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One DSH session turn, reduced once for both consumers (SPEC §5.1): the router
// driver turns the effects into host callbacks and an outcome, the worker pool
// turns the same state into a CLI result, so neither can disagree about what a
// turn meant.
//
// S1: the daemon consumes OVSA events, `{sessionId, seq, sourceSeq, turnId,
// type, payload}`. `payload` is already the normalized data described in
// `ovsa-session-protocol-v1.md` §2.2; the reducer never reads DSH's native
// `event.data`, and `SessionLease._notify` drops native
// `session.event`/`session.status` before they can reach a listener.
import { DSH_METHODS } from './dsh-contract.mjs';
import { dshEventsLostError } from './dsh-event-stream.mjs';
import { turnFailure } from './runtime-input.mjs';
import { addInputUsage } from './runtime/usage.mjs';

export { isDshConnectionLost } from './dsh-contract.mjs';

export const DSH_TERMINAL_KINDS = Object.freeze(['completed', 'max-tokens', 'cancelled', 'error']);

export const DSH_UNCONFIRMED_WAIT_ROUNDS = 3;
export const DSH_FORKED_WAIT_ROUNDS = 3;

const finite = value => (Number.isFinite(value) ? value : 0);

// Follows the shared `addInputUsage` rule, so no panel reads a 0 it cannot prove.
export function addDshUsage(target, usage = {}) {
  addInputUsage(target, usage.inputTokens, usage.cacheReadTokens);
  target.outputTokens += finite(usage.outputTokens);
  target.reasoningTokens += finite(usage.reasoningTokens);
  return target;
}

/**
 * Read one OVSA event into `{type, payload, turnId, seq, sourceSeq}`. The
 * payload is the wire layer's normalized object; nothing here reads DSH's
 * native `event.data`.
 */
export function dshSessionEvent(params) {
  return {
    type: params?.type,
    payload: params?.payload ?? {},
    turnId: params?.turnId ?? null,
    seq: params?.seq ?? null,
    sourceSeq: params?.sourceSeq ?? null,
  };
}

// The reducer only records what DSH reported; inputs and steers live beside it.
export function dshTurnState({ sessionId = null } = {}) {
  return {
    text: '',
    reasoning: '',
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    nativeSession: sessionId,
    reason: null,
    forked: 0,
    // An `error` event, used only when no `turn/end` ever arrives.
    streamError: null,
    seen: new Set(),
    cancelled: false,
  };
}

function toolCall(payload) {
  const parts = /^mcp__(.*?)__(.+)$/.exec(payload?.name ?? '');
  return {
    type: 'tool-call',
    id: payload?.id,
    name: parts?.[2] ?? payload?.name,
    server: parts?.[1],
    input: payload?.input,
  };
}

function toolResult(payload) {
  return {
    type: 'tool-result',
    id: payload?.id,
    failed: payload?.failed === true,
    output: typeof payload?.output === 'string' ? payload.output : '',
  };
}

export function applyDshTurnEvent(turn, params) {
  const { type, payload } = dshSessionEvent(params);
  if (type === 'assistant/message') {
    const blockEffects = [];
    const text = typeof payload.text === 'string' ? payload.text : '';
    const reasoning = typeof payload.reasoning === 'string' ? payload.reasoning : '';
    // OVSA normalizes text and reasoning into two fields; keep the established
    // effect order (reasoning, then text, then the paired usage total).
    if (reasoning) {
      blockEffects.push({ type: 'reasoning', text: reasoning });
      turn.reasoning = turn.reasoning ? `${turn.reasoning}\n${reasoning}` : reasoning;
    }
    if (text) {
      turn.text = text;
      blockEffects.push({ type: 'text', text });
    }
    if (payload.usage && typeof payload.usage === 'object') {
      addDshUsage(turn.usage, payload.usage);
      blockEffects.push({ type: 'usage', usage: { ...turn.usage } });
    }
    return blockEffects;
  }
  if (type === 'user/message') {
    turn.seen.add(payload.id);
    return [{ type: 'user-message', id: payload.id }];
  }
  if (type === 'tool/call') return [toolCall(payload)];
  if (type === 'tool/result') return [toolResult(payload)];
  if (type === 'turn/end') {
    const reason = payload.reason ?? null;
    if (reason?.kind === 'forked') {
      turn.forked += 1;
      return [{ type: 'forked', reason }];
    }
    turn.reason = reason;
    return [{ type: 'turn-end', reason }];
  }
  if (type === 'error') {
    // Reserved OVSA type; the current plugin does not produce it, but the
    // reducer keeps the missing-terminal fallback for an explicit stream error.
    turn.streamError = typeof payload.message === 'string' && payload.message
      ? payload.message : 'dsh failed';
    return [{ type: 'error', message: turn.streamError }];
  }
  return [];
}

export function markDshEntryObserved(turn, entry) {
  if (!entry.observed && entry.id && turn.seen.has(entry.id)) entry.observed = true;
  return entry.observed;
}

// only speaks when no `turn/end` arrived. `max-tokens` is success with
// `eventsLost` (from the lease stream tracker) takes precedence over every
// terminal reason: a turn whose events were lost is an error, never a completed
// or truncated success, and never triggers a model fallback or retry.
export function dshTurnTerminal(turn, { fallback = 'dsh turn ended: missing terminal event', eventsLost = [] } = {}) {
  const gapError = dshEventsLostError(eventsLost);
  if (gapError) {
    return { kind: 'error', truncated: false, reason: turn.reason ?? null, error: gapError, failure: null };
  }
  const reason = turn.reason;
  if (!reason) {
    return {
      kind: 'error', truncated: false, reason: null,
      error: new Error(turn.streamError || fallback), failure: null,
    };
  }
  const kind = reason.kind;
  if (kind === 'completed') {
    return { kind: 'completed', truncated: false, reason, error: null, failure: null };
  }
  if (kind === 'max-tokens') {
    return { kind: 'max-tokens', truncated: true, reason, error: null, failure: null };
  }
  const detail = reason.error ?? {};
  const error = new Error(detail.message || detail.reason || `dsh turn ended: ${kind || 'missing terminal event'}`);
  // The plugin normalizes DSH's `aborted` to `cancelled`; both are kept as a
  // non-retryable cancelled verdict with no provider failure attached.
  if (kind === 'cancelled' || kind === 'aborted') {
    return { kind: 'cancelled', truncated: false, reason, error, failure: null };
  }
  return { kind: 'error', truncated: false, reason, error, failure: turnFailure({ status: detail.status, code: detail.code }) };
}

export function dshTurnOutcome(turn, options) {
  const terminal = dshTurnTerminal(turn, options);
  return { text: turn.text, reasoning: turn.reasoning, usage: turn.usage, nativeSession: turn.nativeSession,
    truncated: terminal.truncated, error: terminal.error, failure: terminal.failure, terminal };
}

export async function cancelDshTurn({ request, sessionId, turn = null }) {
  if (turn) turn.cancelled = true;
  await request(DSH_METHODS.cancel, { sessionId, keepInbox: false });
  await request(DSH_METHODS.wait, { sessionId }, Infinity);
}

// never reported consumed fails rather than counting as a successful turn.
export async function waitForDshTurn({
  request, sessionId, turn, entries = [], isCurrent = () => true,
  maxUnconfirmed = DSH_UNCONFIRMED_WAIT_ROUNDS, maxForked = DSH_FORKED_WAIT_ROUNDS,
}) {
  let unconfirmed = 0;
  let forked = 0;
  for (;;) {
    const revision = entries.length;
    try {
      await request(DSH_METHODS.wait, { sessionId }, Infinity);
      await Promise.all(entries.map(entry => entry.sent).filter(Boolean));
    } catch (error) { return { status: 'failed', error }; }
    if (!isCurrent()) return { status: 'stale' };
    if (revision !== entries.length) continue;
    for (const entry of entries) markDshEntryObserved(turn, entry);
    const unknown = entries.filter(entry => !entry.observed);
    if (unknown.length && !turn.cancelled) {
      if (++unconfirmed < maxUnconfirmed) continue;
      return { status: 'unconfirmed', entries: unknown };
    }
    if (turn.forked > 0 && !turn.reason && ++forked < maxForked) continue;
    return { status: 'idle' };
  }
}
