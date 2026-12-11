// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startMockEnv, textMessage } from './mock-env.mjs';

// The fake codex's 'inbox' behavior: a turn whose input says LONG stays open,
// an inbox notice makes it call message_check, and the line that follows gets
// one reply that ends the turn.
describe('inbox scheduler end to end', () => {
  it('holds an input that arrives mid-turn, notices it without its text, and delivers it on message_check', async () => {
    const env = await startMockEnv({ codex: { behavior: 'inbox' }, config: { scheduler: 'inbox' } });
    try {
      env.receive(textMessage({ messageId: 'om-long', text: 'LONG task for the owner', chatId: 'oc-a' }));
      await env.waitForCodexInput(/om-long/);
      env.receive(textMessage({ messageId: 'om-quick', text: 'a quick question', chatId: 'oc-b', senderId: 'ou-other' }));
      await env.waitForReply(/mock reply/, 15_000);

      const input = env.codexInput();
      const steers = input.filter((entry) => entry.method === 'turn/steer');
      // The long task itself is never answered, so a reminder for it may follow.
      assert.equal(input.filter((entry) => entry.method === 'turn/start' && !/undecided=1/.test(entry.text)).length, 1, 'no second turn');
      assert.match(steers[0].text, /^\[daemon inbox\] waiting=1 chats=1; new since the last notice:\n- chat=oc-b source=lark type=p2p waiting=1/);
      assert.doesNotMatch(steers[0].text, /quick question|om-quick/);
      assert.match(input.find((entry) => entry.method === 'tool-result').text, /^Delivered 1 waiting input\(s\), oldest first\. They follow as your next input/);
      assert.match(steers[1].text, /message_id=om-quick .*a quick question/);
      assert.equal(env.activities('inbox.notified').length, 1);
      const delivered = env.activities('inbox.delivered').map((row) => row.metadata);
      assert.deepEqual(delivered.slice(0, 2).map((row) => row.reason), ['wake', 'check']);
      // The deliberately unanswered LONG input can be nudged before a slow
      // connector's reply reaches this assertion. That is allowed above; it
      // must never deliver the quick input a second time.
      const [longInput, quickInput] = delivered;
      assert.equal(delivered.filter((row) => row.inboundSeqs.includes(quickInput.inboundSeqs[0])).length, 1);
      for (const reminder of delivered.slice(2)) {
        assert.equal(reminder.reason, 'wake');
        assert.deepEqual(reminder.inboundSeqs, longInput.inboundSeqs);
      }
      const waiting = env.daemon.store.db.prepare('SELECT item_json FROM inbox_pending').all();
      assert.deepEqual(waiting.filter((row) => !/undecided=1/.test(row.item_json)), []);
    } finally {
      await env.stop();
    }
  });

  it('ends a loop of empty checks so an input waiting in another chat gets its own turn', async (t) => {
    const env = await startMockEnv({ codex: { behavior: 'inbox-loop' }, config: { scheduler: 'inbox' } });
    t.after(() => env.stop());
    const { actions, store } = env.daemon;
    const caller = { authority: store.getCognitionState().authorityToken };
    const busyChat = 'oc_busyChat12345';
    env.receive(textMessage({ messageId: 'om-long', text: 'LONG task', chatId: busyChat }));
    await env.waitForCodexInput(/message_id=om-long/);
    await actions.call('stay_silent', { decision_id: 'evt-om-long' }, caller);

    env.receive(textMessage({ messageId: 'om-waiting', text: 'a quick question', chatId: 'oc-waiting' }));
    await env.waitFor(() => store.db.prepare('SELECT COUNT(*) AS count FROM inbox_pending').get().count === 1);
    for (let i = 0; i < 3; i++) {
      const result = await actions.call('message_check', { chat_id: busyChat }, caller);
      assert.deepEqual(result.data, { delivered: 0, waiting: 1 });
    }

    await env.waitForReply(/mock reply/);
    const turns = env.codexInput().filter(({ method }) => method === 'turn/start');
    assert.equal(turns.length, 2);
    assert.match(turns[1].text, /daemon stopped your previous turn: it called message_check 3 times/);
    assert.match(turns[1].text, /message_id=om-waiting/);
    assert.equal(env.activities('agent.loop_stopped').length, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM inbox_pending').get().count, 0);
  });

  it('legacy steers the same input into the running turn at once, and has no inbox', async () => {
    const env = await startMockEnv({ codex: { behavior: 'inbox' } });
    try {
      env.receive(textMessage({ messageId: 'om-long', text: 'LONG task for the owner', chatId: 'oc-a' }));
      await env.waitForCodexInput(/om-long/);
      env.receive(textMessage({ messageId: 'om-quick', text: 'a quick question', chatId: 'oc-b', senderId: 'ou-other' }));
      await env.waitForReply(/mock reply/, 15_000);
      const steers = env.codexInput().filter((entry) => entry.method === 'turn/steer');
      assert.equal(steers.length, 1);
      assert.match(steers[0].text, /message_id=om-quick .*a quick question/);
      assert.equal(env.daemon.store.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'inbox_pending'").get().n, 0);
      assert.ok(!env.daemon.actions.tools().some((tool) => tool.name === 'message_check'));
    } finally {
      await env.stop();
    }
  });
});
