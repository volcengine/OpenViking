// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What is on the wire: the pipe's methods and errors, and what a DSH event means.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  DSH_CONTROL_METHODS, DSH_HOST_PROTOCOL, DSH_HOST_PROTOCOL_VERSION, DSH_NOT_READY_CODE, dshHostSupports,
} from '../../daemon/src/dsh-runtime.mjs';
import { ModelControl } from '../src/control.ts';
import { MAX_FRAME_BYTES } from '../src/framer.ts';
import { pipeMethods, servePipe } from '../src/pipe.ts';
import { errorFrame, NOT_READY_CODE, PROTOCOL_ID, PROTOCOL_VERSION, transcriptEntries, translateEvent } from '../src/protocol.ts';

// A client of the pipe: ask() answers with the whole reply frame.
function pipe(t, { services = {}, host = {} } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  let ended = 0;
  let text = '';
  output.on('data', (chunk) => {
    text += chunk;
    for (let index; (index = text.indexOf('\n')) >= 0; text = text.slice(index + 1)) {
      const frame = JSON.parse(text.slice(0, index));
      replies.get(frame.id)?.(frame);
    }
  });
  const models = new ModelControl({ get: name => services[name] });
  servePipe({ input, output, methods: pipeMethods({ host, models }), onEnd: () => { ended += 1; } });
  t.after(() => { input.destroy(); output.destroy(); });
  let id = 0;
  const ask = (method, params, end = '\n') => new Promise((resolve) => {
    id += 1;
    replies.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}${end}`);
  });
  return { input, ask, ended: () => ended };
}

test('the daemon and the plugin name the same protocol, and hello advertises what the pipe answers', async (t) => {
  assert.deepEqual([PROTOCOL_ID, PROTOCOL_VERSION, NOT_READY_CODE], [DSH_HOST_PROTOCOL, DSH_HOST_PROTOCOL_VERSION, DSH_NOT_READY_CODE]);
  const { result } = await pipe(t).ask('superagent/hello', {});
  assert.ok(dshHostSupports(result, DSH_CONTROL_METHODS));
  for (const method of ['host/listen', 'host/register', 'shutdown']) assert.ok(result.methods.includes(method));
  assert.ok(!result.methods.some(method => method.startsWith('session/')), 'sessions are the socket\'s');
});

test('a pipe that ends completes its last frame, and ends the host once', async (t) => {
  const { input, ask, ended } = pipe(t);
  const last = ask('superagent/hello', {}, '');
  input.end();
  assert.equal((await last).result.protocol, PROTOCOL_ID);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended(), 1);
});

test('malformed requests are the caller\'s error, and never reach a method', async (t) => {
  const registered = [];
  const { ask } = pipe(t, { host: { register: (...args) => registered.push(args) } });
  for (const params of ['text', ['an', 'array'], 7, null]) {
    assert.deepEqual((await ask('host/register', params)).error, { code: -32602, message: 'params must be an object' });
  }
  assert.equal(registered.length, 0);
  assert.equal((await ask('session/steer', {})).error.code, -32601);
  assert.equal((await ask('constructor', {})).error.code, -32601);
});

test('an oversized frame is dropped with a warning, and the next one is answered', async (t) => {
  const warnings = [];
  t.mock.method(console, 'error', line => warnings.push(line));
  const { input, ask } = pipe(t);
  input.write(`{"id":"big","method":"superagent/hello","params":{"x":"${'x'.repeat(MAX_FRAME_BYTES)}"}}\n`);
  assert.ok((await ask('superagent/hello', {})).result);
  assert.deepEqual(warnings, [`OVSA host dropped a request frame over ${MAX_FRAME_BYTES} bytes`]);
});

test('DSH string error codes stay in data.code, and settings failures have a closed set of them', async (t) => {
  const overridden = 'Configuration for "llm-pi-ai" is overridden by a home patch or command-line overlay';
  const settingsFailures = {
    overridden: new Error(overridden),
    'not-configurable': new Error('Plugin entry "llm-pi-ai" is no longer configurable'),
    conflict: Object.assign(
      new Error('settings namespace "llm-pi-ai" changed since it was read (expected revision 0, now 2)'),
      { code: 'SETTINGS_CONFLICT', expected: 0, actual: 2 },
    ),
    invalid: new Error('invalid config: $.providers.deepseek.api expected "openai-completions" | "openai-responses" | "anthropic-messages"'),
    unrecognized: Object.assign(new Error('settings refused the write'), { code: 'SOME_DSH_CODE', data: { reason: 'kept' } }),
    // A non-object detail cannot be merged with a code, so it is preserved
    // beside it instead of being dropped.
    scalar: Object.assign(new Error('settings refused the write'), { data: 'a bare string' }),
  };
  const services = {
    llm: {
      resolveModelInfo: async () => { throw new Error(overridden); },
    },
    settings: {
      describe: () => [],
      mutate: async (_ns, ops) => { throw settingsFailures[ops[0].path[0]]; },
    },
  };
  const { ask } = pipe(t, { services });
  const cases = [
    ...Object.keys(settingsFailures).map(key => [`settings-${key}`, 'superagent/settings/mutate', {
      ops: [{ op: 'set', path: [key], value: 1 }],
    }]),
    ['not-ready', 'superagent/credentials/set', { ref: 'DEEPSEEK_KEY', value: 'k' }],
    ['invalid-params', 'superagent/llm/model/info', { provider: '', model: 'm' }],
    // The settings translation is scoped to settings methods: the same message
    // from another surface stays an unclassified internal error.
    ['scoped', 'superagent/llm/model/info', { provider: 'deepseek', model: 'm' }],
  ];
  const errors = new Map(await Promise.all(cases.map(async ([name, method, params]) => [name, (await ask(method, params)).error])));
  // The four settings classes are stable codes, never message matching.
  assert.deepEqual(errors.get('settings-overridden').data, { code: 'SETTINGS_OVERRIDDEN' });
  assert.deepEqual(errors.get('settings-not-configurable').data, { code: 'SETTINGS_NOT_CONFIGURABLE' });
  assert.deepEqual(errors.get('settings-conflict').data, { code: 'SETTINGS_CONFLICT', expected: 0, actual: 2 });
  assert.deepEqual(errors.get('settings-invalid').data, { code: 'SETTINGS_INVALID' });
  // A code this plugin does not know is preserved, and error.data survives.
  assert.deepEqual(errors.get('settings-unrecognized').data, { reason: 'kept', code: 'SOME_DSH_CODE' });
  assert.deepEqual(errors.get('settings-scalar').data, { code: 'SETTINGS_INVALID', detail: 'a bare string' });
  // Numeric JSON-RPC codes and their data pass through unchanged.
  assert.deepEqual(errors.get('not-ready'), {
    code: -32002, message: 'credentials is not ready', data: { code: 'NOT_READY', service: 'credentials' },
  });
  assert.deepEqual(errors.get('invalid-params'), {
    code: -32602, message: 'provider and model must be non-empty strings',
  });
  assert.deepEqual(errors.get('scoped'), { code: -32603, message: overridden });
});

test('the fake dsh answers settings failures with the same codes as the plugin', async () => {
  // fake-dsh.mjs cannot import the classifier (it is copied out of the tree and
  // run as a stand-alone `dsh`), so it mirrors it. This is the pin: the fake is
  // loaded as source text in a sandbox that stops before its `main()`, and the
  // same failures go through both implementations. Any drift fails here instead
  // of quietly making every fake-driven test agree with itself.
  const source = await readFile(new URL('../../daemon/test/fake-dsh.mjs', import.meta.url), 'utf8');
  const body = source.slice(0, source.lastIndexOf('main();'));
  const fake = await import(`data:text/javascript;base64,${Buffer.from(body).toString('base64')}`);
  const failures = [
    // The three message classes the plugin maps, one it must not, a non-settings
    // method (which keeps the string code), and a numeric code.
    [Object.assign(new Error('llm-pi-ai is overridden by a home patch or command-line overlay'), { code: 'X' }), 'superagent/settings/mutate'],
    [Object.assign(new Error('no configurable plugin entry for llm-pi-ai'), { code: 'X' }), 'superagent/settings/describe'],
    [Object.assign(new Error('the document changed since it was read'), { code: 'X' }), 'superagent/settings/mutate'],
    [Object.assign(new Error('something else entirely'), { code: 'SETTINGS_INVALID' }), 'superagent/settings/mutate'],
    [Object.assign(new Error('overridden by a home patch'), { code: 'X' }), 'superagent/llm/models'],
    [{ code: -32602, message: 'bad params' }, 'superagent/settings/mutate'],
  ];
  for (const [error, method] of failures) {
    assert.deepEqual(fake.errorFrame(error, method), errorFrame(error, method),
      `${method}: ${error.message}`);
  }
});

test('DSH events become the protocol\'s own', () => {
  const translate = (type, data) => translateEvent({ type, seq: 0, data });
  assert.deepEqual(translate('user/message', { id: 'm1' }), [{ type: 'input', messageId: 'm1' }]);
  assert.deepEqual(translate('assistant/message', {
    message: { content: [{ type: 'reasoning', text: 'hm' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
    usage: { inputTokens: 3, cacheReadTokens: 0, outputTokens: 2, somethingNew: 1 },
  }), [{ type: 'thinking', text: 'hm' }, { type: 'text', text: 'a\nb' },
    { type: 'usage', usage: { inputTokens: 3, cacheReadTokens: 0, outputTokens: 2, reasoningTokens: undefined } }]);
  assert.deepEqual(translate('tool/call', { callId: 'c1', name: 'mcp__personal_agent__task_create', arguments: '{"title":"x"}' }),
    [{ type: 'tool-start', id: 'c1', name: 'task_create', server: 'personal_agent', input: { title: 'x' } }]);
  assert.deepEqual(translate('tool/call', { callId: 'c2', name: 'bash', arguments: 'not json' }),
    [{ type: 'tool-start', id: 'c2', name: 'bash', input: 'not json' }]);
  assert.deepEqual(translate('tool/result', { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'no' }] } }),
    [{ type: 'tool-end', id: 'c2', failed: true, output: 'no' }]);
  // DSH closes a failed compaction with the same event.
  assert.deepEqual(translate('compaction/end', { compactionId: 'x', error: ['aborted'] }), []);
  assert.deepEqual(translate('compaction/end', { compactionId: 'x' }), [{ type: 'compacted' }]);
  // The turn a fork cut open was not ended by the model.
  assert.deepEqual(translate('turn/end', { reason: { kind: 'forked' } }), []);
  assert.deepEqual(translate('turn/end', { reason: { kind: 'error', error: { message: 'slow down', code: 'RATE_LIMIT', status: 429 } } }),
    [{ type: 'end', reason: { kind: 'error', message: 'slow down', code: 'RATE_LIMIT', status: 429 } }]);
  assert.deepEqual(translate('something/new', {}), []);
});

test('a transcript is what was said and done, without what DSH adds or tools answer', () => {
  const entries = (type, data) => transcriptEntries({ type, seq: 0, data });
  const content = [{ type: 'text', text: ' hello ' }];
  assert.deepEqual(entries('user/message', { source: { kind: 'user' }, content }), [{ role: 'input', text: 'hello' }]);
  assert.deepEqual(entries('user/message', { source: { kind: 'runtime-context' }, content }), []);
  assert.deepEqual(entries('assistant/message', { message: { content: [{ type: 'reasoning', text: 'hm' }, ...content] } }), [{ role: 'worker', text: 'hello' }]);
  assert.deepEqual(entries('tool/call', { name: 'bash', arguments: '{"command":"ls"}' }), [{ role: 'tool', name: 'bash', args: { command: 'ls' } }]);
  assert.deepEqual(entries('tool/result', { message: { content } }), []);
});
