// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One DSH session turn, reduced once for both consumers (SPEC §5.1): the router
// driver turns the effects into host callbacks and a TurnHandle outcome, the
// worker pool turns the same state into a CLI worker result. Text, usage,
// session, consumption and the terminal verdict are decided here, so the two
// cannot disagree about what a turn meant.
import { DSH_METHODS } from './dsh-contract.mjs';
import { turnFailure } from './runtime-input.mjs';
import { addInputUsage } from './runtime/usage.mjs';

// The error taxonomy lives in the wire contract; this module re-exports the
// classifier for its turn consumers.
export { isDshConnectionLost } from './dsh-contract.mjs';

/**
 * The verdicts a finished DSH turn can reach. `forked` is not one: a fork is a
 * step boundary, not the end of the parent turn, so the reducer keeps waiting
 * for a `turn/end` that names one of these.
 */
export const DSH_TERMINAL_KINDS = Object.freeze(['completed', 'max-tokens', 'cancelled', 'error']);

// How many idle waits may pass without the SDK reporting an accepted input
// before the turn is declared unconfirmed rather than successful.
export const DSH_UNCONFIRMED_WAIT_ROUNDS = 3;
// How many idle waits may follow a `forked` turn/end before the missing
// terminal verdict is reported instead of waited for forever.
export const DSH_FORKED_WAIT_ROUNDS = 3;

const finite = value => (Number.isFinite(value) ? value : 0);

/**
 * Add one step's usage to a turn's running total. `inputTokens` keeps including
 * cache reads, and `cachedInputTokens` is the measured read subset; a step that
 * does not report its cache reads makes that subset unknown for the whole turn
 * (the shared `addInputUsage` rule), so the quality panel never reads a 0 it
 * cannot prove.
 */
export function addDshUsage(target, usage = {}) {
  addInputUsage(target, usage.inputTokens, usage.cacheReadTokens);
  target.outputTokens += finite(usage.outputTokens);
  target.reasoningTokens += finite(usage.reasoningTokens);
  return target;
}

/** The text and reasoning of one assistant message, joined across its blocks. */
function assistantBlocks(message) {
  const blocks = message?.content ?? [];
  return {
    text: blocks.filter(block => block.type === 'text').map(block => block.text).join('\n'),
    reasoning: blocks.filter(block => block.type === 'reasoning').map(block => block.text).join('\n'),
  };
}

/** One `session.event` frame, split into the fields a turn reads. */
export function dshSessionEvent(params) {
  const { type, data = {} } = params?.event ?? {};
  const content = type === 'assistant/message' ? assistantBlocks(data.message) : null;
  return { type, data, ...(content ?? {}) };
}

/**
 * The reduced state of one turn. Consumers add the entries they sent (a prompt
 * or steers) beside it; the reducer only records what DSH reported.
 */
export function dshTurnState({ sessionId = null } = {}) {
  return {
    text: '',
    reasoning: '',
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    nativeSession: sessionId,
    // The last `turn/end` reason that ended a turn (`forked` is counted apart).
    reason: null,
    forked: 0,
    // An `error` session event, used only when no `turn/end` ever arrives.
    streamError: null,
    // User message ids DSH reported into this session; input consumption proof.
    seen: new Set(),
    cancelled: false,
  };
}

function toolCall(data) {
  let input;
  try { input = JSON.parse(data.arguments); } catch { input = data.arguments; }
  const parts = /^mcp__(.*?)__(.+)$/.exec(data.name ?? '');
  return { type: 'tool-call', id: data.callId, name: parts?.[2] ?? data.name, server: parts?.[1], input };
}

function toolResult(data) {
  const message = data.message ?? {};
  return {
    type: 'tool-result',
    id: message.toolCallId,
    failed: message.isError === true || Boolean(data.error),
    output: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
  };
}

/**
 * Apply one `session.event` to the turn and return the host effects it carries.
 * The worker pool ignores effects; the router driver maps them to `host.note`,
 * `host.thinking`, `host.usage`, `host.toolCalled` and `host.toolEnded`.
 */
export function applyDshTurnEvent(turn, params) {
  const { type, data, text, reasoning } = dshSessionEvent(params);
  if (type === 'assistant/message') {
    const blockEffects = [];
    for (const block of data.message?.content ?? []) {
      if (block.type === 'text') blockEffects.push({ type: 'text', text: block.text || '' });
      else if (block.type === 'reasoning') blockEffects.push({ type: 'reasoning', text: block.text || '' });
    }
    if (text) turn.text = text;
    if (reasoning) turn.reasoning = turn.reasoning ? `${turn.reasoning}\n${reasoning}` : reasoning;
    if (data.usage) {
      addDshUsage(turn.usage, data.usage);
      blockEffects.push({ type: 'usage', usage: { ...turn.usage } });
    }
    return blockEffects;
  }
  if (type === 'user/message') {
    turn.seen.add(data.id);
    return [{ type: 'user-message', id: data.id }];
  }
  if (type === 'tool/call') return [toolCall(data)];
  if (type === 'tool/result') return [toolResult(data)];
  if (type === 'turn/end') {
    if (data.reason?.kind === 'forked') {
      turn.forked += 1;
      return [{ type: 'forked', reason: data.reason }];
    }
    turn.reason = data.reason ?? null;
    return [{ type: 'turn-end', reason: data.reason ?? null }];
  }
  if (type === 'error') {
    turn.streamError = data.message || data.error?.message || 'dsh failed';
    return [{ type: 'error', message: turn.streamError }];
  }
  return [];
}

/** Mark an entry whose message id DSH has reported consuming, once. */
export function markDshEntryObserved(turn, entry) {
  if (!entry.observed && entry.id && turn.seen.has(entry.id)) entry.observed = true;
  return entry.observed;
}

/**
 * The turn's terminal verdict. A `turn/end` is authoritative; an `error` event
 * only speaks when no `turn/end` arrived. `max-tokens` is success with
 * `truncated: true` (the answer is cut short, not the request failed), and an
 * `aborted` turn is `cancelled`; both consumers read the same verdict.
 */
export function dshTurnTerminal(turn, { fallback = 'dsh turn ended: missing terminal event' } = {}) {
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
  // A cancelled turn is not a model failure to retry, even when the SDK put an
  // error object beside the abort.
  return {
    kind: kind === 'aborted' ? 'cancelled' : 'error',
    truncated: false,
    reason,
    error,
    failure: kind === 'aborted' ? null : turnFailure({ status: detail.status, code: detail.code }),
  };
}

/**
 * The turn's fields plus its one terminal verdict, in the shape both edges use.
 * `truncated` is carried on the edge result (the driver outcome and the worker
 * result). The engine puts it on TurnInfo, and a task report with no final
 * report marks its answer cut short; those are carriers of this one verdict,
 * not a second one.
 */
export function dshTurnOutcome(turn, options) {
  const terminal = dshTurnTerminal(turn, options);
  return {
    text: turn.text,
    reasoning: turn.reasoning,
    usage: turn.usage,
    nativeSession: turn.nativeSession,
    truncated: terminal.truncated,
    error: terminal.error,
    failure: terminal.failure,
    terminal,
  };
}

/**
 * Ask DSH to cancel the turn and resolve once the session reports idle. Both
 * edges use this: one that returns at the acknowledgement can start the next
 * prompt while the old turn still runs.
 */
export async function cancelDshTurn({ request, sessionId, turn = null }) {
  if (turn) turn.cancelled = true;
  await request(DSH_METHODS.cancel, { sessionId, keepInbox: false });
  await request(DSH_METHODS.wait, { sessionId }, Infinity);
}

/**
 * Wait until the whole agent tree is idle and every accepted input has been
 * reported consumed. The caller supplies its entries (`{ id, observed, sent }`);
 * a `session/wait` whose stream grew a steer is repeated, and accepted input
 * never reported consumed fails rather than counting as a successful turn.
 *
 * Returns `{status:'idle'|'stale'|'failed'|'unconfirmed', error?, entries?}`;
 * the caller owns what a failure means for its own lifecycle.
 */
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
    } catch (error) {
      return { status: 'failed', error };
    }
    if (!isCurrent()) return { status: 'stale' };
    if (revision !== entries.length) continue;
    for (const entry of entries) markDshEntryObserved(turn, entry);
    const unknown = entries.filter(entry => !entry.observed);
    if (unknown.length && !turn.cancelled) {
      if (++unconfirmed < maxUnconfirmed) continue;
      return { status: 'unconfirmed', entries: unknown };
    }
    // A fork ends a step, not the turn: keep waiting for a terminal verdict.
    if (turn.forked > 0 && !turn.reason && ++forked < maxForked) continue;
    return { status: 'idle' };
  }
}
