// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentInformation } from '../src/agent-information.mjs';
import { CodexUsage } from '../src/codex-usage.mjs';

test('counts every owned Codex response since startup exactly once across primary and workers', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ovsa-codex-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const primary = randomUUID();
  const worker = randomUUID();
  const unavailable = randomUUID();
  const file = (id) => path.join(dir, id + '.jsonl');
  const startedAt = Date.parse('2026-12-07T00:00:00Z');
  let now = startedAt;
  const usage = new CodexUsage({ startedAt, findRollout: file, now: () => now });
  const agents = new AgentInformation({ codex: usage });
  const response = (thread, id, timestamp = startedAt) => JSON.stringify({
    type: 'token_usage_record',
    timestamp: new Date(timestamp).toISOString(),
    payload: {
      thread_id: thread, response_id: id, model: thread === primary ? 'codex-main' : 'codex-worker',
      usage: { input_tokens: 14, cached_input_tokens: 12, output_tokens: 3 },
    },
  });
  const partial = response(worker, 'worker-request-2');

  await writeFile(file(primary), [
    response(primary, 'before-start', startedAt - 1),
    response(primary, 'primary-request-1'),
    response(primary, 'primary-request-1'),
    response(primary, 'primary-request-2'),
  ].join('\n') + '\n');
  await writeFile(file(worker), [
    response(primary, 'inherited-from-another-thread'),
    response(worker, 'worker-request-1'),
    JSON.stringify({ type: 'response_item', payload: { text: 'ignored'.repeat(20_000) } }),
    partial.slice(0, 75),
  ].join('\n'));

  agents.track('codex', 'primary', primary);
  agents.track('codex', 'worker', worker);
  agents.track('codex', 'worker', unavailable);
  agents.track('other-runtime', 'worker', randomUUID());
  const first = await usage.snapshot();
  assert.equal(first.status, 'partial');
  assert.equal(first.latestPrimaryModel, 'codex-main');
  assert.deepEqual(first.primary, { requests: 2, input: 28, cachedInput: 24, output: 6 });
  assert.deepEqual(first.worker, { requests: 1, input: 14, cachedInput: 12, output: 3 });
  const { latestPrimaryModel, ...codexUsage } = first;
  assert.deepEqual(await agents.snapshot({ runtime: 'codex' }), {
    runtime: 'codex', model: latestPrimaryModel, usage: [{ runtime: 'codex', ...codexUsage, totalTokens: 51 }],
  });
  assert.deepEqual(await agents.snapshot({ runtime: 'other-runtime' }), {
    runtime: 'other-runtime', model: null, usage: [{ runtime: 'codex', ...codexUsage, totalTokens: 51 }],
  });

  await appendFile(file(worker), partial.slice(75) + '\n');
  await writeFile(file(unavailable), response(unavailable, 'new-worker') + '\n');
  now += 4000;
  const refreshed = await usage.snapshot();
  assert.equal(refreshed.status, 'available');
  assert.deepEqual(refreshed.worker, { requests: 3, input: 42, cachedInput: 36, output: 9 });
  now += 4000;
  assert.deepEqual(await usage.snapshot(), refreshed);
});

test('legacy rollouts without per-response records do not produce a zero-usage total', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ovsa-codex-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'legacy.jsonl');
  await writeFile(file, '{"type":"event_msg","payload":{"type":"token_count"}}\n');
  const usage = new CodexUsage({ startedAt: Date.now() - 1000, findRollout: () => file });
  usage.track('primary', randomUUID());
  const agents = new AgentInformation({ codex: usage });
  const snapshot = (await agents.snapshot({ runtime: 'codex' })).usage[0];
  assert.equal(snapshot.status, 'unavailable');
  assert.equal(snapshot.totalTokens, null);
  assert.deepEqual((await agents.snapshot({ runtime: 'other-runtime' })).usage, []);
});
