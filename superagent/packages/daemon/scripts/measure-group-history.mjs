// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Replay deterministic synthetic traffic through Harness and SQLite, without a
// provider or credentials. Emit the exact text of each inbox item as JSONL so
// callers can tokenize it with their own encoding. Run the same script on both
// revisions. No system prompt, tool definitions, cached tokens or model output.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { Harness } from '../src/harness.mjs';
import { getRuntimeDefinition } from '../src/runtime-catalog.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from '../test/event-fixture.mjs';

const messages = [
  '这次发布计划几点开始？我需要提前通知值班同学。',
  '先在测试环境跑一轮回归，重点看看消息有没有重复投递。',
  '刚才的超时还能复现吗？麻烦把对应的日志也贴一下。',
  '重试后已经成功了，下一步确认一下监控数据。',
  '可以，等检查完成后再同步到项目群。',
];
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

async function replay(scenario, { runtime = 'codex', groups = 1, held = 0, replies, thread, compact } = {}) {
  let now = Date.UTC(2026, 11, 1, 9);
  const clock = mock.method(Date, 'now', () => now);
  const store = new Store(':memory:', logger);
  const items = [];
  const harness = new Harness({
    store, logger, config: { maxEventBytes: 100_000, maxEventAgeMs: 60_000, ignoredSenderIds: new Set() },
    runtime: { capabilities: getRuntimeDefinition(runtime).capabilities },
    inbox: { usable: () => true, add: ({ text }) => items.push(text), stop() {} },
    recordActivity() {},
  });
  const say = async (chatId, messageId, content, contextOnly = false, topic = {}) => {
    now += 1000;
    const event = chatEvent({ chatType: 'group', chatId, messageId, content, createTimeMs: now, ...topic });
    if (contextOnly) store.ingest(event, null, now, { listen: 'held' });
    else {
      harness.handleConnectorEvent(event.envelope);
      await harness.ingressBarrier;
    }
  };
  try {
    if (thread) await say('oc_0', 'om_root', '周五发布计划', true);
    for (let i = 0; i < 100; i += 1) {
      const chatId = 'oc_' + (i % groups);
      if (compact && i && i % 20 === 0) harness.contextPadding?.reset();
      for (let j = 0; j < held; j += 1) {
        await say(chatId, 'om_h' + i + '_' + j, messages[(i + j + 1) % messages.length], true);
      }
      await say(chatId, 'om_' + i, messages[i % messages.length], false,
        thread ? { threadId: 'omt_release', threadRootId: 'om_root' } : {});
      if (replies) store.reserveOutbox({
        connector: 'lark', action: 'message.send', idempotencyKey: 'reply-' + i, payload: {},
        caller: 'agent', chatId, summary: '我会检查发布记录和监控数据，稍后同步结果。',
      });
    }
    assert.equal(items.length, 100);
    for (const text of items) console.log(JSON.stringify({ scenario, text }));
  } finally {
    harness.stop();
    store.close();
    clock.mock.restore();
  }
}

await replay('continuous');
await replay('fallback', { runtime: 'opencode' });
await replay('with-replies', { replies: true });
await replay('alternating', { groups: 2 });
await replay('thread', { thread: true });
await replay('compact', { compact: true });
await replay('held-1', { held: 1 });
await replay('held-8', { held: 8 });
