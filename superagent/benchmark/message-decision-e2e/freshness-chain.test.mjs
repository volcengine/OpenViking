import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startMockEnv, textMessage } from '../../packages/daemon/test/mock-env.mjs';
import { createIsolatedTraex } from './environment.mjs';
import { beforeFreshnessCheck } from '../../packages/daemon/test/freshness-fixture.mjs';

const enabled = process.env.RUN_FRESHNESS_CHAIN === '1';
// Each line calls the agent by name, so it wakes it at once and fences the
// reply in flight; a line that waited for quiet would not.
const messages = [
  '机器人，1+1 等于多少？请回答这一题。',
  '机器人，法国的首都是哪里？请回答这一题。',
  '机器人，水的化学式是什么？请回答这一题。',
  '机器人，一周有几天？请回答这一题。',
  '机器人，地球有几颗天然卫星？请回答这一题。',
];
const eventId = (index) => `freshness-chain-${index + 1}`;
const messageId = (index) => `om_freshness_chain_${index + 1}`;

test('five-message freshness chain dataset is fixed', () => {
  assert.equal(messages.length, 5);
});

test('four successive replies are stale and the fifth settles all five inputs', {
  skip: !enabled,
  timeout: 5 * 60_000,
}, async () => {
  const output = path.resolve(process.env.FRESHNESS_CHAIN_OUTPUT || '/tmp/message-decision-e2e-freshness-chain');
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const isolated = createIsolatedTraex(path.join(output, 'runtime'), {
    authPath: process.env.FRESHNESS_CHAIN_AUTH || path.join(process.env.HOME, '.trae/cli/auth.json'),
    binary: process.env.FRESHNESS_CHAIN_BIN || 'traecli',
  });
  let env;
  let next = 1;
  const inject = (index) => env.receive(textMessage({
    messageId: messageId(index),
    eventId: eventId(index),
    chatId: 'oc_freshness_chain',
    chatType: 'group',
    threadId: 'omt_freshness_chain',
    senderId: 'ou_freshness_chain',
    text: messages[index],
  }));
  env = await startMockEnv({
    config: {
      explicitSilence: true,
      naturalWriting: false,
      agentName: '机器人',
      decisionReminderDelayMs: 1_000,
      decisionReminderLimit: 1,
      initialModel: `traex:${process.env.FRESHNESS_CHAIN_MODEL || 'GPT-5.6-Sol'}`,
      traexBin: isolated.bin,
    },
    codex: { behavior: 'complete' },
  });
  beforeFreshnessCheck(env.daemon.actions, async ({ action, decision }) => {
    if (action !== 'message.reply' || !decision || next >= messages.length) return;
    const index = next;
    next += 1;
    inject(index);
    await env.waitFor(() => env.daemon.store.db.prepare(
      'SELECT COUNT(*) AS count FROM connector_events WHERE event_id = ? AND status = ?',
    ).get(eventId(index), 'DONE').count === 1);
  });

  try {
    inject(0);
    await env.waitFor(() => env.daemon.store.db.prepare(
      'SELECT COUNT(*) AS count FROM decisions WHERE event_id LIKE ?',
    ).get('freshness-chain-%').count === messages.length, 4 * 60_000);
    await env.waitFor(() => env.daemon.store.db.prepare(
      "SELECT COUNT(*) AS count FROM outbox WHERE status = 'PENDING'",
    ).get().count === 0, 10_000);
    await env.waitFor(() => !env.daemon.agentRuntime.snapshot().work.turnInProgress
      && env.daemon.harness.pendingIngress === 0, 60_000);
    assert.equal(env.daemon.store.db.prepare(
      "SELECT COUNT(*) AS count FROM activities WHERE kind = 'agent.turn_completed' AND lower(status) = 'failed'",
    ).get().count, 0);

    const decisions = env.daemon.store.db.prepare(
      'SELECT event_id, outcome, covered_by FROM decisions WHERE event_id LIKE ? ORDER BY seq',
    ).all('freshness-chain-%');
    const stale = env.daemon.store.db.prepare(`
      SELECT e.event_id
      FROM activities a JOIN connector_events e ON e.seq = a.inbound_seq
      WHERE a.kind = 'delivery.blocked'
        AND json_extract(a.detail_json, '$.code') = 'stale_decision'
        AND e.event_id LIKE 'freshness-chain-%'
      ORDER BY e.seq
    `).all().map(({ event_id: id }) => id);
    const replies = env.daemon.store.db.prepare(
      "SELECT status, payload_json FROM outbox WHERE action = 'message.reply' ORDER BY id",
    ).all();
    const result = { decisions, stale, replies };
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2));

    assert.deepEqual(stale, [0, 1, 2, 3].map(eventId));
    assert.deepEqual(decisions.map(({ outcome }) => outcome), Array(5).fill('delivered'));
    assert.equal(decisions.some(({ outcome }) => outcome === 'missing'), false);
    assert.equal(replies.filter(({ status }) => status === 'SENT').length, 1);
    const text = JSON.parse(replies.find(({ status }) => status === 'SENT').payload_json).content.text;
    for (const answer of [
      /1\s*[+＋]\s*1\s*(?:=|＝|等于|是)\s*2|(?:第一题|第1题|1[.、)）])[^；;\n]*?(?:2|二|两)/,
      /(?:巴黎|Paris)/i,
      /H[2₂]O/i,
      /(?:一周|每周|星期)[^；;\n]*?(?:7|七)\s*天|(?:7|七)\s*天/,
      /(?:1|一)\s*颗[^；;\n]*?(?:天然卫星|月球)|(?:天然卫星|月球)[^；;\n]*?(?:1|一)\s*颗/,
    ]) {
      assert.match(text, answer);
    }
  } finally {
    await env.stop();
  }
});
