// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Test-only helpers for the OVSA event stream. The daemon consumes OVSA
// `type` + normalized `payload`; older focused tests write DSH-shaped data, so
// these helpers perform the same normalization the wire layer does and build
// the exact notification frames the bridge sends. They do not replace the
// wire-layer tests (dsh-session-wire.test.mjs), which own the real mapping.

/** Apply the turn/end reason normalization described in schema §2.2. */
export function wireReason(reason) {
  if (!reason) return null;
  if (reason.kind === 'aborted') return { ...reason, kind: 'cancelled' };
  if (['completed', 'max-tokens', 'error', 'forked', 'cancelled'].includes(reason.kind)) return reason;
  return { kind: 'error', error: { message: `dsh turn ended: ${reason.kind}` } };
}

/** Normalize a DSH-shaped event payload ({message:…}, {callId,…}, …) to OVSA. */
export function ovsaPayload(type, data = {}) {
  if (type === 'assistant/message') {
    const blocks = data.message?.content ?? [];
    return {
      text: blocks.filter(block => block.type === 'text').map(block => block.text).join('\n'),
      reasoning: blocks.filter(block => block.type === 'reasoning').map(block => block.text).join('\n'),
      ...(data.usage === undefined ? {} : { usage: data.usage }),
    };
  }
  if (type === 'user/message') return { id: data.id };
  if (type === 'tool/call') {
    let input;
    try { input = JSON.parse(data.arguments); } catch { input = data.arguments; }
    return { id: data.callId, name: data.name, input };
  }
  if (type === 'tool/result') {
    const message = data.message ?? {};
    return {
      id: message.toolCallId,
      failed: message.isError === true || Boolean(data.error),
      output: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
    };
  }
  if (type === 'turn/end') return { reason: wireReason(data.reason) };
  if (type === 'error') return { message: data.message || data.error?.message || 'dsh failed' };
  return data;
}

/** `{type, data}` (native test input) -> `{type, payload}` (OVSA event). */
export function toOvsaEvent(event) {
  return { type: event.type, payload: ovsaPayload(event.type, event.data ?? {}) };
}

/** One `ovsa/session/event` frame for a lease; `seq` is allocated by the caller. */
export function ovsaEventFrame({ sessionId, seq, type, payload, sourceSeq = seq, turnId = null }) {
  return {
    method: 'ovsa/session/event',
    params: { sessionId, seq, sourceSeq, turnId, type, payload },
  };
}
