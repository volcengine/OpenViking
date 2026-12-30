import './helpers/arco-node.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readVikingBotOpenAIResponsesEvents as readResponses } from '@openviking/react/modules/console';
import {
  accumulateParts,
  collectEvents,
  hasTool,
  rs,
  rsAdd,
  rsArg,
  rsCall,
  rsPart,
  sseStream,
  textOf,
} from './helpers/protocol-stream-fixtures.mjs';

test('responses: text/refusal dedupe, reasoning arrays and tool mapping', async () => {
  const rs0 = {
    summary: [{ text: 'plan' }],
    content: [{ text: 'step1' }],
    encrypted_content: 'secret',
  };
  const frames = [
    rsAdd(0, 'rs_0', 'reasoning', rs0),
    rsAdd(1, 'rs_1', 'reasoning', { summary: [], content: [] }),
    rsPart(
      'reasoning_summary_text.delta',
      'rs_1',
      1,
      'summary_index',
      0,
      'delta',
      'think',
    ),
    rsPart(
      'reasoning_summary_text.delta',
      'rs_1',
      1,
      'summary_index',
      0,
      'delta',
      'ing',
    ),
    rsPart(
      'reasoning_summary_text.done',
      'rs_1',
      1,
      'summary_index',
      0,
      'text',
      'thinking',
    ),
    rsPart(
      'reasoning_text.done',
      'rs_1',
      1,
      'content_index',
      1,
      'text',
      'step2',
    ),
    rsCall(false, 2, 'fc_1', 'call_fn', 'function_call', 'read_file'),
    rsArg('function_call_arguments.delta', 'fc_1', 2, 'delta', '{"uri":'),
    rsArg('function_call_arguments.delta', 'fc_1', 2, 'delta', '"a.md"}'),
    rsArg(
      'function_call_arguments.done',
      'fc_1',
      2,
      'arguments',
      '{"uri":"a.md"}',
    ),
    rsCall(true, 2, 'fc_1', 'call_fn', 'function_call', 'read_file', {
      arguments: '{"uri":"a.md"}',
    }),
    rsCall(
      false,
      3,
      'ci_1',
      'call_ci',
      'code_interpreter_call',
      'code_interpreter',
    ),
    rsArg('code_interpreter_call_code.delta', 'ci_1', 3, 'delta', 'print(1)'),
    rsCall(
      true,
      3,
      'ci_1',
      'call_ci',
      'code_interpreter_call',
      'code_interpreter',
      {
        code: 'print(1)',
      },
    ),
    rsCall(false, 4, 'ct_1', 'call_ct', 'custom_tool_call', 'patch'),
    rsArg('custom_tool_call_input.delta', 'ct_1', 4, 'delta', '{"k":1}'),
    rsCall(true, 4, 'ct_1', 'call_ct', 'custom_tool_call', 'patch', {
      input: '{"k":1}',
    }),
    rsCall(false, 5, 'mcp_1', 'call_m1', 'mcp_call', 'search', {
      server_label: 'viking',
    }),
    rsArg('mcp_call_arguments.delta', 'mcp_1', 5, 'delta', '{"q":"ov"}'),
    rsArg('mcp_call.completed', 'mcp_1', 5, 'output', 'ok-mcp'),
    rsCall(false, 6, 'mcp_2', 'call_m2', 'mcp_call', 'bad', {
      server_label: 'viking',
    }),
    rsArg('mcp_call.failed', 'mcp_2', 6, 'error', 'denied'),
    rsPart('output_text.delta', 'm1', 7, 'content_index', 0, 'delta', 'Hel'),
    rsPart('output_text.done', 'm1', 7, 'content_index', 0, 'text', 'Hello'),
    rsPart('output_text.done', 'm1', 7, 'content_index', 1, 'text', 'World'),
    rsPart('refusal.delta', 'm1', 7, 'content_index', 2, 'delta', 'No'),
    rsPart('refusal.done', 'm1', 7, 'content_index', 2, 'text', 'No'),
    rs('response.completed', { response: { status: 'completed' } }),
    '[DONE]',
  ];
  const ev = await collectEvents(readResponses(sseStream(frames)));
  assert.equal(
    ev.every((e) => e.sourceEventId === undefined),
    true,
  );
  assert.equal(textOf(ev), 'HelloWorldNo');
  const rText = ev
    .filter((e) => e.type === 'reasoning')
    .map((e) => e.text)
    .join('');
  assert.equal(
    rText.includes('secret') || rText.includes('[object Object]'),
    false,
  );
  assert.match(rText, /plan.*step1.*thinking.*step2/);
  assert.equal(
    hasTool(ev, 'call_fn', 'running', (p) => p.input?.raw === '{"uri":'),
    true,
  );
  assert.equal(
    hasTool(ev, 'call_fn', 'completed', (p) => p.input?.uri === 'a.md'),
    true,
  );
  assert.equal(
    hasTool(ev, 'call_ci', 'completed', (p) => p.input?.code === 'print(1)'),
    true,
  );
  assert.equal(
    hasTool(ev, 'call_ct', 'completed', (p) => p.input?.k === 1),
    true,
  );
  assert.equal(
    hasTool(ev, 'call_m1', undefined, (p) => p.server === 'viking'),
    true,
  );
  assert.equal(
    ev.some(
      (e) => e.type === 'tool-result' && e.id === 'call_m1' && !e.isError,
    ),
    true,
  );
  assert.equal(
    ev.some((e) => e.type === 'tool-result' && e.id === 'call_m2' && e.isError),
    true,
  );
  assert.deepEqual(
    ev.filter((e) => e.type === 'complete'),
    [{ type: 'complete' }],
  );
  const parts = await accumulateParts(ev);
  if (parts) {
    assert.equal(
      parts.find((p) => p.type === 'tool' && p.id === 'call_fn')?.status,
      'completed',
    );
    assert.equal(
      parts.find((p) => p.type === 'tool' && p.id === 'call_m2')?.status,
      'error',
    );
    assert.equal(textOf(parts), 'HelloWorldNo');
    const joined = parts
      .filter((p) => p.type === 'reasoning')
      .map((p) => p.text)
      .join('\n');
    for (const s of ['plan', 'step1', 'thinking', 'step2'])
      assert.equal(joined.includes(s), true);
  }
});
