import './helpers/arco-node.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readVikingBotAnthropicMessagesEvents as readAnthropic,
  readVikingBotOpenAIResponsesEvents as readResponses,
} from '@openviking/react/modules/console';
import {
  an,
  anDelta,
  anStart,
  anStop,
  collectEvents,
  hasTool,
  rs,
  rsCall,
  rsDone,
  sseResponse,
  sseStream,
} from './helpers/protocol-stream-fixtures.mjs';

test('responses: inline output, incomplete vs cancelled and failed errors', async () => {
  const maxOut = await collectEvents(
    readResponses(
      sseResponse([
        rsCall(false, 0, 'fc_a', 'c_a', 'function_call', 'ping'),
        rsDone(1, undefined, 'function_call_output', {
          call_id: 'c_a',
          output: 'pong',
        }),
        rs('response.incomplete', {
          response: { incomplete_details: { reason: 'max_output_tokens' } },
        }),
      ]),
    ),
  );
  assert.equal(
    maxOut.some(
      (e) => e.type === 'tool-result' && e.id === 'c_a' && e.output === 'pong',
    ),
    true,
  );
  assert.deepEqual(maxOut.at(-1), { type: 'complete' });
  const cancel = await collectEvents(
    readResponses(
      sseResponse([
        rsCall(false, 0, 'fc_b', 'c_b', 'function_call', 'wait'),
        rs('response.incomplete', {
          response: { incomplete_details: { reason: 'cancelled' } },
        }),
      ]),
    ),
  );
  assert.deepEqual(cancel.at(-1), { type: 'interrupted' });
  await assert.rejects(
    collectEvents(
      readResponses(
        sseResponse([
          rs('response.failed', {
            response: { error: { code: 'rate_limit', message: 'too fast' } },
          }),
        ]),
      ),
    ),
    /too fast/,
  );
});

test('anthropic: thinking, redacted, tool_use edge cases and tool_result', async () => {
  const frames = [
    an('ping', {}),
    an('message_start', { message: { id: 'msg_a1', role: 'assistant' } }),
    anStart(0, 'thinking', { thinking: '' }),
    anDelta(0, 'thinking_delta', { thinking: 'reason-1' }),
    anDelta(0, 'signature_delta', { signature: 'sig-xyz' }),
    anStop(0),
    anStart(1, 'redacted_thinking', { data: 'cipher-secret' }),
    anStop(1),
    anStart(2, 'tool_use', { id: 'tu_1', name: 'search', input: {} }),
    anDelta(2, 'input_json_delta', { partial_json: '' }),
    anDelta(2, 'input_json_delta', { partial_json: '{"q":"ov"}' }),
    anStop(2),
    anStart(3, 'tool_use', { id: 'tu_empty', name: 'now', input: {} }),
    anStop(3),
    anStart(4, 'mcp_tool_use', {
      id: 'tu_mcp',
      name: 'lookup',
      server_name: 'docs',
      input: { k: 1 },
    }),
    anStop(4),
    anStart(5, 'mcp_tool_result', {
      tool_use_id: 'tu_mcp',
      is_error: false,
      content: [
        { type: 'text', text: 'part1' },
        { type: 'text', text: '-part2' },
      ],
    }),
    anStart(6, 'web_search_tool_result', {
      tool_use_id: 'tu_1',
      is_error: true,
      content: [{ type: 'web_search_result', title: 'Hit' }],
    }),
    anStart(7, 'text', { text: '' }),
    anDelta(7, 'text_delta', { text: 'final' }),
    anDelta(7, 'citations_delta', { citation: { type: 'char' } }),
    anDelta(7, 'future_delta', { foo: 1 }),
    anStop(7),
    an('message_delta', { delta: { stop_reason: 'end_turn' } }),
    an('message_stop', {}),
    '[DONE]',
  ];
  const ev = await collectEvents(readAnthropic(sseStream(frames)));
  assert.equal(
    ev.some(
      (e) =>
        e.type === 'reasoning' &&
        e.id === 'msg_a1:thinking:0' &&
        e.text === 'reason-1',
    ),
    true,
  );
  assert.equal(JSON.stringify(ev).includes('cipher-secret'), false);
  assert.equal(JSON.stringify(ev).includes('sig-xyz'), false);
  assert.equal(
    ev.some((e) => e.type === 'tool' && e.part.input?.raw === ''),
    false,
  );
  assert.equal(
    hasTool(ev, 'tu_empty', 'completed', (p) => p.input?.raw === undefined),
    true,
  );
  assert.equal(
    hasTool(ev, 'tu_mcp', 'completed', (p) => p.server === 'docs'),
    true,
  );
  assert.equal(
    ev.some(
      (e) =>
        e.type === 'tool-result' &&
        e.id === 'tu_mcp' &&
        e.output === 'part1\n-part2' &&
        !e.isError,
    ),
    true,
  );
  assert.equal(
    ev.some(
      (e) =>
        e.type === 'tool-result' &&
        e.id === 'tu_1' &&
        e.isError &&
        e.output.includes('web_search_result'),
    ),
    true,
  );
  assert.deepEqual(
    ev.filter((e) => e.type === 'text'),
    [{ type: 'text', text: 'final', delta: true }],
  );
  assert.deepEqual(
    ev.filter((e) => e.type === 'complete'),
    [{ type: 'complete' }],
  );
  assert.deepEqual(
    await collectEvents(readAnthropic(sseResponse(['[DONE]']))),
    [{ type: 'complete' }],
  );
  await assert.rejects(
    collectEvents(
      readAnthropic(
        sseResponse([
          an('error', { error: { type: 'overloaded_error', message: 'busy' } }),
        ]),
      ),
    ),
    /busy/,
  );
});
