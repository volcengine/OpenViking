import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { createChatAccumulator } = await load('bot-aggregate');
const { nativeChatEvents } = await load('bot-events');
const collect = async (source) => {
  const values = [];
  for await (const value of source) values.push(value);
  return values;
};
async function* frames(events) {
  for (const [event, data, tool_call_id] of events)
    yield { data: JSON.stringify({ event, data, tool_call_id }) };
}

test('native reasoning snapshot does not duplicate deltas; whitespace and tool order survive', async () => {
  const events = [
    ...(await collect(
      nativeChatEvents(
        frames([
          ['iteration', '1'],
          ['reasoning_delta', 'check'],
          ['reasoning_delta', ' '],
          ['reasoning', 'check '],
          ['tool_call', 'read({"uri":"demo"})', 'a'],
          ['tool_call', 'read({"uri":"demo"})', 'b'],
          ['tool_call', 'read({"uri":"other"})', 'c'],
          ['tool_result', 'same again', 'b'],
          ['tool_result', 'unexpected', 'x'],
          ['tool_result', 'duplicate', 'b'],
          ['tool_result', 'unidentified'],
          ['tool_result', 'found', 'a'],
          ['tool_result', 'other result', 'c'],
          ['iteration', '2'],
          ['reasoning_delta', 'done'],
          ['content_delta', 'ans'],
          ['content_delta', 'wer'],
          ['response', 'answer'],
        ]),
      ),
    )),
  ];
  const accumulator = createChatAccumulator('turn');
  events.forEach(accumulator.apply);
  const parts = accumulator.finish();
  assert.deepEqual(
    parts.map((part) => part.type),
    ['reasoning', 'tool', 'tool', 'tool', 'reasoning', 'text'],
  );
  assert.equal(parts[0].text, 'check ');
  assert.equal(parts[1].output, 'found');
  assert.equal(parts[1].status, 'completed');
  assert.deepEqual(
    parts.slice(1, 4).map((p) => p.output),
    ['found', 'same again', 'other result'],
  );
  assert.equal(new Set(parts.slice(1, 4).map((p) => p.id)).size, 3);
  assert.equal(parts[4].groupId, parts[0].groupId);
  assert.equal(parts[5].text, 'answer');
});

test('commercial adapters can replace reasoning by stable event ID and update paired tools', () => {
  const acc = createChatAccumulator('turn');
  acc.apply({ type: 'reasoning', id: 'r1', text: 'old', delta: true });
  acc.apply({
    type: 'tool',
    part: { type: 'tool', id: 't1', name: 'read', status: 'running' },
  });
  acc.apply({ type: 'reasoning', id: 'r1', text: 'snapshot', delta: false });
  acc.apply({ type: 'tool-result', id: 't1', output: 'failed', isError: true });
  acc.apply({ type: 'reasoning', id: 'r2', text: 'new', delta: false });
  acc.apply({ type: 'text', text: 'explanation', delta: true });
  acc.apply({ type: 'reasoning', id: 'r3', text: 'next block', delta: true });
  const parts = acc.finish();
  assert.equal(parts[0].text, 'snapshot');
  assert.equal(parts[1].status, 'error');
  assert.notEqual(parts[4].groupId, parts[0].groupId);
});

test('native response errors reject instead of producing a completed answer', async () => {
  await assert.rejects(
    collect(nativeChatEvents(frames([['response', { error: 'timeout' }]]))),
    /timeout/,
  );
});

test('tool IDs are iteration-local; missing and ambiguous results cannot complete another call', async () => {
  const acc = createChatAccumulator('turn');
  for await (const event of nativeChatEvents(
    frames([
      ['iteration', '1'],
      ['tool_call', 'read({})', 'first'],
      ['tool_call', 'read({})', 'missing'],
      ['iteration', '1'],
      ['tool_result', 'first answer', 'first'],
      ['iteration', '2'],
      ['tool_result', 'late answer', 'missing'],
      ['tool_call', 'read({})', 'first'],
      ['tool_result', 'error: second answer', 'first'],
      ['tool_call', 'read({})'],
      ['tool_result', 'single answer'],
      ['tool_call', 'read({})'],
      ['tool_call', 'read({})'],
      ['tool_result', 'ambiguous'],
      ['tool_result', 'ambiguous'],
    ]),
  ))
    acc.apply(event);
  const parts = acc.finish().filter((item) => item.type === 'tool');
  assert.deepEqual(
    parts.map((p) => [p.output, p.status]),
    [
      ['first answer', 'completed'],
      [undefined, 'error'],
      ['error: second answer', 'error'],
      ['single answer', 'completed'],
      [undefined, 'error'],
      [undefined, 'error'],
    ],
  );
  assert.equal(new Set(parts.map((p) => p.id)).size, parts.length);
});

test('a tool and reasoning ID can be reused after an iteration boundary', () => {
  const acc = createChatAccumulator('turn');
  for (const iteration of [1, 2]) {
    acc.apply({ type: 'iteration', iteration });
    acc.apply({
      type: 'reasoning',
      id: 'r',
      text: 'why' + iteration,
      delta: false,
    });
    acc.apply({
      type: 'tool',
      part: { type: 'tool', id: 't', name: 'read', status: 'running' },
    });
    acc.apply({ type: 'iteration', iteration });
    acc.apply({ type: 'tool-result', id: 't', output: 'answer' + iteration });
  }
  const parts = acc.finish();
  assert.deepEqual(
    parts.filter((p) => p.type === 'tool').map((p) => p.output),
    ['answer1', 'answer2'],
  );
  assert.deepEqual(
    parts.filter((p) => p.type === 'reasoning').map((p) => p.text),
    ['why1', 'why2'],
  );
});

test('replaying a pending tool after completion cannot turn a successful request into an error', () => {
  for (const early of [false, true]) {
    const acc = createChatAccumulator('replay');
    const call = {
      type: 'tool',
      part: { type: 'tool', name: 'open', id: 't', status: 'running' },
    };
    const result = { type: 'tool-result', id: 't', output: 'ok' };
    for (const event of early ? [result, call, call] : [call, result, call])
      acc.apply(event);
    assert.deepEqual(
      acc.finish().map((p) => [p.status, p.output]),
      [['completed', 'ok']],
    );
  }
});
