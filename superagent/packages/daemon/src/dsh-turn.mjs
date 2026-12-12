// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One DSH session turn, read the same way by the router driver and the worker
// pool (SPEC §5.1): usage is summed per assistant step, the last assistant
// text is the turn's answer, and `turn/end` carries the only verdict.

const finite = value => (Number.isFinite(value) ? value : 0);

/** Add one step's usage to a turn's running total, cache reads folded into input. */
export function addDshUsage(target, usage = {}) {
  const cacheRead = finite(usage.cacheReadTokens);
  target.inputTokens += finite(usage.inputTokens) + cacheRead;
  target.cachedInputTokens += cacheRead;
  target.outputTokens += finite(usage.outputTokens);
  target.reasoningTokens += finite(usage.reasoningTokens);
  return target;
}

/** The text and reasoning of one assistant message, joined across its blocks. */
export function assistantBlocks(message) {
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

/** Whether an error means "the DSH process is gone", never a turn's own verdict. */
export function isDshConnectionLost(error) {
  return error?.code === 'DSH_CONNECTION_LOST'
    || error?.name === 'DshConnectionLostError'
    || /dsh (?:exited|connection lost|disconnected)|connection lost|socket hang up/i.test(String(error?.message ?? ''));
}
