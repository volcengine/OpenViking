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

const router = 'runtime-input-review';
const chatId = 'oc_review_fixture';
const threadId = 'omt_review_fixture';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function setup(t, { run, pendingInput = false, replacement = 'The old schedule is cancelled. Confirm the replacement under this message.' } = {}) {
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  store.initializeCognition('pi', router);
  const connectors = fakeConnectors({ run });
  const service = new ActionService({ config: { channel: 'lark', scheduler: 'inbox' }, store, connectors, logger });
  function receive(key, content, thread = threadId) {
    return store.ingest(chatEvent({
      eventId: `event-review-${key}`, messageId: `om_review_${key}`, senderId: `ou_participant_${key}`,
      chatId, threadId: thread, chatType: 'group', content,
    })).inbound;
  }
  const a = receive('original', 'Confirm the old schedule.');
  const pending = pendingInput ? store.ingest(chatEvent({
    eventId: 'event-review-pending', messageId: 'om_review_pending', chatId, threadId, chatType: 'group',
    content: 'There is another relevant request.',
  }), null, Date.now(), { listen: 'pending' }).inbound : null;
  const b = receive('revision', replacement);
  const c = receive('acknowledgment', 'Noted.');
  const call = (tool, input, authority = router) => service.call(tool, input, { authority });
  async function receipt(authority = router) {
    let token;
    await assert.rejects(call('send_message', { chat_id: chatId, decision_id: a.eventId, markdown: 'The old schedule.' }, authority), error => {
      assert.equal(error.code, 'stale_decision');
      token = [error.message, error.detail].filter(Boolean).join('\n').match(/\breview_id=([\w-]+)/)?.[1];
      assert.ok(token, 'the receipt should identify the batch it quotes');
      return true;
    });
    return token;
  }
  const outcomes = () => [a, b, c].map(row => store.decisionOutcome(row.seq));
  const outbox = () => store.db.prepare('SELECT status, inbound_seq, attempt_count FROM outbox ORDER BY id')
    .all().map(row => [row.status, row.inbound_seq, row.attempt_count]);
  return { a, b, c, pending, service, store, connectors, receive, call, receipt, outcomes, outbox };
}

function answer(reviewId, replyUnder = 2) {
  return {
    review_id: reviewId,
    decisions: [
      { row: 1, request: 'Confirm the old schedule.', disposition: 'superseded' },
      { row: 2, request: 'Confirm the replacement.', disposition: 'reply' },
      { row: 3, request: 'Acknowledgment.', disposition: 'no_reply' },
    ],
    delivery: { for_row: 2, reply_under: replyUnder, body: 'The replacement is confirmed.' },
  };
}

for (const activeInput of ['queue-next-turn', 'steer']) {
  for (const readBy of ['message_check', 'stale send']) {
    test(`${activeInput} withholds review IDs after ${readBy} until the submitted messages reach the model`, async t => {
      const { a, b, c, store, service, call, connectors, outcomes, outbox } = setup(t);
      const submissions = [];
      // The runtime accepts the real inbox's submission before the model sees
      // it. A queued turn cannot steer; a steer may be consumed in parts.
      const taken = new Set([a.seq]);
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

      const oldSend = () => call('send_message', { chat_id: chatId, decision_id: a.eventId, markdown: 'Original draft.' });
      function assertPrivate(text) {
        for (const row of [b, c]) {
          for (const field of ['eventId', 'messageId', 'content']) {
            assert.ok(!text.includes(row[field]), `a yet unread row exposed ${field}`);
          }
        }
        assert.doesNotMatch(text, /review_id=/);
      }
      const stillHidden = () => assert.rejects(oldSend(), error => {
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
      } else {
        taken.add(c.seq);
      }
      await assert.rejects(oldSend(), error => {
        assert.equal(error.code, 'stale_decision');
        assert.match(error.message, /review_id=[\w-]+/);
        for (const row of [a, b, c]) {
          for (const field of [row.eventId, row.messageId, row.content]) assert.ok(error.detail.includes(field));
        }
        return true;
      });
      assert.equal(submissions.length, 1);
      assert.deepEqual(connectors.calls, []);
      assert.deepEqual(outcomes(), [null, null, null]);
      assert.deepEqual(outbox(), []);
    });
  }
}

test('an answer can quote a different message while only its requesting input is marked answered', async t => {
  const { a, b, c, call, receipt, connectors, outcomes, outbox, store } = setup(t, {
    replacement: 'Confirm the new schedule under the original question.',
  });
  await call('review_new_inputs', answer(await receipt(), 1));
  assert.deepEqual(connectors.calls.map(({ action, input }) => [action, input.message_id, input.reply_in_thread]),
    [['message.reply', a.messageId, true]]);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.equal(store.decisionFor('lark', b.eventId).covered_by, c.eventId);
  assert.deepEqual(outcomes(), ['silent', 'delivered', 'silent']);
});

test('a review can defer an input without authorizing a separate group post', async t => {
  const { b, call, receipt, connectors, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  plan.decisions[0].disposition = 'defer';
  const post = structuredClone(plan);
  post.decisions[1].disposition = 'post';
  delete post.delivery.reply_under;
  await assert.rejects(call('review_new_inputs', post), { code: 'invalid_input' });
  assert.deepEqual(outbox(), []);
  assert.deepEqual(outcomes(), [null, null, null]);
  await call('review_new_inputs', plan);
  assert.deepEqual(connectors.calls.map(({ action, input }) => [action, input.message_id]),
    [['message.reply', b.messageId]]);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), [null, 'delivered', 'silent']);
});

test('invalid or incomplete decisions have no effect and the same receipt remains usable', async t => {
  const { call, receipt, connectors, outcomes, outbox } = setup(t);
  const valid = answer(await receipt());
  const invalidPlans = [
    { ...valid, decisions: valid.decisions.slice(0, 2) },
    { ...valid, decisions: [valid.decisions[0], valid.decisions[1], valid.decisions[1]] },
    { ...valid, delivery: { ...valid.delivery, for_row: 3 } },
    { ...valid, delivery: { ...valid.delivery, reply_under: 4 } },
    { review_id: valid.review_id, decisions: valid.decisions },
  ];
  for (const invalid of invalidPlans) {
    await assert.rejects(call('review_new_inputs', invalid), { code: /^invalid_(input|review)$/ });
    assert.deepEqual(outcomes(), [null, null, null]);
    assert.deepEqual(outbox(), []);
  }
  const quiet = {
    review_id: valid.review_id,
    decisions: valid.decisions.map(decision => ({
      ...decision, disposition: decision.row === 1 ? 'withdrawn' : 'no_reply',
    })),
  };
  await call('review_new_inputs', quiet);
  assert.deepEqual(outcomes(), ['silent', 'silent', 'silent']);
  assert.deepEqual(connectors.calls, []);
});

test('the batch cannot be used by a replacement Router authority', async t => {
  const { call, receipt, store, connectors, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  const replacement = 'replacement-runtime';
  store.bumpCognitionEpoch('pi', replacement);
  await assert.rejects(call('review_new_inputs', plan, router), { code: 'authority_revoked' });
  await assert.rejects(call('review_new_inputs', plan, replacement), { code: 'unknown_review' });
  assert.deepEqual(connectors.calls, []);
  assert.deepEqual(outcomes(), [null, null, null]);
  assert.deepEqual(outbox(), []);
});

for (const scenario of ['long input', 'too many inputs', 'two versions of one message', 'unreplyable input']) {
  test(`a batch containing ${scenario} falls back to ordinary tools`, async t => {
    const fixture = setup(t, scenario === 'long input' ? { replacement: 'paragraph '.repeat(220) } : {});
    const { a, b, call, store, receive, connectors, outcomes, outbox } = fixture;
    if (scenario === 'too many inputs') {
      for (let i = 0; i < 5; i++) receive(`line_${i}`, `New request ${i}`);
    }
    if (scenario === 'two versions of one message' || scenario === 'unreplyable input') {
      store.ingest(chatEvent({
        chatId, threadId, chatType: 'group', eventId: 'event-revision',
        ...(scenario === 'unreplyable input'
          ? { messageId: 'om_no_route', replyRoute: null }
          : { messageId: b.messageId, kind: 'message.edited', content: 'Withdraw the revision.' }),
      }));
    }
    await assert.rejects(call('send_message', { chat_id: chatId, decision_id: a.eventId, markdown: 'Old answer.' }), error => {
      assert.equal(error.code, 'stale_decision');
      assert.doesNotMatch([error.message, error.detail].join('\n'), /\breview_id=/);
      return true;
    });
    assert.deepEqual(connectors.calls, []);
    assert.deepEqual(outcomes(), [null, null, null]);
    assert.deepEqual(outbox(), []);
  });
}

test('a newer input in the same thread invalidates every action in a review', async t => {
  const { call, receipt, receive, connectors, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  receive('cancel', 'Hold the new schedule too.');
  await assert.rejects(call('review_new_inputs', plan), { code: 'stale_review' });
  assert.deepEqual(connectors.calls, []);
  assert.deepEqual(outcomes(), [null, null, null]);
  assert.deepEqual(outbox(), []);
});

test('releasing an earlier input invalidates the review even when the newest event stays the same', async t => {
  const { a, c, pending, call, receipt, store, connectors, outcomes, outbox } = setup(t, { pendingInput: true });
  const plan = answer(await receipt());
  store.setListen([pending.seq], null);
  assert.equal(store.newerAcceptedSeq(a.scopeKey, a.seq), c.seq);
  await assert.rejects(call('review_new_inputs', plan), { code: 'stale_review' });
  assert.deepEqual(connectors.calls, []);
  assert.deepEqual(outcomes(), [null, null, null]);
  assert.deepEqual(outbox(), []);
});

test('a newer input in a sibling thread does not change the batch or get settled by it', async t => {
  const { b, call, receipt, receive, store, outbox, outcomes } = setup(t);
  const plan = answer(await receipt());
  const sibling = receive('sibling', 'A separate question.', 'omt_sibling_fixture');
  await call('review_new_inputs', plan);
  assert.equal(store.decisionOutcome(sibling.seq), null);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), ['silent', 'delivered', 'silent']);
});

test('freshness is checked again between content preparation and the final outbox reservation', async t => {
  const { call, receipt, receive, connectors, service, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  beforeFreshnessCheck(service, () => receive('late_cancel', 'Stop before you send that.'));
  await assert.rejects(call('review_new_inputs', plan));
  assert.deepEqual(connectors.calls, []);
  assert.deepEqual(outcomes(), [null, null, null]);
  assert.deepEqual(outbox(), []);
});

test('concurrent copies of a review and a replay after completion deliver once; a conflicting edit cannot send', async t => {
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const { b, call, receipt, connectors, outcomes, outbox } = setup(t, { run: async () => {
    started.resolve();
    await complete.promise;
    return { message_id: 'om_review_sent' };
  } });
  const plan = answer(await receipt());
  const first = call('review_new_inputs', plan);
  await Promise.race([started.promise, first.then(() => assert.fail('expected a connector call'))]);
  const same = call('review_new_inputs', structuredClone(plan));
  const changed = { ...plan, delivery: { ...plan.delivery, body: 'Another answer.' } };
  const conflict = assert.rejects(call('review_new_inputs', changed), { code: 'review_conflict' });
  complete.resolve();
  await Promise.all([first, same, conflict]);
  await call('review_new_inputs', plan);
  await assert.rejects(call('review_new_inputs', changed), { code: 'review_conflict' });
  assert.equal(connectors.calls.length, 1);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), ['silent', 'delivered', 'silent']);
});

test('a reply already delivered through the ordinary tool cannot be sent again through a review', async t => {
  const { b, c, call, receipt, connectors, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  await call('reply_message', { decision_id: c.eventId, message_id: b.messageId, markdown: 'Already confirmed.' });
  await assert.rejects(call('review_new_inputs', plan), { code: 'review_already_settled' });
  assert.equal(connectors.calls.length, 1);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), [null, 'delivered', null]);
});

test('a temporary failure before reservation leaves no settled lines and permits an identical retry', async t => {
  const { b, call, receipt, connectors, outcomes, outbox } = setup(t);
  const plan = answer(await receipt());
  connectors.available = () => false;
  await assert.rejects(call('review_new_inputs', plan), { code: 'connector_unavailable' });
  assert.deepEqual(connectors.calls, []);
  assert.deepEqual(outbox(), []);
  assert.deepEqual(outcomes(), [null, null, null]);
  connectors.available = () => true;
  await call('review_new_inputs', plan);
  assert.equal(connectors.calls.length, 1);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), ['silent', 'delivered', 'silent']);
});

test('an ambiguous connector result cannot send the same reviewed reply again', async t => {
  const { b, call, receipt, connectors, outbox } = setup(t, { run: async () => { throw new Error('Receipt lost after send'); } });
  const plan = answer(await receipt());
  await assert.rejects(call('review_new_inputs', plan));
  assert.deepEqual(outbox(), [['UNCERTAIN', b.seq, 1]]);
  await assert.rejects(call('review_new_inputs', plan), { code: 'review_already_settled' });
  assert.equal(connectors.calls.length, 1);
  assert.deepEqual(outbox(), [['UNCERTAIN', b.seq, 1]]);
});

test('a newer input arriving after reservation does not erase the sent reply or settle the remaining inputs', async t => {
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const { b, call, receipt, receive, connectors, outcomes, outbox } = setup(t, { run: async () => {
    started.resolve();
    await complete.promise;
    return { message_id: 'om_sent_before_revision' };
  } });
  const plan = answer(await receipt());
  const sending = call('review_new_inputs', plan);
  await Promise.race([started.promise, sending.then(() => assert.fail('expected a connector call'))]);
  receive('after_dispatch', 'I have another update.');
  complete.resolve();
  const results = await Promise.all([sending, call('review_new_inputs', plan)]);
  assert.ok(results.every(result => result.data.partial));
  assert.equal(connectors.calls.length, 1);
  assert.deepEqual(outbox(), [['SENT', b.seq, 1]]);
  assert.deepEqual(outcomes(), [null, 'delivered', null]);
});
