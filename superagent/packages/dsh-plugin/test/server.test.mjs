// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The socket: who may connect, whose a connection is, and that one which goes
// wrong takes nothing else with it. DSH is faked; dsh-session.e2e.test.mjs has
// the real one.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AUTHORITY_HEADER, CLIENT_HEADER, startActionApi, stopActionApi } from '../../daemon/src/actions/api.mjs';
import { dshHostSupports, DSH_SESSION_METHODS } from '../../daemon/src/dsh-runtime.mjs';
import { localSocketPath, supportsFileModes } from '../../daemon/src/platform/index.mjs';
import { ModelControl } from '../src/control.ts';
import { MAX_FRAME_BYTES } from '../src/framer.ts';
import { SessionServer } from '../src/server.ts';
import { SessionHost } from '../src/sessions.ts';

const ROUTE = { provider: 'p', model: 'm' };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// As much of DSH as a session touches. An agent runs until settle() is called.
function fakeDsh(services = {}) {
  const events = new EventEmitter();
  const agents = new Map();
  const disposed = [];
  const make = async ({ sessionId, resumeSessionId, meta = {}, setup }) => {
    const id = sessionId ?? resumeSessionId;
    let idle;
    let settled = true;
    const tools = new Map(['read', 'bash', 'write'].map(name => [name, { name }]));
    const agent = {
      id, status: 'idle', steered: [], tools, gates: [],
      session: { seq: 0, header: { ...meta, agentPreset: meta.agentPreset ?? 'ovsa-worker' } },
      model: { select() {} },
      ctx: {
        plugin: () => ({ await: async () => {} }),
        on: (name, gate) => agent.gates.push([name, gate]),
        systemPrompt: { section() {} },
        tools: { restrict() {}, guard() {}, get: name => tools.get(name), register: tool => tools.set(tool.name, tool) },
      },
      steer(message) { agent.steered.push(message); agent.status = 'running'; agent.session.seq += 1; if (settled) { settled = false; idle = Promise.withResolvers(); } },
      cancel() { agent.settle('aborted'); },
      whenIdle: () => (agent.status === 'idle' ? Promise.resolve() : idle.promise),
      settle(kind = 'completed') {
        events.emit('session/event', { id }, { type: 'turn/end', data: { reason: { kind } } });
        agent.status = 'idle';
        settled = true;
        idle.resolve();
      },
    };
    await setup({}, agent);
    agents.set(id, agent);
    return { agent, dispose: async () => { agents.delete(id); disposed.push(id); } };
  };
  const ctx = {
    on: (name, listener) => events.on(name, listener),
    get: name => services[name],
    agents: { create: make, resume: make, createFromData: ({ id, meta }, options) => make({ sessionId: id, meta, ...options }) },
    agentPresets: { mount: async () => {}, presetForSession: session => session.header.agentPreset },
  };
  const dsh = {
    createUserMessage: ({ content }) => ({ id: `m${Math.random()}`, content }),
    scopeParentOf: () => null,
    createMcpToolDefinition: (_ctx, options) => options,
  };
  return { ctx, dsh, agents, disposed, events };
}

async function fixture(t, { service = {}, services } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-plugin-'));
  const actionSocket = localSocketPath(dir);
  const calls = [];
  const api = await startActionApi({ socketPath: actionSocket, logger: quiet, service: {
    tools: () => [{ name: 'task_check', description: '', inputSchema: {} }, { name: 'send_message', description: '', inputSchema: {}, timeoutMs: 35_000 }],
    call: (tool, input, { authority, via }) => { calls.push({ tool, input, authority, via }); return { text: 'ok' }; }, ...service } });
  const fake = fakeDsh(services);
  const sessions = new SessionHost({ ctx: fake.ctx, dsh: fake.dsh, bindingDir: path.join(dir, 'sessions') });
  const server = new SessionServer({ sessions, models: new ModelControl(fake.ctx) });
  const socketPath = localSocketPath(dir, 'dsh');
  await server.listen(socketPath);
  t.after(async () => { await server.close(); await stopActionApi(api); fs.rmSync(dir, { recursive: true, force: true }); });
  const spec = (owner, extra = {}) => ({ role: 'worker', preset: 'worker', owner, policy: 'P', cwd: dir, skillDirs: [],
    socketPath: actionSocket, authority: `authority-${owner}`, enforceRouterBudget: false, createTaskCall: 'task_create',
    subagentWithheldTools: ['send_message'], ...extra });
  let tokens = 0;
  const register = (value, ttlMs) => { const token = `token-${String(tokens += 1).padStart(20, '0')}`; server.register(token, value, ttlMs); return token; };
  const connect = async () => {
    const socket = net.connect(socketPath);
    const replies = new Map();
    const notes = [];
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      text += chunk;
      for (let index; (index = text.indexOf('\n')) >= 0; text = text.slice(index + 1)) {
        const frame = JSON.parse(text.slice(0, index));
        if (frame.id === undefined) notes.push(frame.params); else replies.get(frame.id)?.(frame);
      }
    });
    const closed = new Promise(resolve => socket.once('close', resolve));
    await new Promise(resolve => socket.once('connect', resolve));
    let id = 0;
    const ask = (method, params = {}) => new Promise((resolve) => {
      id += 1;
      replies.set(id, resolve);
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    return { socket, ask, notes, closed };
  };
  const bound = async (value) => {
    const client = await connect();
    const token = register(value);
    const { result } = await client.ask('session/bind', { token });
    return { ...client, token, hello: result };
  };
  return { ...fake, dir, server, sessions, socketPath, spec, register, connect, bound, calls };
}
const until = async (predicate) => {
  const deadline = Date.now() + 3_000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate());
};

test('the action client sends the headers the daemon reads', async (t) => {
  const seen = [];
  const { bound, spec, agents } = await fixture(t, { service: { tools: ({ authority }) => { seen.push(authority); return []; } } });
  const client = await bound(spec('a'));
  assert.equal((await client.ask('session/open', { sessionId: 's', ...ROUTE })).error, undefined);
  assert.ok(agents.has('s'));
  assert.deepEqual(seen, ['authority-a']);
  const source = fs.readFileSync(new URL('../src/action-client.ts', import.meta.url), 'utf8');
  for (const header of [AUTHORITY_HEADER, CLIENT_HEADER]) assert.ok(source.includes(`'${header}'`));
});

test('a token admits one connection, as what it was registered for, for a while', async (t) => {
  const { bound, connect, register, spec, server, socketPath } = await fixture(t);
  if (supportsFileModes) assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  const first = await bound(spec('a'));
  assert.ok(dshHostSupports(first.hello, DSH_SESSION_METHODS));
  const refused = async (token) => {
    const client = await connect();
    const { error } = await client.ask('session/bind', { token, role: 'router', authority: 'forged' });
    await client.closed;
    return error;
  };
  for (const token of [first.token, 'guess', undefined]) assert.match((await refused(token)).message, /unknown or used session token/);
  const short = register(spec('late'), 10);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match((await refused(short)).message, /unknown or used session token/);
  assert.match((await first.ask('session/bind', { token: register(spec('b')) })).error.message, /bound already/);
  const early = await connect();
  assert.match((await early.ask('session/open', { sessionId: 's', ...ROUTE })).error.message, /session\/bind comes first/);
  assert.throws(() => server.register('short', spec('x')), /unguessable/);
  assert.throws(() => server.register('t'.repeat(20), spec('x', { role: 'admin' })), /unknown session role/);
});

test('a connection has its own session only, and no way to settings or credentials', async (t) => {
  const { bound, spec, agents } = await fixture(t);
  const [a, b] = [await bound(spec('a')), await bound(spec('b'))];
  await a.ask('session/open', { sessionId: 'sa', ...ROUTE });
  await b.ask('session/open', { sessionId: 'sb', ...ROUTE });
  for (const [method, params] of [['session/steer', { contentBlocks: [{ type: 'text', text: 'x' }] }], ['session/cancel', {}], ['session/wait', {}],
    ['superagent/session/model/select', ROUTE]]) {
    assert.match((await a.ask(method, { sessionId: 'sb', ...params })).error.message, /Session ownership mismatch/, method);
  }
  for (const method of ['superagent/settings/describe', 'superagent/settings/mutate', 'superagent/credentials/set', 'host/register', 'shutdown', 'toString']) {
    assert.equal((await a.ask(method)).error.code, -32601, method);
  }
  assert.match((await a.ask('session/open', { sessionId: 'other', ...ROUTE })).error.message, /exactly one session/);
  for (const contentBlocks of [undefined, [], 'text', [{ type: 'image', data: 'x' }], [{ type: 'text', text: 5 }]]) {
    assert.equal((await a.ask('session/steer', { contentBlocks })).error.code, -32602);
  }
  assert.equal((await a.ask('session/cancel', { keepInbox: 'no' })).error.code, -32602);
  assert.equal(agents.get('sb').steered.length, 0);
});

test('a connection that sends garbage or too much ends alone, and its session with it', async (t) => {
  const { bound, spec, agents, disposed } = await fixture(t);
  const good = await bound(spec('good'));
  await good.ask('session/open', { sessionId: 'good', ...ROUTE });
  for (const [name, bytes] of [['garbage', '{not json\n'], ['endless', 'x'.repeat(MAX_FRAME_BYTES + 1)]]) {
    const bad = await bound(spec(name));
    await bad.ask('session/open', { sessionId: name, ...ROUTE });
    bad.socket.write(bytes);
    await bad.closed;
    await until(() => disposed.includes(name));
  }
  assert.deepEqual([...agents.keys()], ['good']);
  assert.ok((await good.ask('session/steer', { contentBlocks: [{ type: 'text', text: 'still here' }] })).result.messageId);
});

test('a session is continued only by the owner, tools, directory and policy it was made for', async (t) => {
  const { bound, spec, disposed, sessions } = await fixture(t);
  const first = await bound(spec('a'));
  await first.ask('session/open', { sessionId: 's', ...ROUTE });
  const rival = await bound(spec('a'));
  assert.match((await rival.ask('session/resume', { sessionId: 's', ...ROUTE })).error.message, /already owned/);
  first.socket.end();
  await first.closed;
  await until(() => disposed.length === 1);
  assert.equal(sessions.live.size + sessions.owners.size, 0, 'nothing of it is left');
  for (const change of [{ owner: 'b' }, { preset: 'router' }, { cwd: '/elsewhere' }, { policy: 'other' }]) {
    const { error } = await (await bound({ ...spec('a'), ...change })).ask('session/resume', { sessionId: 's', ...ROUTE });
    assert.equal(error.data.code, 'SESSION_LOST', JSON.stringify(change));
  }
  assert.equal((await rival.ask('session/resume', { sessionId: 'gone', ...ROUTE })).error.data.code, 'SESSION_LOST');
  assert.equal((await rival.ask('session/open', { sessionId: 's', ...ROUTE })).error.data.code, 'SESSION_EXISTS');
  assert.deepEqual((await rival.ask('session/resume', { sessionId: 's', ...ROUTE })).result, {}, 'a refusal leaves the connection usable');
});

test('task inputs are claimed once, one pull at a time, and never after the run was reported over', async (t) => {
  const waiting = [];
  let checks = 0;
  const { bound, spec, agents } = await fixture(t, { service: { call: async (tool) => {
    assert.equal(tool, 'task_check');
    checks += 1;
    const lines = waiting.splice(0);
    await new Promise(resolve => setTimeout(resolve, 5));
    return { text: lines.join(' '), data: { count: lines.length } };
  } } });
  const client = await bound(spec('a'));
  await client.ask('session/open', { sessionId: 's', ...ROUTE });
  const agent = agents.get('s');
  await client.ask('session/steer', { contentBlocks: [{ type: 'text', text: 'work' }] });
  const over = client.ask('session/wait');
  waiting.push('one');
  const pulls = await Promise.all([client.ask('session/check-inputs'), client.ask('session/check-inputs')]);
  assert.deepEqual(pulls.map(({ result }) => result.delivered), [true, false]);
  assert.match(agent.steered.at(-1).content[0].text, /^\[task input\] one\n/);
  // One that came too late to be announced keeps the run going.
  waiting.push('two');
  agent.settle();
  await until(() => agent.steered.length === 3);
  agent.settle();
  assert.deepEqual((await over).result, {});
  waiting.push('three');
  const before = checks;
  assert.equal((await client.ask('session/check-inputs')).result.delivered, false);
  assert.equal(checks, before, 'the task\'s next turn takes it');
  assert.deepEqual(waiting, ['three']);

  // A run that failed does not go on for them either.
  await client.ask('session/steer', { contentBlocks: [{ type: 'text', text: 'again' }] });
  const failed = client.ask('session/wait');
  agent.settle('error');
  await failed;
  assert.deepEqual(waiting, ['three']);
});

test('a router is refused by the daemon\'s count, and by nothing when that cannot be asked', async (t) => {
  let answer = () => ({ reason: null });
  const { bound, spec, agents } = await fixture(t, { service: { checkRouterTool: input => answer(input) } });
  const router = await bound(spec('r', { role: 'router', preset: 'router', enforceRouterBudget: true }));
  await router.ask('session/open', { sessionId: 'r', ...ROUTE });
  const [[name, gate]] = agents.get('r').gates;
  assert.equal(name, 'tools/pre-execute');
  const run = (tool, input = {}) => gate({ name: tool, arguments: input }, async () => ({ kind: 'allow' }));
  assert.deepEqual(await run('read'), { kind: 'allow' });
  for (const command of ['sleep 5', 'make && sleep 1', 'Start-Sleep 3', '(sleep 9)']) assert.equal((await run('bash', { command })).kind, 'deny', command);
  for (const command of ['cat sleep.txt', 'grep -r nosleep .']) assert.equal((await run('bash', { command })).kind, 'allow', command);
  answer = ({ tool }) => ({ reason: `no more ${tool}` });
  assert.deepEqual(await run('grep'), { kind: 'deny', reason: 'no more grep' });
  assert.equal((await run('mcp__personal_agent__task')).kind, 'allow', 'not a work tool');
  answer = () => { throw new Error('down'); };
  assert.match((await run('read')).reason, /could not be checked. Use task_create/);

  const free = await bound(spec('legacy', { role: 'router' }));
  await free.ask('session/open', { sessionId: 'legacy', ...ROUTE });
  assert.deepEqual(agents.get('legacy').gates, []);
});

test('Core tools carry their own deadline and answer under the session\'s authority', async (t) => {
  const { bound, spec, agents, calls, sessions } = await fixture(t);
  const client = await bound(spec('a'));
  await client.ask('session/open', { sessionId: 's', ...ROUTE });
  const tool = agents.get('s').tools.get('mcp__personal_agent__send_message');
  assert.equal(tool.timeoutMs, 35_000);
  assert.equal('timeoutMs' in agents.get('s').tools.get('mcp__personal_agent__task_check'), false);
  assert.deepEqual(await tool.call({ text: 'hi' }, { signal: AbortSignal.timeout(1_000) }), { content: [{ type: 'text', text: 'ok' }] });
  assert.deepEqual(calls, [{ tool: 'send_message', input: { text: 'hi' }, authority: 'authority-a', via: 'unknown' }]);

  // A subagent answers to its parent\'s owner, without the tools that deliver.
  const child = { ...agents.get('s'), id: 'child', session: { header: { parentSession: 's' } } };
  const registered = [];
  child.ctx = { ...child.ctx, tools: { ...child.ctx.tools, register: definition => registered.push(definition.rawName) } };
  await sessions.owners.get('s').decorate(child);
  assert.deepEqual(registered, ['task_check']);

  client.socket.destroy();
  await until(() => sessions.live.size === 0);
  await assert.rejects(tool.call({}, { signal: AbortSignal.timeout(1_000) }), /connection closed/);
});

test('a fork is measured by what it copies, and one far too large is not read at all', async (t) => {
  const text = bytes => ({ content: 'x'.repeat(bytes) });
  const stored = [{ type: 'user/message', seq: 0, data: text(100) }, { type: 'turn/end', seq: 1, data: {} },
    // A turn that was cut off after the last complete one is not copied.
    { type: 'turn/start', seq: 2 }, { type: 'tool/result', seq: 3, data: text(5_000) }];
  const forks = [];
  let reads = 0;
  let sizeBytes = 200;
  const { bound, spec } = await fixture(t, { services: {
    sessionPersistence: { stat: async () => ({ sizeBytes }) },
    sessionQuery: { observeSession: async () => { reads += 1; return { cursor: 3, [Symbol.dispose]() {}, data: {
      readEvents: async (from, to) => stored.slice(from, to),
      fork: async (id, { at, meta }) => { forks.push(at); return { id, meta }; },
    } }; } },
  } });
  const source = await bound(spec('a'));
  await source.ask('session/open', { sessionId: 'source', ...ROUTE });
  const fork = async (sessionId, maxBytes) => (await bound(spec('b'))).ask('session/fork', { sessionId, sourceSessionId: 'source', maxBytes, ...ROUTE });
  assert.equal((await fork('copy', 1_000)).error, undefined);
  assert.deepEqual(forks, [1]);
  assert.equal((await fork('small', 50)).error.data.code, 'FORK_UNAVAILABLE');
  // The stored log is compressed: past the bound as it is, it is past it unpacked.
  sizeBytes = 2_000;
  reads = 0;
  assert.equal((await fork('huge', 1_000)).error.data.code, 'FORK_UNAVAILABLE');
  assert.equal(reads, 0);
  assert.deepEqual(forks, [1]);
});

test('a worker turn aborts after 12 consecutive failed tool calls and resets on success', async (t) => {
  const { bound, spec, agents, events } = await fixture(t);
  const client = await bound(spec('w1', { role: 'worker', preset: 'worker' }));
  await client.ask('session/open', { sessionId: 'w-loop', ...ROUTE });
  await client.ask('session/steer', { sessionId: 'w-loop', contentBlocks: [{ type: 'text', text: 'go' }] });
  const waiting = client.ask('session/wait', { sessionId: 'w-loop' });
  const emitResult = (isError, toolName = 'todo_write') => events.emit('session/event', { id: 'w-loop' }, {
    type: 'tool/result', seq: 1, data: { message: { toolCallId: 'c', toolName, isError, content: [] } },
  });
  for (let i = 0; i < 11; i += 1) emitResult(true);
  assert.equal(agents.get('w-loop').status, 'running', '11 errors must not abort yet');
  emitResult(false);
  for (let i = 0; i < 11; i += 1) emitResult(true);
  assert.equal(agents.get('w-loop').status, 'running', 'a success must reset the counter');
  emitResult(true, 'todo_write');
  const waited = await waiting;
  assert.match(waited.error?.message ?? '', /Worker aborted after 12 consecutive failed tool calls \(last: todo_write\)/);
});

test('session/transcript reads events backwards in bounded pages and stops once maxBytes is reached', async (t) => {
  const total = 600;
  const stored = Array.from({ length: total }, (_, seq) => ({
    type: 'user/message', seq,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `msg-${seq}-${'x'.repeat(80)}` }] },
  }));
  const ranges = [];
  const { bound, spec } = await fixture(t, { services: {
    sessionQuery: { observeSession: async () => ({ cursor: total - 1, [Symbol.dispose]() {}, data: {
      seq: total,
      readEvents: async (from, to) => { ranges.push([from, to]); return stored.slice(from, to); },
    } }) },
  } });
  const client = await bound(spec('w1', { role: 'worker', preset: 'worker' }));
  await client.ask('session/open', { sessionId: 'w-transcript', ...ROUTE });
  const res = await client.ask('session/transcript', { maxBytes: 1_000 });
  assert.equal(res.error, undefined);
  assert.ok(res.result.entries.length > 0);
  assert.equal(res.result.entries.at(-1).text, `msg-${total - 1}-${'x'.repeat(80)}`);
  // Must only read the last page [344, 600), never older history [0, 344).
  assert.deepEqual(ranges, [[total - 256, total]]);
});
