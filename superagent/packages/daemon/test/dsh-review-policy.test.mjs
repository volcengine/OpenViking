// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// RFC #9663 review (b): a changed fixed Worker policy on a DSH task must stop
// the ledger naming the old session, so the next turn opens a new session
// instead of hitting the same policy refusal on every retry.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DshSessionBook } from '../src/dsh-session-book.mjs';
import { Store } from '../src/store.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { createReviewDshClient } from './fixtures/dsh-review-client.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-policy-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: path.join(dir, 'data'), workspace: path.join(dir, 'workspace'), sendTimeoutMs: 30_000,
    actionSocketPath: localSocketPath(path.join(dir, 'data')), actionMcpPath: '/core/actions/mcp.mjs',
    agentName: 'Vika', profile: 'test-profile', dshSkillRoots: [],
  };
  const store = new Store(path.join(config.dataDir, 'state.sqlite3'), quietLogger);
  t.after(() => store.close());
  const client = createReviewDshClient({ running: true });
  const book = new DshSessionBook({ client, store });
  const executor = new WorkerExecutor({ config, dshClient: client, sessionBook: book });
  t.after(() => executor.close());
  const task = (fields = {}) => ({
    id: 't1', runtime: 'dsh', session_id: randomUUID(), native_session: null,
    workdir: path.join(config.workspace, 'tasks', 't1'), turns: 1, ...fields,
  });
  const policyFile = path.join(config.dataDir, 'workers', 't1', 'worker-policy.md');
  fs.mkdirSync(path.dirname(policyFile), { recursive: true });
  fs.writeFileSync(policyFile, 'OLD POLICY');
  return { dir, config, store, client, book, executor, task, policyFile };
}

describe('a changed fixed Worker policy on a DSH task', () => {
  it('clears the ledger and opens a new session on the next turn', async (t) => {
    const { client, book, executor, task } = setup(t);
    const oldClaim = book.claimTask('t1', 'attempt-old');
    assert.equal(book.publishTask(oldClaim, { sessionId: 'old-session' }), true);

    const first = await executor.start({ task: task({ turns: 2 }), prompt: 'continue', authority: 'tok-1' }).done;
    assert.equal(first.sessionLost, true);
    assert.equal(first.policyChanged, true);
    assert.equal(client.leases.length, 0, 'a session with a changed policy is not resumed');
    assert.equal(book.taskSession('t1')?.sessionId ?? null, null,
      'the ledger no longer names the session recorded under the old policy');
    assert.equal(book.publishTask(oldClaim, { sessionId: 'resurrected' }), false,
      'the old owner cannot write its session back after the ledger was claimed and cleared');

    const second = await executor.start({ task: task({ turns: 3 }), prompt: 'continue', authority: 'tok-2' }).done;
    assert.equal(second.error, null);
    assert.equal(second.text, 'echo: continue');
    assert.equal(client.leases.length, 1);
    const opened = client.leases[0];
    assert.equal(opened.opens, 1);
    assert.equal(second.nativeSession, opened.sessionId);
    assert.equal(book.taskSession('t1')?.sessionId, opened.sessionId);
  });
});
