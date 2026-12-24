// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The S1 wire layer's event translation: DSH `session/event` values become the
// five whitelisted OVSA payloads, and `agent/status` becomes the seq-less
// session status. `seq` is the OVSA per-bind contiguous counter: every event
// that passes the whitelist takes `++counter[sessionId]` before mapping,
// serialization or writing, whether or not it is delivered. A known failure
// becomes `ovsa/session/gap` over the closed [seq, seq] range; transport
// failures are the bridge's disconnect path and never produce a gap.
import {
  DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS,
} from '../dsh-contract.mjs';

const [USER_MESSAGE, ASSISTANT_MESSAGE, TOOL_CALL, TOOL_RESULT, TURN_END] = DSH_OVSA_EVENT_TYPES;
const USAGE_FIELDS = Object.freeze([
  'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens',
]);
const ERROR_FIELDS = Object.freeze(['message', 'code', 'status']);

export class OvsTranslateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OvsTranslateError';
  }
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const requireObject = (value, label) => {
  if (!isPlainObject(value)) throw new OvsTranslateError(`${label} must be an object`);
  return value;
};

const requireString = (value, label) => {
  if (typeof value !== 'string' || value.length === 0) throw new OvsTranslateError(`${label} must be a non-empty string`);
  return value;
};

const textBlocks = blocks => blocks
  .filter(block => block?.type === 'text')
  .map(block => (typeof block.text === 'string' ? block.text : ''))
  .join('\n');

const reasoningBlocks = blocks => blocks
  .filter(block => block?.type === 'reasoning')
  .map(block => (typeof block.text === 'string' ? block.text : ''))
  .join('\n');

/** Whether `type` is one of the five S1 translate types (drop otherwise). */
export function isOvsEventType(type) {
  return DSH_OVSA_EVENT_TYPES.includes(type);
}

/**
 * Map one DSH session event to its OVSA `{type, payload}`.
 * @returns `{type, payload}` for a whitelisted event; `null` for a drop type.
 * @throws {OvsTranslateError} for a whitelisted event with an invalid payload.
 */
export function translateDshEvent(event) {
  if (!isPlainObject(event)) throw new OvsTranslateError('session event must be an object');
  if (!isOvsEventType(event.type)) return null;
  const data = requireObject(event.data, `${event.type} data`);
  switch (event.type) {
    case USER_MESSAGE:
      return { type: USER_MESSAGE, payload: { id: requireString(data.id, 'user/message id') } };
    case ASSISTANT_MESSAGE: {
      const message = requireObject(data.message, 'assistant/message message');
      if (!Array.isArray(message.content)) throw new OvsTranslateError('assistant/message content must be an array');
      const payload = {
        text: textBlocks(message.content),
        reasoning: reasoningBlocks(message.content),
      };
      if (data.usage !== undefined) {
        const usage = requireObject(data.usage, 'assistant/message usage');
        const copy = {};
        for (const field of USAGE_FIELDS) {
          if (usage[field] === undefined) continue;
          if (!Number.isFinite(usage[field])) throw new OvsTranslateError(`assistant/message usage.${field} must be a finite number`);
          copy[field] = usage[field];
        }
        payload.usage = copy;
      }
      return { type: ASSISTANT_MESSAGE, payload };
    }
    case TOOL_CALL: {
      const id = requireString(data.callId, 'tool/call callId');
      const name = requireString(data.name, 'tool/call name');
      if (typeof data.arguments !== 'string') throw new OvsTranslateError('tool/call arguments must be a string');
      let input;
      try { input = JSON.parse(data.arguments); } catch { input = data.arguments; }
      return { type: TOOL_CALL, payload: { id, name, input } };
    }
    case TOOL_RESULT: {
      const message = requireObject(data.message, 'tool/result message');
      const id = requireString(message.toolCallId, 'tool/result toolCallId');
      if (!Array.isArray(message.content)) throw new OvsTranslateError('tool/result content must be an array');
      return {
        type: TOOL_RESULT,
        payload: {
          id,
          failed: message.isError === true || Boolean(data.error),
          output: textBlocks(message.content),
        },
      };
    }
    case TURN_END: {
      const reason = requireObject(data.reason, 'turn/end reason');
      const kind = requireString(reason.kind, 'turn/end reason.kind');
      if (kind === 'completed' || kind === 'max-tokens' || kind === 'forked') {
        return { type: TURN_END, payload: { reason: { kind } } };
      }
      if (kind === 'aborted') return { type: TURN_END, payload: { reason: { kind: 'cancelled' } } };
      if (kind === 'error') {
        const detail = requireObject(reason.error, 'turn/end reason.error');
        const error = {};
        for (const field of ERROR_FIELDS) {
          if (detail[field] === undefined) continue;
          if (field === 'status') {
            if (!Number.isFinite(detail.status)) throw new OvsTranslateError('turn/end error.status must be a finite number');
            error.status = detail.status;
          } else {
            if (typeof detail[field] !== 'string') throw new OvsTranslateError(`turn/end error.${field} must be a string`);
            error[field] = detail[field];
          }
        }
        return { type: TURN_END, payload: { reason: { kind: 'error', error } } };
      }
      return { type: TURN_END, payload: { reason: { kind: 'error', error: { message: `dsh turn ended: ${kind}` } } } };
    }
    default:
      return null;
  }
}

/**
 * The per-bind OVSA event stream for the sessions plugin.
 * @param options.events - the bridge's event hub (`isSubscribed`, `notify`).
 * @param options.isEligible - whether a session id is a bound, unsealed root.
 * @returns `{reset, onSessionEvent, onAgentStatus}`; neither listener throws.
 */
export function createOvsEventStream({ events, isEligible, logger = null } = {}) {
  if (!events || typeof events.isSubscribed !== 'function' || typeof events.notify !== 'function') {
    throw new TypeError('OVSA event stream requires the bridge events service');
  }
  if (typeof isEligible !== 'function') throw new TypeError('OVSA event stream requires an eligibility predicate');
  const counters = new Map();
  const logError = (message, error) => {
    try {
      const target = logger ?? console;
      target.error?.(`[ovsa-sessions] ${message}: ${error instanceof Error ? error.message : String(error)}`);
    } catch {}
  };

  function reset(sessionId) {
    if (typeof sessionId === 'string' && sessionId) counters.delete(sessionId);
  }

  function notify(method, params) {
    try {
      const result = events.notify(method, params);
      return result && typeof result === 'object' ? result : { ok: false, reason: 'disconnected' };
    } catch (error) {
      logError(`notify ${method} failed`, error);
      return { ok: false, reason: 'disconnected' };
    }
  }

  function publishGap(sessionId, seq, reason) {
    const result = notify(DSH_OVSA_NOTIFICATIONS.gap, { sessionId, fromSeq: seq, toSeq: seq, reason });
    if (!result.ok) logError(`gap ${sessionId} seq ${seq} (${reason}) was not written`, result.reason);
    return result;
  }

  function emitSessionEvent(sessionId, event) {
    // Allocate before mapping/serialization: a gap must be able to name this
    // number even though the event never became an `ovsa/session/event`.
    const seq = (counters.get(sessionId) ?? 0) + 1;
    counters.set(sessionId, seq);
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) {
      publishGap(sessionId, seq, DSH_OVSA_GAP_REASONS.translateFailed);
      return;
    }
    let translated;
    try {
      translated = translateDshEvent(event);
    } catch {
      publishGap(sessionId, seq, DSH_OVSA_GAP_REASONS.translateFailed);
      return;
    }
    if (translated === null) return;
    const params = {
      sessionId,
      seq,
      sourceSeq: event.seq,
      turnId: isPlainObject(event.data) && event.data.turn !== undefined ? event.data.turn : null,
      type: translated.type,
      payload: translated.payload,
    };
    const result = notify(DSH_OVSA_NOTIFICATIONS.event, params);
    if (result.ok) return;
    if (result.reason === DSH_OVSA_GAP_REASONS.serializeFailed || result.reason === DSH_OVSA_GAP_REASONS.oversized) {
      publishGap(sessionId, seq, result.reason);
    }
    // `disconnected`: the bridge already tore the connection down; no gap.
  }

  function eligibleRoot(session) {
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (!sessionId || session?.header?.origin === 'subagent') return null;
    if (!isEligible(sessionId)) return null;
    return sessionId;
  }

  function onSessionEvent(session, event) {
    try {
      if (!events.isSubscribed()) return;
      const sessionId = eligibleRoot(session);
      if (!sessionId) return;
      if (!isOvsEventType(event?.type)) return;
      emitSessionEvent(sessionId, event);
    } catch (error) {
      logError('session event listener failed', error);
    }
  }

  // DSH emits `agent/status` as `{agent, status}` (the SDK server's listener
  // uses the same shape); the status carries no sequence number.
  function onAgentStatus(payload) {
    try {
      if (!events.isSubscribed()) return;
      const agent = payload?.agent;
      const sessionId = eligibleRoot(agent?.session);
      if (!sessionId) return;
      const status = payload?.status;
      if (status !== 'idle' && status !== 'running') return;
      const result = notify(DSH_OVSA_NOTIFICATIONS.status, { sessionId, status });
      if (!result.ok && result.reason !== 'disconnected' && result.reason !== 'not_subscribed') {
        logError(`status notify ${sessionId} failed`, result.reason);
      }
    } catch (error) {
      logError('agent status listener failed', error);
    }
  }

  return { reset, onSessionEvent, onAgentStatus };
}
