import './helpers/arco-node.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readVikingBotOpenAIChatCompletionsEvents as readChat } from '@openviking/react/modules/console';
import {
  accumulateParts,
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
