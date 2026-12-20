// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One DSH session turn, reduced once for both consumers (SPEC §5.1): the router
// driver turns the effects into host callbacks and an outcome, the worker pool
// turns the same state into a CLI result, so neither can disagree about what a
// turn meant.
import { DSH_METHODS } from './dsh-contract.mjs';
import { turnFailure } from './runtime-input.mjs';
import { addInputUsage } from './runtime/usage.mjs';

export { isDshConnectionLost } from './dsh-contract.mjs';

export const DSH_TERMINAL_KINDS = Object.freeze(['completed', 'max-tokens', 'cancelled', 'error']);

export const DSH_UNCONFIRMED_WAIT_ROUNDS = 3;
export const DSH_FORKED_WAIT_ROUNDS = 3;

const finite = value => (Number.isFinite(value) ? value : 0);

// (the shared `addInputUsage` rule), so no panel reads a 0 it cannot prove.
export function addDshUsage(target, usage = {}) {
  addInputUsage(target, usage.inputTokens, usage.cacheReadTokens);
  target.outputTokens += finite(usage.outputTokens);
  target.reasoningTokens += finite(usage.reasoningTokens);
  return target;
}

function assistantBlocks(message) {
  const blocks = message?.content ?? [];
  return {
    text: blocks.filter(block => block.type === 'text').map(block => block.text).join('\n'),
    reasoning: blocks.filter(block => block.type === 'reasoning').map(block => block.text).join('\n'),
  };
}

export function dshSessionEvent(params) {
  const { type, data = {} } = params?.event ?? {};
  const content = type === 'assistant/message' ? assistantBlocks(data.message) : null;
  return { type, data, ...(content ?? {}) };
}

// or steers) beside it; the reducer only records what DSH reported.
export function dshTurnState({ sessionId = null } = {}) {
  return {
    text: '',
    reasoning: '',
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    nativeSession: sessionId,
    reason: null,
    forked: 0,
    // An `error` session event, used only when no `turn/end` ever arrives.
    streamError: null,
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

export function markDshEntryObserved(turn, entry) {
  if (!entry.observed && entry.id && turn.seen.has(entry.id)) entry.observed = true;
  return entry.observed;
}

// only speaks when no `turn/end` arrived. `max-tokens` is success with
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
  return { kind: kind === 'aborted' ? 'cancelled' : 'error', truncated: false, reason, error,
    failure: kind === 'aborted' ? null : turnFailure({ status: detail.status, code: detail.code }) };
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
