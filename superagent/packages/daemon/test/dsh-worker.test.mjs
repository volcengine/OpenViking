// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDshPatch } from '../src/dsh-runtime.mjs';
import { WorkerExecutor, WORKER_RUNTIMES } from '../src/worker-executor.mjs';

test('DSH workers use native persistence rather than guessing a Pi transcript path', () => {
  assert.ok(WORKER_RUNTIMES.includes('dsh'));
  const executor = new WorkerExecutor({ config: {} });
  assert.equal(executor.sessionState({ id: 't1', runtime: 'dsh', native_session: 'stored' }), 'kept');
  assert.equal(executor.transcriptFile('dsh', 't1', 'stored'), null);
});

test('the probe patch carries no role composition (G4: roles live in the overlay)', () => {
  const patch = buildDshPatch();
  assert.equal(patch.some(row => row.id === 'tool-fs'), false);
  assert.equal(patch.some(row => row.id === 'tool-subagent'), false);
  assert.equal(patch.some(row => row.id === 'session-title-llm'), false);
});
