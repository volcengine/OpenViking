import './helpers/arco-node.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readVikingBotAnthropicMessagesEvents as readAnthropic,
  readVikingBotOpenAIChatCompletionsEvents as readChat,
  readVikingBotOpenAIResponsesEvents as readResponses,
} from '@openviking/react/modules/console';
import { mountConversation } from './helpers/console-conversation.mjs';
import {
  an,
  anDelta,
  anStart,
  anStop,
  cc,
  collectEvents,
  expectAbortSilent,
  hangingIterable,
  hangingStream,
  jsonFrames,
  res,
  rs,
  rsCall,
  sseResponse,
} from './helpers/protocol-stream-fixtures.mjs';

const ADAPTERS = [
  [
    'responses',
    readResponses,
    rs('response.output_text.delta', { delta: 'a' }),
  ],
  ['anthropic', readAnthropic, anDelta(0, 'text_delta', { text: 'a' }).data],
  ['chat-completions', readChat, cc({ content: 'a' })],
];

for (const [name, readEvents, partial] of ADAPTERS) {
  test(`${name}: HTTP errors, content-type, body, JSON and EOF`, async () => {
    const e502 = res('{"error":{"message":"bad gw"}}', 502, 'application/json');
    await assert.rejects(collectEvents(readEvents(e502)), /bad gw/i);
    const json = res('{"message":"plain json"}', 200, 'application/json');
    await assert.rejects(collectEvents(readEvents(json)), /plain json/i);
    await assert.rejects(collectEvents(readEvents(res(null))), /body|empty/i);
    await assert.rejects(
      collectEvents(readEvents(sseResponse(['{bad']))),
      /Invalid .* stream event/i,
    );
    const cut = await collectEvents(readEvents(sseResponse([partial])));
    assert.equal(
      cut.some((e) => e.type === 'complete'),
      false,
    );
    assert.equal(
      cut.some((e) => e.type === 'interrupted'),
      false,
    );
  });

  test(`${name}: abort signal exits silently and releases stream`, async () => {
    const pre = new AbortController();
    pre.abort();
    const s = pre.signal;
    assert.deepEqual(
      await collectEvents(readEvents(jsonFrames([partial]), { signal: s })),
      [],
    );
    let c1 = false;
    await expectAbortSilent(readEvents, () =>
      res(hangingStream(() => (c1 = true))),
    );
    assert.equal(c1, true);
    let c2 = false;
    await expectAbortSilent(readEvents, () => hangingStream(() => (c2 = true)));
    assert.equal(c2, true);
    let c3 = false;
    await expectAbortSilent(readEvents, () =>
      hangingIterable(() => (c3 = true)),
    );
    assert.equal(c3, true);
  });
}

test('Console integrates standard adapters and reports BOT_STREAM_TRUNCATED', async (t) => {
  let turn = 0;
  const saved = [];
  const { find, submit } = await mountConversation(
    t,
    {
      createSession: async () => ({ id: 'std-session', title: 'std' }),
      saveMessage: async (_id, m) => saved.push(m),
      async *stream(_input, signal) {
        turn += 1;
        if (turn === 1) {
          yield* readResponses(
            sseResponse([
              rsCall(false, 0, 'fc_1', 'call_1', 'function_call', 'lookup'),
              rsCall(true, 0, 'fc_1', 'call_1', 'function_call', 'lookup', {
                arguments: '{"q":"docs"}',
              }),
              rs('response.output_text.delta', {
                item_id: 'm1',
                output_index: 1,
                content_index: 0,
                delta: 'responses-ok',
              }),
              rs('response.completed', { response: { status: 'completed' } }),
            ]),
            { signal },
          );
          return;
        }
        if (turn === 2) {
          yield* readAnthropic(
            sseResponse([
              an('message_start', {
                message: { id: 'msg_c2', role: 'assistant' },
              }),
              anStart(0, 'tool_use', { id: 'tu_c2', name: 'read', input: {} }),
              anStop(0),
              anStart(1, 'text', { text: '' }),
              anDelta(1, 'text_delta', { text: 'anthropic-ok' }),
              an('message_stop', {}),
            ]),
            { signal },
          );
          return;
        }
        yield* readChat(sseResponse([cc({ content: 'partial-only' })]), {
          signal,
        });
      },
    },
    'send-std',
  );
  await submit('turn-1');
  const log = await find('[role="log"]', 'responses-ok');
  assert.ok(log.querySelector('.ov-viking-bot__activity'));
  const m1 = saved.find((m) => m.role === 'assistant');
  assert.equal(m1?.parts.find((p) => p.type === 'tool')?.status, 'completed');
  assert.equal(m1?.parts.find((p) => p.type === 'text')?.text, 'responses-ok');
  await submit('turn-2');
  await find('[role="log"]', 'anthropic-ok');
  const m2 = saved.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(m2?.parts.find((p) => p.type === 'tool')?.status, 'completed');
  assert.equal(m2?.parts.find((p) => p.type === 'text')?.text, 'anthropic-ok');
  await submit('turn-3');
  await find('[role="log"]', 'VikingBot stream ended before a terminal event');
});

for (const status of [400, 200]) {
  test(`aborting a stalled ${status} application/json body cancels the underlying stream`, async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"error":{"message":"partial'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const resp = res(body, status, 'application/json');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    assert.deepEqual(
      await collectEvents(readResponses(resp, { signal: ac.signal })),
      [],
    );
    assert.equal(cancelled, true);
  });
}
