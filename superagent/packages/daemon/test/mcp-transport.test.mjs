// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { McpClient, StdioTransport } from '@earendil-works/pi-mcp';
import { createMcpHandler, serveMcp } from '../src/actions/mcp.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { inlineImageBlocks } from '../src/inline-images.mjs';

const mcpPath = fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url));
const deferred = () => Promise.withResolvers();

async function fixture(t, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-transport-'));
  const socketPath = localSocketPath(root);
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    await run(JSON.parse(body), response);
  });
  const client = new McpClient({ clientInfo: { name: 'transport-test', version: '1' }, requestTimeoutMs: 3_000 });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  await client.connect(new StdioTransport({ command: process.execPath,
    args: [mcpPath, '--socket', socketPath, '--authority', 'fixture'] }));
  return client;
}

test('a running MCP adapter announces tool changes after listing tools', { timeout: 10_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-update-'));
  const socket = localSocketPath(root);
  const signal = path.join(root, 'worker-tools.revision');
  const server = http.createServer((_request, response) => response.end(JSON.stringify({ tools: [] })));
  await new Promise((resolve) => server.listen(socket, resolve));
  const child = spawn(process.execPath, [mcpPath, '--socket', socket, '--tool-signal', signal], { windowsHide: true });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await messages.next()).value);
  child.stdin.write('{"jsonrpc":"2.0","method":"initialize","id":1}\n');
  assert.equal((await next()).result.capabilities.tools.listChanged, true);
  child.stdin.write('{"jsonrpc":"2.0","method":"tools/list","id":2}\n');
  assert.deepEqual((await next()).result.tools, []);
  fs.writeFileSync(signal, 'updated');
  assert.equal((await next()).method, 'notifications/tools/list_changed');
});

test('MCP framing preserves split UTF-8 and Unicode separators, accepts CRLF, and recovers after malformed JSON', async () => {
  const text = '中文\u2028line\u2029paragraph\nquoted "text"';
  const valid = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'echo', params: { text } });
  const wire = Buffer.from(`broken\n${valid}\r\n${valid.replace('"id":0', '"id":1')}\n`);
  const responses = [];
  await serveMcp({
    input: Readable.from([...wire].map((byte) => Buffer.from([byte]))),
    output: { write: (line) => responses.push(JSON.parse(line)) },
    handle: async (message) => ({ jsonrpc: '2.0', id: message.id, result: message.params }),
  });
  assert.equal(responses[0].error.code, -32700);
  assert.deepEqual(responses.slice(1).map((message) => message.result.text), [text, text]);
});

test('real MCP client sends Unicode separators through the actual adapter without timing out', { timeout: 10_000 }, async (t) => {
  const client = await fixture(t, async ({ input }, response) => {
    response.end(JSON.stringify({ ok: true, result: { text: input.text, data: input } }));
  });
  const text = 'before\u2028中间\u2029after';
  const result = await client.callTool('echo', { text });
  assert.equal(result.content[0].text, text);
  // The text is the whole result: a client that prefers structuredContent
  // would show the model the Core's bookkeeping in its place.
  assert.equal(result.structuredContent, undefined);
});

// MCP arguments must be an object. agy's call_mcp_tool sends the object's JSON
// text (seen from agy 1.5.24); without decoding, the Core refused every such
// call with "input must be a object", a worker's task_report among them.
test('arguments sent as JSON text reach the Core as the object; anything else as sent', { timeout: 10_000 }, async (t) => {
  const inputs = [];
  const run = async ({ input }, response) => {
    inputs.push(input);
    response.end(JSON.stringify({ ok: true, result: { text: typeof input, data: {} } }));
  };
  const call = (client, args) => client.request('tools/call', { name: 'task_report', arguments: args });
  const client = await fixture(t, run);
  const report = { state: 'done', summary: '中文\u2028', draft: 'W1-7152' };
  assert.equal((await call(client, JSON.stringify(report))).content[0].text, 'object');
  assert.equal((await call(client, report)).content[0].text, 'object');
  for (const text of ['["done"]', '"done"', 'null', 'not json', '{"state":"done","state":"failed"}']) {
    assert.equal((await call(client, text)).content[0].text, 'string', text);
  }
  assert.deepEqual(inputs.slice(0, 2), [report, report]);
  assert.deepEqual(inputs.slice(2), ['["done"]', '"done"', 'null', 'not json', '{"state":"done","state":"failed"}']);
});

test('a reply completes while a concurrent media read is still blocked in Core', { timeout: 10_000 }, async (t) => {
  const mediaStarted = deferred();
  const releaseMedia = deferred();
  let mediaFinished = false;
  const client = await fixture(t, async ({ tool }, response) => {
    if (tool === 'get_message_media') {
      mediaStarted.resolve();
      await releaseMedia.promise;
      mediaFinished = true;
    }
    response.end(JSON.stringify({ ok: true, result: { text: tool, data: {} } }));
  });
  const media = client.callTool('get_message_media', {});
  // Observe rejection immediately even if the fast-call assertion fails.
  media.catch(() => {});
  try {
    await mediaStarted.promise;
    const reply = await client.callTool('reply_message', {});
    assert.equal(reply.content[0].text, 'reply_message');
    assert.equal(mediaFinished, false, 'reply must not wait for the slow call');
  } finally { releaseMedia.resolve(); }
  assert.equal((await media).content[0].text, 'get_message_media');
});

test('cancellation is consumed while another request is pending and aborts its HTTP wait', { timeout: 10_000 }, async (t) => {
  const started = deferred();
  const disconnected = deferred();
  const client = await fixture(t, async (_body, response) => {
    response.once('close', () => disconnected.resolve());
    started.resolve();
    // Core deliberately never responds. The adapter must cancel its local wait.
  });
  const controller = new AbortController();
  const call = client.callTool('slow', {}, { signal: controller.signal });
  const rejected = assert.rejects(call, /abort/i);
  await started.promise;
  controller.abort();
  await rejected;
  await disconnected.promise;
  assert.deepEqual(await client.request('ping'), {});
});

test('same-batch cancellation prevents undispatched work and does not affect other request ids', async () => {
  const messages = [
    { jsonrpc: '2.0', id: 'cancel-me', method: 'tools/call' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel-me' } },
    { jsonrpc: '2.0', id: 'keep-me', method: 'ping' },
  ];
  const called = [];
  const responses = [];
  await serveMcp({
    input: Readable.from([messages.map((message) => JSON.stringify(message)).join('\n') + '\n']),
    output: { write: (line) => responses.push(JSON.parse(line)) },
    handle: async (message) => {
      called.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
  });
  assert.deepEqual(called, ['keep-me']);
  assert.deepEqual(responses.map((message) => message.id), ['keep-me']);
});

test('a failed tools/list returns a correlated error and does not kill other requests', async () => {
  const responses = [];
  await serveMcp({
    input: Readable.from([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n'
      + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n',
    ]),
    output: { write: (line) => responses.push(JSON.parse(line)) },
    handle: createMcpHandler({ socketPath: '/nonexistent/lark-mcp-test.sock' }),
  });
  assert.equal(responses.find(({ id }) => id === 1).error.code, -32603);
  assert.deepEqual(responses.find(({ id }) => id === 2).result, {});
});


test('MCP cancellation and client timeout remove queued image work after Core replies', { timeout: 10_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-image-cancel-'));
  const socketPath = localSocketPath(root);
  const media = (name, width) => {
    const bytes = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="1"></svg>`);
    const file = path.join(root, name);
    fs.writeFileSync(file, bytes);
    return { path: file, name, mime_type: 'image/svg+xml', size: bytes.length };
  };
  const wide = media('wide.svg', 2001);
  const queued = media('queued.svg', 1);
  const fresh = media('fresh.svg', 1);
  const gate = deferred();
  const started = deferred();
  let workers = 0;
  const held = { resizer: async () => async () => {
    if (++workers === 2) started.resolve();
    await gate.promise;
    return null;
  } };
  const busy = [inlineImageBlocks([wide], held), inlineImageBlocks([wide], held)];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { tool } = JSON.parse(body);
    response.end(JSON.stringify({ ok: true, result: { text: tool, media: [tool === 'fresh' ? fresh : queued] } }));
  });
  const input = new PassThrough();
  let receive;
  let closed;
  const finished = new Map();
  const handle = createMcpHandler({ socketPath, authority: 'fixture', client: 'test' });
  const serving = serveMcp({ input, output: { write: (line) => receive?.(JSON.parse(line)) },
    handle: async (message, context) => {
      try { return await handle(message, context); }
      finally { finished.get(message.params?.name)?.resolve(); }
    },
  });
  // Real client deadlines/cancellation and LF framing, in the same process so
  // deterministic resizers can occupy the actual module's shared two slots.
  const client = new McpClient({ clientInfo: { name: 'image-cancel-test', version: '1' }, requestTimeoutMs: 3_000 });
  const transport = {
    start: async () => {},
    send: async (message) => { input.write(JSON.stringify(message) + '\n'); },
    close: async () => { input.end(); await serving; closed?.(); },
    onMessage: (listener) => { receive = listener; return () => { receive = null; }; },
    onError: () => () => {},
    onClose: (listener) => { closed = listener; return () => { closed = null; }; },
  };
  t.after(async () => {
    gate.resolve();
    await Promise.allSettled(busy);
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await started.promise;
  await new Promise((resolve) => server.listen(socketPath, resolve));
  await client.connect(transport);
  const originalRequest = http.request;
  let coreRead;
  t.mock.method(http, 'request', (...args) => {
    const end = coreRead;
    const request = originalRequest(...args);
    request.once('response', (response) => response.once('end', () => end?.resolve()));
    return request;
  });
  const originalRead = fs.readFileSync;
  let queuedReads = 0;
  t.mock.method(fs, 'readFileSync', (filename, ...args) => {
    if (filename === queued.path) queuedReads += 1;
    return originalRead(filename, ...args);
  });
  for (const mode of ['cancel', 'timeout']) {
    coreRead = deferred();
    const complete = deferred();
    finished.set(mode, complete);
    const controller = new AbortController();
    const call = client.callTool(mode, {}, { signal: controller.signal, timeoutMs: mode === 'timeout' ? 1_000 : 3_000 });
    const rejected = assert.rejects(call, mode === 'timeout' ? /timed out|timeout/i : /abort/i);
    await coreRead.promise;
    await new Promise(setImmediate); // Core's body has reached the handler; both image slots remain held.
    if (mode === 'cancel') controller.abort();
    await rejected;
    await complete.promise; // Adapter cleanup must finish before either resize is released.
    assert.equal(queuedReads, 0);
  }
  const next = client.callTool('fresh', {});
  gate.resolve();
  assert.equal((await next).content[1].type, 'image');
  assert.equal(queuedReads, 0, 'old requests must not read queued images after fresh work resumes');
});
