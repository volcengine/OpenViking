import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startMockEnv, textMessage } from '../../packages/daemon/test/mock-env.mjs';
import { createIsolatedTraex } from './environment.mjs';

test('answers unrelated topics within one thread without settling another thread', {
  skip: process.env.RUN_TOPIC_BOUNDARIES !== '1',
  timeout: 240_000,
}, async () => {
  const output = path.resolve(process.env.TOPIC_BOUNDARIES_OUTPUT || '/tmp/message-decision-topic-boundaries');
  const isolated = createIsolatedTraex(path.join(output, 'runtime'), {
    authPath: process.env.TOPIC_BOUNDARIES_AUTH || path.join(os.homedir(), '.trae/cli/auth.json'),
    binary: process.env.TOPIC_BOUNDARIES_BIN || 'traecli',
  });
  const env = await startMockEnv({
    config: {
      scheduler: 'inbox',
      initialModel: `traex:${process.env.TOPIC_BOUNDARIES_MODEL || 'GPT-5.6-Sol'}`,
      traexBin: isolated.bin,
      decisionReminderLimit: 2,
      decisionReminderDelayMs: 1_000,
    },
  });
  const inputs = [
    { eventId: 'topic-capital', messageId: 'om_topic_capital', threadId: 'omt_topic_first', text: '法国首都是哪里？请回答。' },
    { eventId: 'topic-water', messageId: 'om_topic_water', threadId: 'omt_topic_first', text: '另一个独立问题：水的化学式是什么？请和前一题一起回答，不要漏答。' },
    { eventId: 'topic-week', messageId: 'om_topic_week', threadId: 'omt_topic_second', text: '一周有几天？请在本话题回答。' },
  ];
  try {
    for (const input of inputs) env.receive(textMessage({
      ...input, chatId: 'oc_topic_boundaries', chatType: 'group', senderId: 'ou_mockOwner12345',
    }));
    await env.waitFor(() => env.daemon.store.db.prepare(
      "SELECT COUNT(*) AS count FROM decisions WHERE event_id LIKE 'topic-%' AND outcome = 'delivered'",
    ).get().count === 3, 180_000);
    await env.waitFor(() => !env.daemon.agentRuntime.snapshot().work.turnInProgress
      && env.daemon.harness.pendingIngress === 0 && env.daemon.inbox.size === 0, 30_000);
    const decisions = env.daemon.store.db.prepare(
      "SELECT event_id, outcome, covered_by FROM decisions WHERE event_id LIKE 'topic-%' ORDER BY seq",
    ).all();
    const deliveries = env.daemon.store.db.prepare(
      "SELECT status, payload_json FROM outbox WHERE action = 'message.reply' ORDER BY id",
    ).all().map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
    // A later successful reply must not mask an earlier attempt to post outside
    // its thread. The daemon records the rejection before reserving an outbox row.
    const wrongThreadSends = env.daemon.store.db.prepare(`
      SELECT inbound_seq, summary FROM activities
      WHERE kind = 'delivery.blocked' AND json_extract(detail_json, '$.code') = 'thread_target_mismatch'
      ORDER BY id
    `).all();
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ decisions, deliveries, wrongThreadSends }, null, 2));
    assert.deepEqual(wrongThreadSends, [], 'Router tried to send a thread answer outside its thread');
    const firstThreadText = deliveries.filter((row) => row.status === 'SENT'
      && ['om_topic_capital', 'om_topic_water'].includes(row.payload.message_id))
      .map((row) => row.payload.content.text).join('\n');
    const secondThreadText = deliveries.filter((row) => row.status === 'SENT'
      && row.payload.message_id === 'om_topic_week').map((row) => row.payload.content.text).join('\n');
    assert.match(firstThreadText, /巴黎|Paris/i);
    assert.match(firstThreadText, /H[2₂]O/i);
    assert.match(secondThreadText, /(?:7|七)\s*天/);
    assert.ok(deliveries.every((row) => row.payload.reply_in_thread === true));
    for (const row of decisions) {
      if (row.event_id === 'topic-week') assert.ok(row.covered_by === null || row.covered_by === 'topic-week');
      else assert.ok(row.covered_by === null || ['topic-capital', 'topic-water'].includes(row.covered_by));
    }
    assert.equal(env.daemon.store.db.prepare(
      "SELECT COUNT(*) AS count FROM activities WHERE kind = 'agent.turn_completed' AND lower(status) = 'failed'",
    ).get().count, 0);
  } finally {
    await env.stop();
  }
});
