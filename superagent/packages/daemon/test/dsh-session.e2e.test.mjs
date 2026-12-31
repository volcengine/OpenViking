// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What a DSH session does like every other runtime's: the router's tool budget,
// task inputs that join a running turn, and what subagents cost. A real dsh against a scripted model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { closeDshHost, dshHost } from '../src/dsh-host/manager.mjs';
import { localSocketPath, spawn } from '../src/platform/index.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { connectDshSession } from './dsh-session-client.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';

const available = await realDshAvailability();
const live = { skip: available.ok ? false : available.reason, timeout: 120_000 };
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const MODEL = 'deepseek-official/deepseek-flash';
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' };
const said = (body) => JSON.stringify(body?.messages ?? []);
const results = (body) => (body?.messages ?? []).flatMap(message => (Array.isArray(message.content) ? message.content : []))
  .filter(block => block.type === 'tool_result').map(block => JSON.stringify(block.content));

async function fixture(t, { provider: options, service = {}, config: extra = {} }) {
  const root = prepareLiveDshRoot({ prefix: 'dsh-session-' });
  const provider = await startFakeProvider(options);
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: available.bin, dshSkillRoots: [],
    actionSocketPath: localSocketPath(root.dataDir), ...extra };
  const api = await startActionApi({ socketPath: config.actionSocketPath, logger, service: { tools: () => [], call: () => ({ text: '' }), ...service } });
  let stderr = '';
  const host = dshHost(config, { spawnHost(bin, args, spawnOptions) {
    const env = hermeticDshEnv({ root, env: spawnOptions.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = spawnOptions.env[key];
    const child = spawn(bin, args, { ...spawnOptions, env });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return child;
  } });
  const executor = new WorkerExecutor({ config, logger });
  const handles = [];
  t.after(async () => {
    for (const handle of handles) handle.stop();
    await Promise.allSettled(handles.map(handle => handle.done));
    await closeDshHost(config);
    await stopActionApi(api);
    await provider.close();
    cleanupLiveDshRoot(root.root);
  });
  const start = (id, prompt, { task = {}, ...options } = {}) => {
    const handle = executor.start({ prompt, authority: `worker-${id}`, ...options,
      task: { id, runtime: 'dsh', workdir: path.join(root.workspace, id), model: MODEL, effort: '', ...task } });
    handles.push(handle);
    return handle;
  };
  const posts = () => provider.requests.filter(request => request.method === 'POST');
  const until = async (predicate) => {
    const deadline = Date.now() + 20_000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(predicate(), stderr);
  };
  return { root, config, host, provider, executor, start, posts, until, stderr: () => stderr };
}

const routerSpec = (config) => ({ role: 'router', preset: 'router', owner: 'router', policy: 'POLICY',
  cwd: config.workspace, authority: 'router-token', enforceRouterBudget: true });

test('a router\'s own tools are counted by the daemon, and its shell may not wait', live, async t => {
  const budget = new RouterToolBudget(2);
  const checked = [];
  // Each request runs the next of these; then the turn ends.
  const script = [
    { name: 'glob', input: { pattern: '*.md' } },
    { name: 'bash', input: { command: 'echo first; sleep 30', description: 'wait' } },
    { name: 'read', input: { file_path: 'over-budget.md' } },
    { name: 'mcp__personal_agent__task_create', input: {} },
  ];
  let next = 0;
  const { config, host, posts, stderr } = await fixture(t, {
    provider: { reply: 'done', toolCall: () => (script[next] ? { id: `call-${next}`, ...script[next++] } : null) },
    service: {
      tools: () => [{ name: 'task_create', description: 'Delegate', inputSchema: { type: 'object', properties: {} } }],
      call: () => ({ text: 'task t1 created' }),
      checkRouterTool({ tool }, { authority }) { checked.push([tool, authority]); return { reason: budget.check(tool) }; },
    },
  });
  const session = await connectDshSession(host, routerSpec(config));
  await session.request('session/open', { sessionId: 'router-session', ...ROUTE });
  await session.request('session/steer', { contentBlocks: [{ type: 'text', text: 'look around' }] });
  await session.request('session/wait', {}, 60_000);
  const answers = results(posts().at(-1).body);
  assert.equal(answers.length, 4, stderr());
  assert.doesNotMatch(answers[0], /budget|own tools/, 'within the budget');
  assert.match(answers[1], /may not sleep or wait; hand work that waits to a task \(task\(action=/);
  assert.match(answers[2], /used your own tools 2 times in this turn/);
  assert.match(answers[3], /task t1 created/, 'the Core tools stay usable at the cap');
  assert.deepEqual(checked, [['glob', 'router-token'], ['bash', 'router-token'], ['read', 'router-token']]);
  assert.deepEqual(session.events.filter(event => event.type === 'tool-end').map(event => event.failed), [false, true, true, false]);
  assert.deepEqual(session.events.filter(event => event.type === 'end').map(event => event.reason), [{ kind: 'completed' }]);

  // A limit the owner changes counts from the next call.
  budget.limit = 3;
  script.push({ name: 'read', input: { file_path: 'again.md' } });
  await session.request('session/steer', { contentBlocks: [{ type: 'text', text: 'once more' }] });
  await session.request('session/wait', {}, 60_000);
  assert.doesNotMatch(results(posts().at(-1).body).at(-1), /used your own tools/);

  // The token was for one connection.
  const { socket, token } = await host.connect({ ...routerSpec(config), owner: 'second' });
  assert.notEqual(token, session.token);
  const refused = new Promise(resolve => { let text = ''; socket.on('data', chunk => { text += chunk; }); socket.once('close', () => resolve(text)); });
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/bind', params: { token: session.token } })}\n`);
  assert.match(await refused, /unknown or used session token/);

  const compacted = await session.request('session/compact', {}, 60_000);
  assert.equal(typeof compacted.ok, 'boolean');
  assert.ok(compacted.message);
  await session.close();
});

test('task inputs join the running turn when the daemon says so, and otherwise before the run settles', live, async t => {
  const waiting = [];
  let held = 0;
  const { start, posts, provider, until } = await fixture(t, {
    provider: { reply: 'worked', hold: body => said(body).includes('hold this') && held++ === 0 },
    service: { call(tool) {
      assert.equal(tool, 'task_check');
      const lines = waiting.splice(0);
      return { text: lines.join('\n') || 'nothing new', data: { count: lines.length } };
    } },
  });
  const pushed = start('t1', 'hold this');
  await until(() => posts().length === 1);
  waiting.push('also do the other thing');
  pushed.checkInputs();
  await until(() => waiting.length === 0);
  provider.release();
  assert.equal((await pushed.done).error, null);
  assert.equal(posts().length, 2, 'one run, no second turn of the task');
  assert.match(said(posts()[1].body), /\[task input\] also do the other thing/);

  // Nobody says so: the run looks once before it ends.
  waiting.push('a late line');
  assert.equal((await start('t2', 'quick work').done).error, null);
  assert.equal(posts().length, 4);
  assert.match(said(posts()[3].body), /\[task input\] a late line/);
});

test('a session whose data DSH no longer has is lost, so the task starts again from its record', live, async t => {
  const { root, start, posts } = await fixture(t, { provider: { reply: 'worked' } });
  const { nativeSession } = await start('t1', 'first').done;
  fs.rmSync(path.join(root.dataDir, 'dsh', 'home', 'sessions'), { recursive: true });
  const again = await start('t1', 'second', { task: { native_session: nativeSession } }).done;
  assert.equal(again.sessionLost, true, again.error);
  assert.equal(posts().length, 1);
});

test('what a worker\'s subagents cost is the worker\'s', live, async t => {
  const { start, posts } = await fixture(t, { provider: { reply: 'worked', toolCall(body) {
    if (said(body).includes('child-probe') || said(body).includes('tool_result')) return null;
    return { name: 'subagent', input: { description: 'child', prompt: 'child-probe' } };
  } } });
  const result = await start('t1', 'delegate').done;
  assert.equal(result.error, null);
  assert.ok(posts().some(request => said(request.body).includes('child-probe')));
  assert.equal(result.usage.outputTokens, posts().length * 5);
  assert.equal(result.usage.inputTokens, posts().length * 7);
  assert.equal(result.text, 'worked');
});
