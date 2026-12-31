// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A worker turn as the client of the shared host: a stand-in host answers the
// connection. dsh-session.e2e.test.mjs has the real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import { closeDshHost, dshHost } from '../src/dsh-host/manager.mjs';
import { DSH_HOST_PROTOCOL, DSH_HOST_PROTOCOL_VERSION, DSH_SESSION_METHODS } from '../src/dsh-runtime.mjs';
import { WORKER_RUNTIMES, WorkerExecutor } from '../src/worker-executor.mjs';
import { recentTranscript } from '../src/worker-transcript.mjs';

const failure = (message, code) => ({ error: { code: -32603, message, data: { code } } });

// `answer(method, params, { emit, end })`: a reply, a promise of one, or
// undefined for {}.
function fixture(t, answer = () => undefined) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-'));
  const config = { dataDir, workspace: dataDir, connectors: [] };
  const specs = [], calls = [];
  dshHost(config).connect = async (spec) => {
    specs.push(spec);
    const [client, server] = duplexPair();
    const send = frame => server.writable && server.write(`${JSON.stringify(frame)}\n`);
    let id = null;
    const emit = (type, data) => send({ method: 'session/event', params: { sessionId: id, type, ...data } });
    server.on('error', () => {});
    server.on('end', () => server.end());
    server.on('data', async (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const { id: request, method, params } = JSON.parse(line);
        calls.push([method, params]);
        if (params.sessionId) id = params.sessionId;
        const reply = await answer(method, params, { emit, end: () => client.destroy(new Error('disconnected')) })
          ?? (method === 'session/bind' ? { protocol: DSH_HOST_PROTOCOL, version: DSH_HOST_PROTOCOL_VERSION, methods: DSH_SESSION_METHODS }
            : method === 'session/transcript' ? { entries: [{ role: 'input', text: 'do it' }, { role: 'tool', name: 'bash', args: { command: 'ls' } }, { role: 'worker', text: 'done' }] } : {});
        send({ id: request, ...(reply.error ? reply : { result: reply }) });
      }
    });
    return { socket: client, token: 'one-use' };
  };
  t.after(async () => { await closeDshHost(config); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const executor = new WorkerExecutor({ config });
  const sessions = [];
  const start = (task = {}, options = {}) => executor.start({ prompt: 'do it', authority: 'token', onSession: id => sessions.push(id), ...options,
    task: { id: 't1', runtime: 'dsh', workdir: path.join(dataDir, 'work'), session_id: 'own-id', model: 'p/m', effort: 'high', ...task } });
  const methods = () => calls.map(([method]) => method);
  return { config, dataDir, executor, start, specs, calls, methods, sessions };
}
const completes = (method, _params, { emit }) => {
  if (method !== 'session/wait') return;
  emit('text', { text: 'on it' });
  emit('usage', { usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2 } });
  emit('usage', { usage: { inputTokens: 1, outputTokens: 3, reasoningTokens: 1 } });
  emit('text', { text: 'finished' });
  emit('end', { reason: { kind: 'completed' } });
};

test('a turn opens the task\'s session, reports its last words and all it cost, and keeps what was said', async (t) => {
  const { executor, start, specs, calls, methods, sessions } = fixture(t, completes);
  assert.ok(WORKER_RUNTIMES.includes('dsh'));
  const result = await start().done;
  assert.deepEqual(result, { text: 'finished', error: null, nativeSession: 'own-id', transient: false,
    usage: { inputTokens: 15, outputTokens: 5, reasoningTokens: 1 } });
  assert.deepEqual(sessions, ['own-id']);
  assert.equal(specs[0].owner, 'task:t1');
  assert.equal(specs[0].authority, 'token');
  assert.deepEqual(methods(), ['session/bind', 'session/open', 'session/steer', 'session/wait', 'session/transcript']);
  assert.deepEqual(calls[1][1], { sessionId: 'own-id', provider: 'p', model: 'm', reasoningEffort: 'high' });
  // Read later by another runtime\'s worker, whether or not DSH still runs.
  const file = executor.transcriptFile('dsh', 't1', 'own-id');
  assert.deepEqual(recentTranscript(file, 'dsh'), [{ role: 'input', text: 'do it' },
    { role: 'tool', text: 'bash {"command":"ls"}' }, { role: 'worker', text: 'done' }]);
  assert.equal(executor.transcriptFile('dsh', 't1', 'another'), null);
  assert.equal(executor.sessionState({ id: 't1', runtime: 'dsh', native_session: 'own-id' }), 'kept');
});

test('a turn that did not complete is never a success, and says what the provider said', async (t) => {
  let reason = null;
  const { start } = fixture(t, (method, _params, { emit }) => { if (method === 'session/wait' && reason) emit('end', { reason }); });
  assert.match((await start().done).error, /missing terminal event/);
  for (const kind of ['aborted', 'max-tokens']) {
    reason = { kind };
    assert.equal((await start().done).error, `dsh turn ended: ${kind}`);
  }
  reason = { kind: 'error', message: 'slow down', status: 429 };
  const limited = await start().done;
  assert.deepEqual([limited.error, limited.transient], ['slow down', true]);
});

test('a stored session that is gone or not this task\'s any more is lost; any other failure is not', async (t) => {
  let reply = failure('Session owner changed', 'SESSION_LOST');
  const { start, methods, dataDir, config } = fixture(t, method => (method === 'session/resume' ? reply : undefined));
  const { assembleWorkerPolicy } = await import('../src/conversation-policy.mjs');
  fs.mkdirSync(path.join(dataDir, 'workers', 't1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'workers', 't1', 'worker-policy.md'), assembleWorkerPolicy(config, { runtime: 'dsh' }));
  const lost = await start({ native_session: 'stored' }).done;
  assert.equal(lost.sessionLost, true);
  assert.ok(!methods().includes('session/steer'));
  reply = failure('boom', 'OTHER');
  const broken = await start({ native_session: 'stored' }).done;
  assert.deepEqual([broken.error, broken.sessionLost], ['boom', undefined]);
});

test('a session left by a turn that was cut off does not block the task', async (t) => {
  const { start } = fixture(t, (method, params, tools) => (method === 'session/open' && params.sessionId === 'own-id'
    ? failure('Session identity already exists', 'SESSION_EXISTS') : completes(method, params, tools)));
  const result = await start().done;
  assert.equal(result.error, null);
  assert.notEqual(result.nativeSession, 'own-id');
});

test('a stop ends the turn in place, then the connection, and nothing it said is lost', async (t) => {
  let settle;
  const { start, methods } = fixture(t, (method, _params, { emit }) => {
    if (method === 'session/cancel') { emit('end', { reason: { kind: 'aborted' } }); settle({}); }
    if (method !== 'session/wait') return undefined;
    emit('text', { text: 'half' });
    return new Promise(resolve => { settle = resolve; });
  });
  const handle = start();
  while (!settle) await new Promise(resolve => setTimeout(resolve, 5));
  handle.checkInputs();
  handle.stop();
  const result = await handle.done;
  assert.deepEqual([result.error, result.text, result.transient], ['stopped', 'half', false]);
  assert.deepEqual(methods().slice(-3), ['session/check-inputs', 'session/cancel', 'session/transcript']);

  // One that does not answer is let go all the same.
  const deaf = fixture(t, method => (method === 'session/wait' ? new Promise(() => {}) : undefined));
  const stuck = deaf.start();
  while (!deaf.methods().includes('session/wait')) await new Promise(resolve => setTimeout(resolve, 5));
  stuck.stop();
  assert.equal((await stuck.done).error, 'stopped');
});

test('a host lost mid-turn fails the turn', async (t) => {
  const { start } = fixture(t, (method, _params, { end }) => { if (method === 'session/wait') { end(); return new Promise(() => {}); } return undefined; });
  assert.match((await start().done).error, /disconnected/);
});
