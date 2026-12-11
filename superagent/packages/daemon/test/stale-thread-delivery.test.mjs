// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { formatInboundLine } from '../src/runtime-input.mjs';
import { Store } from '../src/store.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { beforeFreshnessCheck } from './freshness-fixture.mjs';

const router = 'runtime-thread-freshness';
const chatId = 'oc_fresh_fixture';
const threadId = 'omt_fresh_fixture';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function setup(t) {
  const store = new Store(':memory:', logger);
  store.initializeCognition('pi', router);
  const connectors = fakeConnectors();
  const service = new ActionService({ config: { channel: 'lark', scheduler: 'inbox' }, store, connectors, logger });
  t.after(async () => {
    await service.close();
    store.close();
  });
  const receive = (key, content) => store.ingest(chatEvent({
    eventId: `event-fresh-${key}`, messageId: `om_fresh_${key}`, senderId: `ou_participant_${key}`,
    chatId, threadId, chatType: 'group', content,
  })).inbound;
  const call = (tool, input) => service.call(tool, input, { authority: router });
  const outboxCount = () => store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
  return { service, store, connectors, receive, call, outboxCount };
}

for (const activeInput of ['queue-next-turn', 'steer']) {
  for (const readBy of ['message_check', 'send_message', 'reply_message']) {
    test(`${activeInput} withholds new message IDs after ${readBy} until the submitted messages reach the model`, async t => {
      const { receive, store, service, call, connectors, outboxCount } = setup(t);
      const a = receive('original', 'Confirm the old schedule.');
      const b = receive('change', 'Confirm the new schedule.');
      const c = receive('ack', 'Noted.');
      const submissions = [];
      // The runtime accepts the real inbox's submission before the model sees
      // it. A queued turn cannot steer; a steer may be consumed in parts.
      const taken = new Set([a.seq]);
      service.hasTurnInput = seq => taken.has(seq);
      let turnInProgress = true;
      const runtime = {
        snapshot: () => ({ work: { turnInProgress } }),
        submit(items, { admission }) {
          assert.equal(admission, 'enqueue');
          submissions.push(items);
          return { accepted: true };
        },
        hasTurnInput: seq => taken.has(seq),
      };
      const inbox = new MessageInbox({ db: store.db, runtime, capabilities: () => ({ agentTools: 'core', activeInput }) });
      service.attachInbox(inbox);
      t.after(() => inbox.stop());
      const expected = [b, c].map(row => ({ seq: row.seq, scopeKey: row.scopeKey, text: formatInboundLine(row) }));
      for (const item of expected) inbox.add(item, { chatId, threadId, source: 'lark', chatType: 'group' });

      const draft = { decision_id: a.eventId, markdown: 'Original draft.' };
      const attempt = () => readBy === 'reply_message'
        ? call('reply_message', { ...draft, message_id: a.messageId })
        : call('send_message', { ...draft, chat_id: chatId });
      function assertPrivate(text) {
        assert.doesNotMatch(text, /\breview_id=/);
        for (const row of [b, c]) {
          for (const field of ['eventId', 'messageId', 'content']) {
            assert.ok(!text.includes(row[field]), `a yet unread row exposed ${field}`);
          }
        }
      }
      const stillHidden = () => assert.rejects(attempt(), error => {
        assert.equal(error.code, 'stale_decision');
        assertPrivate([error.message, error.detail].join('\n'));
        return true;
      });

      if (readBy === 'message_check') {
        const result = await call('message_check', { chat_id: chatId, thread_id: threadId });
        assert.equal(result.data.delivered, 2);
        assertPrivate(result.text);
      } else {
        await stillHidden();
      }
      assert.deepEqual(submissions, [expected]);
      assert.equal(inbox.size, 0);
      await stillHidden();
      if (activeInput === 'steer') taken.add(b.seq);
      // A failed steer can notify the turn-failure hook while the original
      // turn remains active. Resetting its loop counter cannot expose C.
      service.resetLoopGuard();
      await stillHidden();

      if (activeInput === 'queue-next-turn') {
        turnInProgress = false;
        service.resetLoopGuard();
        turnInProgress = true;
        taken.add(b.seq);
        taken.add(c.seq);
      } else {
        taken.add(c.seq);
      }
      await assert.rejects(attempt(), error => {
        assert.equal(error.code, 'stale_decision');
        assert.match(error.message, /\breview_id=[\w-]+/);
        for (const row of [a, b, c]) {
          const line = error.detail.split('\n').find(text => text.endsWith(row.content));
          assert.ok(line?.includes(`message_id=${row.messageId} event=${row.eventId}`));
        }
        return true;
      });
      assert.equal(submissions.length, 1);
      assert.deepEqual(connectors.calls, []);
      assert.equal(outboxCount(), 0);
    });
  }
}

test('a reply interrupted during preparation quotes the new target before reserving a delivery', async t => {
  const { service, receive, connectors, call, outboxCount } = setup(t);
  const old = receive('original', 'Confirm the old schedule.');
  let newer;
  beforeFreshnessCheck(service, () => { newer = receive('late', 'Use the new schedule.'); });
  service.hasTurnInput = seq => seq === newer?.seq;
  await assert.rejects(call('reply_message', {
    decision_id: old.eventId, message_id: old.messageId, markdown: 'Original draft.',
  }), error => {
    assert.equal(error.code, 'stale_decision');
    assert.doesNotMatch(error.message, /\breview_id=/);
    assert.ok(error.detail.includes(`message_id=${newer.messageId} event=${newer.eventId}`));
    return true;
  });
  assert.deepEqual(connectors.calls, []);
  assert.equal(outboxCount(), 0);
});

test('a thread reply can quote an earlier message while settling just the request it answers', async t => {
  const { store, receive, connectors, call } = setup(t);
  const original = receive('original', 'Here is the registration.');
  const request = receive('request', 'Confirm the replacement schedule under the original message.');
  const ack = receive('ack', 'Noted.');
  await call('reply_message', {
    decision_id: ack.eventId, response_to_id: request.eventId,
    message_id: original.messageId, markdown: 'The replacement is confirmed.',
  });
  assert.deepEqual(connectors.calls.map(({ input }) => [input.message_id, input.reply_in_thread]),
    [[original.messageId, true]]);
  assert.deepEqual([original, request, ack].map(row => store.decisionOutcome(row.seq)), [null, 'delivered', null]);
});


test('a newer message still being prepared by ingress cannot supply sending IDs', async t => {
  const { service, receive, call, connectors } = setup(t);
  const old = receive('original', 'Confirm the old schedule.');
  const newer = receive('in_ingress', 'Use the new schedule.');
  const draft = { decision_id: old.eventId, message_id: old.messageId, markdown: 'Original draft.' };
  await assert.rejects(call('reply_message', draft), error => {
    assert.equal(error.code, 'stale_decision');
    assert.match(error.message, /Wait for the newer input/);
    assert.equal(error.detail, undefined);
    return true;
  });
  service.hasTurnInput = seq => seq === newer.seq;
  await assert.rejects(call('reply_message', draft), error => {
    assert.equal(error.code, 'stale_decision');
    assert.ok(error.detail.includes(`message_id=${newer.messageId} event=${newer.eventId}`));
    return true;
  });
  assert.deepEqual(connectors.calls, []);
});
