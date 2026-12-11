// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { dshWorkerReader } from '../src/dsh-worker.mjs';
import { buildDshPatch } from '../src/dsh-runtime.mjs';
import { WorkerExecutor, WORKER_RUNTIMES } from '../src/worker-executor.mjs';

test('DSH workers use native persistence rather than guessing a Pi transcript path', () => {
  assert.ok(WORKER_RUNTIMES.includes('dsh'));
  const executor = new WorkerExecutor({ config: {} });
  assert.equal(executor.sessionState({ id: 't1', runtime: 'dsh', native_session: 'stored' }), 'kept');
  assert.equal(executor.transcriptFile('dsh', 't1', 'stored'), null);
});

test('headless reader requires final completed event, accumulates step usage', () => {
  const reader = dshWorkerReader();
  reader.line({ type: 'session', sessionId: 's1' });
  assert.match(reader.incompleteError, /without a final/);
  reader.line({ type: 'text', text: 'intermediate' });
  reader.line({ type: 'status', phase: 'step_end', usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2 } });
  reader.line({ type: 'status', phase: 'step_end', usage: { inputTokens: 1, outputTokens: 3 } });
  reader.line({ type: 'final', sessionId: 's1', text: 'finished', reason: { kind: 'completed' } });
  assert.equal(reader.incompleteError, null);
  assert.equal(reader.state.error, null);
  assert.equal(reader.state.text, 'finished');
  assert.equal(reader.state.nativeSession, 's1');
  assert.deepEqual(reader.state.usage, { inputTokens: 15, cachedInputTokens: 4, outputTokens: 5, reasoningTokens: 0 });
});

test('headless failure and missing terminal reason never count as successful work', () => {
  for (const reason of [null, { kind: 'aborted' }, { kind: 'max-tokens' },
    { kind: 'error', error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } }]) {
    const reader = dshWorkerReader();
    reader.line({ type: 'final', text: '', reason });
    assert.ok(reader.state.error);
    if (reason?.kind === 'error') assert.equal(reader.failure.status, 429);
  }
  const reader = dshWorkerReader();
  reader.line({ type: 'error', message: 'session does not exist' });
  assert.equal(reader.state.error, 'session does not exist');
  assert.ok(reader.incompleteError);
});

test('presets keep read-only router, full worker, bounded waits and no title model calls', () => {
  const router = buildDshPatch();
  const worker = buildDshPatch({ role: 'worker', surface: 'headless', bridgePath: null });
  assert.equal(router.find(row => row.id === 'tool-fs').config.write, false);
  assert.equal(worker.find(row => row.id === 'tool-fs').config.write, true);
  assert.equal(router.find(row => row.id === 'tool-subagent').disabled, true);
  assert.equal(worker.find(row => row.id === 'tool-subagent'), undefined);
  for (const patch of [router, worker]) {
    assert.equal(patch.find(row => row.id === 'bash-sandbox').config.maxTimeoutMs, 5000);
    assert.equal(patch.find(row => row.id === 'tool-jobs').config.maxWaitTimeoutMs, 5000);
    assert.equal(patch.find(row => row.id === 'session-title-llm').disabled, true);
  }
});
