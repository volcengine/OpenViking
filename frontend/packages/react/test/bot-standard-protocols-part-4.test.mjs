import './helpers/arco-node.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readVikingBotAnthropicMessagesEvents as readAnthropic,
  readVikingBotOpenAIChatCompletionsEvents as readChat,
} from '@openviking/react/modules/console';
import {
  accumulateParts,
  an,
  anStart,
  anStop,
  cc,
  ccTool,
  collectEvents,
  hasTool,
  sseResponse,
  sseStream,
  textOf,
} from './helpers/protocol-stream-fixtures.mjs';

test('chat-completions: reasoning segments, tools, same-chunk finish and usage', async () => {
  const frames = [
    cc({ reasoning_content: 'r1' }),
    cc({ content: '', refusal: null }),
    cc({ content: 'mid-' }),
    cc({ reasoning: 'r2' }),
    cc({
      tool_calls: [
        ccTool(undefined, 'tc_a', '', '{"x":'),
        ccTool(undefined, 'tc_b', 'calc', '{"y":2}'),
      ],
    }),
    cc({ tool_calls: [ccTool(undefined, 'tc_a', 'find', '1}')] }),
    cc({ tool_calls: [ccTool(2, 'tc_c', 'one', '{"a":1}')] }),
    cc({ tool_calls: [ccTool(2, 'tc_d', 'two', '{"b":')] }),
    cc(
      {
        tool_calls: [ccTool(2, undefined, undefined, '2}')],
        content: [{ type: 'text', text: 'end' }],
        refusal: '!',
      },
      'tool_calls',
    ),
    { choices: [] },
    '[DONE]',
  ];
  const ev = await collectEvents(readChat(sseStream(frames)));
  const rIds = ev.filter((e) => e.type === 'reasoning').map((e) => e.id);
  assert.equal(rIds.length, 2);
  assert.notEqual(rIds[0], rIds[1]);
  assert.equal(textOf(ev), 'mid-end!');
  assert.equal(
    hasTool(
      ev,
      'tc_a',
      'completed',
      (p) => p.name === 'find' && p.input?.x === 1,
    ),
    true,
  );
  assert.equal(
    hasTool(ev, 'tc_b', 'completed', (p) => p.input?.y === 2),
    true,
  );
  assert.equal(hasTool(ev, 'tc_c', 'completed'), true);
  assert.equal(
    hasTool(ev, 'tc_d', 'completed', (p) => p.input?.b === 2),
    true,
  );
  assert.deepEqual(
    ev.filter((e) => e.type === 'complete'),
    [{ type: 'complete' }],
  );
  const parts = await accumulateParts(ev);
  if (parts) {
    const r = parts.filter((p) => p.type === 'reasoning');
    assert.equal(r.length, 2);
    assert.notEqual(r[0].groupId, r[1].groupId);
  }
  const legacy = await collectEvents(
    readChat(
      sseResponse([
        cc(
          {
            thinking: 't',
            function_call: { name: 'legacy', arguments: '{"k":9}' },
          },
          'function_call',
        ),
      ]),
    ),
  );
  assert.equal(
    legacy.some(
      (e) =>
        e.type === 'tool' &&
        e.part.name === 'legacy' &&
        e.part.status === 'completed' &&
        e.part.input?.k === 9,
    ),
    true,
  );
  assert.deepEqual(legacy.at(-1), { type: 'complete' });
  await assert.rejects(
    collectEvents(readChat(sseResponse([cc({}, 'error')]))),
    /error/i,
  );
  await assert.rejects(
    collectEvents(
      readChat(sseResponse([{ error: { message: 'upstream fail' } }])),
    ),
    /upstream fail/,
  );
});

test('chat-completions: abort between same-frame reasoning and content stops immediately', async () => {
  const ac = new AbortController();
  const iter = readChat(
    sseStream([
      cc({ reasoning_content: 'think-1', content: 'hidden-answer' }),
      cc({ content: 'next-frame' }, 'stop'),
    ]),
    { signal: ac.signal },
  );
  const first = await iter.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.type, 'reasoning');
  ac.abort();
  const second = await iter.next();
  assert.deepEqual(second, { value: undefined, done: true });
});

test('async iterable abort while paused at yield avoids extra next() and duplicate return()', async () => {
  let nextCount = 0;
  let returnCount = 0;
  const frames = [
    { data: JSON.stringify(cc({ content: 'first' })) },
    { data: JSON.stringify(cc({ content: 'second' }, 'stop')) },
  ];
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          nextCount += 1;
          const value = frames[nextCount - 1];
          return value
            ? { value, done: false }
            : { value: undefined, done: true };
        },
        async return() {
          returnCount += 1;
          return { value: undefined, done: true };
        },
      };
    },
  };
  const ac = new AbortController();
  const iter = readChat(source, { signal: ac.signal });
  const first = await iter.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.type, 'text');
  assert.equal(nextCount, 1);
  ac.abort();
  const second = await iter.next();
  assert.deepEqual(second, { value: undefined, done: true });
  assert.equal(nextCount, 1);
  assert.equal(returnCount, 1);
});

test('anthropic: web_search_tool_result_error without is_error marks tool error', async () => {
  const frames = [
    anStart(0, 'server_tool_use', {
      id: 'srvtoolu_limit',
      name: 'web_search',
      input: { query: 'ov' },
    }),
    anStop(0),
    anStart(1, 'web_search_tool_result', {
      tool_use_id: 'srvtoolu_limit',
      content: {
        type: 'web_search_tool_result_error',
        error_code: 'max_uses_exceeded',
      },
    }),
    an('message_stop', {}),
  ];
  const ev = await collectEvents(readAnthropic(sseStream(frames)));
  const result = ev.find(
    (e) => e.type === 'tool-result' && e.id === 'srvtoolu_limit',
  );
  assert.equal(result?.isError, true);
  assert.match(result?.output ?? '', /max_uses_exceeded/);
  const parts = await accumulateParts(ev);
  assert.ok(parts);
  assert.equal(
    parts.find((p) => p.type === 'tool' && p.id === 'srvtoolu_limit')?.status,
    'error',
  );
});
