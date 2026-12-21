// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

const counters = () => ({ requests: 0, input: 0, cachedInput: 0, output: 0 });
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

function inputCounts(usage) {
  const input = usage?.input_tokens;
  const cachedInput = usage?.cache_read_input_tokens ?? 0;
  const cacheWrite = usage?.cache_creation_input_tokens ?? 0;
  if (![input, cachedInput, cacheWrite].every(tokenCount)) return null;
  return { input: input + cachedInput + cacheWrite, cachedInput };
}

// One recorder per CLI process. The result's usage is per run, even when the
// session resumes; its modelUsage and cost totals can include earlier runs.
export function createClaudeUsageRecorder(report) {
  const responses = new Map();
  let model = null;
  let nested = false;
  let lastResult;

  function finish(event) {
    const counts = inputCounts(event?.usage);
    const output = event?.usage?.output_tokens;
    const hasResult = counts && tokenCount(output) && (counts.input > 0 || output > 0);
    const usage = counters();
    usage.requests = responses.size;
    if (hasResult) {
      Object.assign(usage, counts, { output });
    } else {
      // Assistant frames supply input at message_start, but the output count
      // there is only a placeholder. Use the known inputs if no result arrived.
      for (const input of responses.values()) {
        usage.input += input?.input ?? 0;
        usage.cachedInput += input?.cachedInput ?? 0;
      }
    }
    const sample = usage.requests || usage.input || usage.output || nested
      ? { ...usage, model, partial: nested || !hasResult || !usage.requests || event?.subtype === 'error_max_budget_usd' }
      : null;
    // Reset before reporting, so a failed report cannot count the run twice.
    responses.clear();
    model = null;
    nested = false;
    if (sample) report(sample);
  }

  // Usage is only observed: a failure here must not stop the CLI stream from
  // being read or the turn from ending. The sample in hand is dropped.
  const observe = (handle) => (event) => {
    try { handle(event); } catch { /* best-effort usage */ }
  };

  return {
    line: observe((event) => {
      if (event.type === 'result') {
        if (event.uuid && event.uuid === lastResult) return;
        lastResult = event.uuid;
        finish(event);
        return;
      }
      if (event.type !== 'assistant') return;
      const message = event.message;
      if (!message?.id || !message.model || message.model === '<synthetic>') return;
      // The result covers only the top-level loop. Recognise nested responses
      // or a subagent call even when its own messages are not forwarded.
      const content = Array.isArray(message.content) ? message.content : [];
      nested ||= Boolean(event.parent_tool_use_id) || content.some((block) =>
        block?.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task'));
      if (event.parent_tool_use_id) return;
      const counts = inputCounts(message.usage);
      if (!responses.has(message.id) || (counts && responses.get(message.id) === null)) {
        responses.set(message.id, counts);
      }
      model = message.model;
    }),
    close: observe(() => finish()),
  };
}

export class ClaudeUsage {
  constructor({ startedAt }) {
    this.startedAt = startedAt;
    this.primary = counters();
    this.worker = counters();
    this.partial = false;
    this.latestPrimaryModel = null;
  }

  record(scope, sample) {
    const totals = scope === 'primary' ? this.primary : this.worker;
    for (const key of Object.keys(totals)) totals[key] += sample[key];
    this.partial ||= sample.partial;
    if (scope === 'primary' && sample.model) this.latestPrimaryModel = sample.model;
  }

  snapshot() {
    const { startedAt, primary, worker, partial, latestPrimaryModel } = this;
    const hasUsage = [primary, worker].some(({ requests, input, output }) => requests || input || output);
    return {
      startedAt, status: hasUsage ? partial ? 'partial' : 'available' : 'unavailable',
      primary: { ...primary }, worker: { ...worker }, latestPrimaryModel,
    };
  }
}
