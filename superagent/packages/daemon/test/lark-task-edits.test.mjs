// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { LarkTaskEdits } from '../src/lark-task-edits.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { chatEvent } from './event-fixture.mjs';

it('routes Lark edits to the same worker and extends the watch after each new version', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-task-edits-'));
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const store = new Store(':memory:', logger);
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  let finishTurn;
  const executor = {
    start: () => ({ done: new Promise((resolve) => { finishTurn = resolve; }), stop() {} }),
  };
  const since = Date.now();
  let now = since;
  const tasks = new TaskManager({
    db: store.db, config: { workspace }, executor, inbox, now: () => now,
    lineFor: (row) => row.content,
  });
  t.after(() => {
    tasks.shutdown();
    inbox.stop();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const message = chatEvent({ messageId: 'om_request', createTimeMs: since, content: 'Check whether the skill is generic.' });
  store.ingest(message, null, since);
  store.ingest(chatEvent({ messageId: 'om_not_assigned', chatId: 'oc_other', createTimeMs: since }), null, since);
  const task = tasks.create({ rows: store.acceptedEvents(message.eventId, 'lark'), runtime: 'pi', title: 'Review the skill' });
  now += 30_000;
  let version = { id: message.messageId, chatId: 'oc_wrong_chat', updatedAt: now,
    text: 'Check whether the skill is generic. Also explain the score changes.' };
  let reads = 0;
  let lookupDelayMs = 0;
  const edits = new LarkTaskEdits({
    store, tasks, logger, maxEventBytes: 10_000, now: () => now,
    connectors: {
      available: () => true,
      async invoke(connector, operation, input) {
        assert.deepEqual([connector, operation, input], ['lark', 'message.versions', { message_ids: [message.messageId] }]);
        reads += 1;
        now += lookupDelayMs;
        return [version];
      },
    },
  });

  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);
  version = { ...version, chatId: message.chatId };
  await edits.check();
  const [edit] = tasks.check(task.id);
  assert.equal(edit.text, version.text);
  const updated = store.inboundBySeq(edit.seq);
  assert.equal(updated.kind, 'message.edited');
  assert.equal(updated.messageId, message.messageId);
  assert.equal(updated.replyRoute.input.message_id, message.messageId);
  assert.equal(store.decisionFor('lark', updated.eventId).outcome, 'silent');
  const [original] = store.acceptedMessageEvents(message.messageId, 'lark');
  assert.equal(original.content, message.content);
  assert.equal(store.newerAcceptedSeq(original.scope_key, original.seq), null);

  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);
  // The original window ended at 300 seconds. The first edit moved it to 330.
  // Start this lookup before the deadline and finish after it.
  now = since + 329_000;
  version = { ...version, updatedAt: since + 310_000, text: message.content };
  lookupDelayMs = 2_000;
  await edits.check();
  lookupDelayMs = 0;
  assert.deepEqual(tasks.check(task.id).map(({ text }) => text), [message.content]);

  finishTurn({ text: 'First report' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tasks.get(task.id).status, 'done');
  version = { ...version, updatedAt: ++now, text: 'One more correction to the original message.' };
  await edits.check();
  assert.equal(tasks.get(task.id).round, 2);
  assert.equal(tasks.roundOf(tasks.get(task.id)).origin_message, message.messageId);

  const latestAcceptedAt = now;
  now = latestAcceptedAt + 299_000;
  version = { ...version, updatedAt: now };
  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);

  // A newer timestamp with unchanged text did not extend the window.
  now = latestAcceptedAt + 300_001;
  version = { ...version, updatedAt: now, text: 'Outside the observation window.' };
  await edits.check();
  assert.equal(reads, 6);
  assert.deepEqual(tasks.check(task.id), []);
});
