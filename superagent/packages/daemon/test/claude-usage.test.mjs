// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentInformation } from '../src/agent-information.mjs';
import { ClaudeUsage, createClaudeUsageRecorder } from '../src/claude-usage.mjs';

const startedAt = 1_000;
const model = 'claude-opus-5-5';
const usage = { input_tokens: 13, cache_creation_input_tokens: 7, cache_read_input_tokens: 19, output_tokens: 1 };
const assistant = (id) => ({ type: 'assistant', message: { id, model, usage } });
const result = (uuid, usage, fields = {}) => ({ type: 'result', uuid, is_error: false, usage, ...fields });

test('Claude usage counts unique requests, final output, and disjoint cache reads and writes', async () => {
  const agents = new AgentInformation({ claude: new ClaudeUsage({ startedAt }) });
  const primary = createClaudeUsageRecorder((sample) => agents.record('claude', 'primary', sample));
  const worker = createClaudeUsageRecorder((sample) => agents.record('claude', 'worker', sample));
  primary.line(assistant('msg_1'));
  primary.line(assistant('msg_1'));
  primary.line(assistant('msg_2'));
  const final = result('result_1', { input_tokens: 26, cache_creation_input_tokens: 14, cache_read_input_tokens: 38, output_tokens: 46 },
    { total_cost_usd: 99, modelUsage: { [model]: { inputTokens: 9999, outputTokens: 9999 } } });
  primary.line(final);
  primary.line(final);
  primary.close();
  worker.line(assistant('msg_3'));
  worker.line(result('result_2', { ...usage, output_tokens: 23 }));
  assert.deepEqual(await agents.snapshot({ runtime: 'claude' }), {
    runtime: 'claude', model, usage: [{
      runtime: 'claude', startedAt, status: 'available', totalTokens: 186,
      primary: { requests: 2, input: 78, cachedInput: 38, output: 46 },
      worker: { requests: 1, input: 39, cachedInput: 19, output: 23 },
    }],
  });
  assert.equal((await agents.snapshot({ runtime: 'codex' })).usage.length, 1, 'usage survives a runtime switch');
});

test('Claude marks missing final usage and nested requests as partial, and ignores synthetic errors', () => {
  const reporter = new ClaudeUsage({ startedAt });
  const recorder = createClaudeUsageRecorder((sample) => reporter.record('primary', sample));
  recorder.line({ type: 'assistant', message: { ...assistant('synthetic').message, model: '<synthetic>' } });
  recorder.line(result('error', { input_tokens: 0, output_tokens: 0 }, { is_error: true }));
  assert.equal(reporter.snapshot().status, 'unavailable');
  recorder.line(assistant('msg_1'));
  recorder.line(assistant('msg_1'));
  recorder.close();
  recorder.close();
  assert.equal(reporter.snapshot().status, 'partial');
  assert.deepEqual(reporter.snapshot().primary, { requests: 1, input: 39, cachedInput: 19, output: 0 });

  const nestedReporter = new ClaudeUsage({ startedAt });
  const nested = createClaudeUsageRecorder((sample) => nestedReporter.record('worker', sample));
  nested.line(assistant('msg_2'));
  nested.line({ ...assistant('msg_nested'), parent_tool_use_id: 'tool_1' });
  nested.line(result('result_1', { ...usage, output_tokens: 23 }));
  assert.equal(nestedReporter.snapshot().status, 'partial');
  assert.deepEqual(nestedReporter.snapshot().worker, { requests: 1, input: 39, cachedInput: 19, output: 23 });

  // A failed report drops that sample: the stream keeps being read, and the
  // same requests are not reported again when the process closes.
  const reports = [];
  const failing = createClaudeUsageRecorder((sample) => {
    reports.push(sample);
    if (reports.length === 1) throw new Error('collector failed');
  });
  failing.line(assistant('msg_3'));
  assert.doesNotThrow(() => failing.line(result('result_2', { ...usage, output_tokens: 23 })));
  assert.doesNotThrow(() => failing.close());
  failing.line(assistant('msg_4'));
  failing.line(result('result_3', { ...usage, output_tokens: 5 }));
  assert.deepEqual(reports.map(({ requests, output }) => [requests, output]), [[1, 23], [1, 5]]);
});
