// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The OVSA sessions plugin (SPEC §5.6): the bind table, the `agent/created`
// role correction, decoration, the router budget guard, and release sealing.
// The live tool surface is pinned separately (`dsh-tool-surface.test.mjs`);
// this file exercises the parts a fake DSH context can drive deterministically.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { apply, normalizeBindSpec } from '../src/dsh-plugin/index.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function eventsStub({ subscribed = false } = {}) {
  let on = subscribed;
  const published = [];
  return {
    published,
    subscribe() { on = true; return on; },
    setSubscribed(value) { on = value === true; return on; },
    isSubscribed() { return on; },
    notify(method, params) {
      if (!on) return { ok: false, reason: 'not_subscribed' };
      published.push({ method, params });
      return { ok: true };
    },
  };
}

function modulesStub(events = eventsStub()) {
  return {
    createMcpToolDefinition: (ctx, options) => ({ ...options, owner: ctx }),
    skillFilesystem: { name: 'skill-filesystem', inject: ['skills'], apply() {} },
    events,
  };
}

function makeAgent({ id, origin = 'root', parentSession = null }) {
  const registered = [];
  const guards = [];
  const sections = [];
  const plugins = [];
  const session = { id, header: { origin, parentSession, cwd: '/workspace' } };
  const agent = {
    id, status: 'idle', session,
    ctx: {
      tools: {
        guard(fn) { guards.push(fn); return () => {}; },
        register(definition) { registered.push(definition); return () => {}; },
        get() { return undefined; },
      },
      systemPrompt: { section(section) { sections.push(section); return () => {}; } },
      plugin(module, config) {
        plugins.push({ module, config });
        return { await: async () => ({}) };
      },
    },
  };
  return { agent, registered, guards, sections, plugins };
}

async function harness(t, {
  tools = [{ name: 'task_report', description: 'report', inputSchema: { type: 'object' } }],
  service = null,
  events = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-dsh-plugin-'));
  const api = await startActionApi({
    socketPath: localSocketPath(dir),
    logger,
    service: service ?? { tools: () => tools },
  });
  const eventsHub = events ?? eventsStub();
  const services = new Map([['ovsaDshModules', modulesStub(eventsHub)]]);
  services.set('agents', { get: id => live.get(id) });
  const workingDirectories = new Map();
  services.set('workingDirectory', {
    async set(agent, directory) {
      workingDirectories.set(agent.id, directory);
      agent.session.header.cwd = directory;
      return directory;
    },
  });
  const handlers = new Map();
  const live = new Map();
  const recorded = new Map();
  const selections = [];
  const drained = [];
  services.set('subagents', { async drainDescendants(agents) { drained.push(agents); } });
  services.set('permissionPresets', { set(session, preset) { session.permissionPreset = preset; } });
  const ctx = {
    agents: { get: id => live.get(id) },
    agentPresets: {
      presetForSession: session => recorded.get(session.id) ?? null,
      async select(agent, preset) {
        selections.push([agent.id, preset]);
        recorded.set(agent.id, preset);
        return preset;
      },
    },
    get(name) { return services.get(name); },
    provide(name, value) { services.set(name, value); return () => {}; },
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
  };
  await apply(ctx);
  t.after(async () => { await stopActionApi(api); fs.rmSync(dir, { recursive: true, force: true }); });
  const dispatch = async (event, ...args) => {
    const results = [];
    for (const handler of handlers.get(event) ?? []) results.push(await handler(...args));
    return results;
  };
  const sessions = ctx.get('ovsaSessions');
  const spec = (role, overrides = {}) => ({
    role, owner: `task:${role}`, policy: `${role.toUpperCase()} POLICY marker`,
    cwd: '/workspace', skillDirs: [path.join(dir, 'skills')],
    socketPath: localSocketPath(dir), authority: `${role}-authority`, ...overrides,
  });
  return { ctx, sessions, dispatch, live, recorded, selections, drained, workingDirectories, spec, dir, events: eventsHub };
}

test('bind validates the spec, refuses duplicates, and must precede the session', async t => {
  const h = await harness(t);
  assert.deepEqual(h.sessions.bind({ sessionId: 's1', spec: h.spec('router') }), { sessionId: 's1', role: 'router' });
  assert.equal(h.sessions.size, 1);
  assert.throws(() => h.sessions.bind({ sessionId: 's1', spec: h.spec('worker') }), /already bound/);
  assert.throws(() => h.sessions.bind({ sessionId: '' , spec: h.spec('worker') }), /non-empty sessionId/);
  assert.throws(() => h.sessions.bind({ sessionId: 's2', spec: h.spec('manager') }), /role router or worker/);
  assert.throws(() => h.sessions.bind({ sessionId: 's2', spec: h.spec('worker', { policy: '' }) }), /non-empty policy/);
  assert.throws(() => h.sessions.bind({ sessionId: 's2', spec: h.spec('worker', { skillDirs: 'x' }) }), /skillDirs/);
  // A session the native server already owns cannot change role in place.
  h.live.set('s3', makeAgent({ id: 's3' }).agent);
  assert.throws(() => h.sessions.bind({ sessionId: 's3', spec: h.spec('worker') }), /already exists/);
  // Authority is normalized into the closure and resolves the working directory.
  const rec = h.sessions.get('s1');
  assert.equal(rec.spec.cwd, '/workspace');
  assert.equal(rec.spec.authority, 'router-authority');
  assert.equal(normalizeBindSpec(h.spec('worker', { cwd: 'rel' })).cwd, path.resolve('rel'));
});

test('an unbound root session is refused and never runs (0.3.0 keeps the id registered)', async t => {
  const h = await harness(t);
  await assert.rejects(
    h.dispatch('agent/created', { agent: makeAgent({ id: 'root' }).agent, source: 'startup' }),
    /refusing to create unbound root session/,
  );
});

test('a fresh router moves onto its preset; a fresh worker stays on the default', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'router', spec: h.spec('router') });
  h.sessions.bind({ sessionId: 'worker', spec: h.spec('worker') });
  // The native server records the registry default before the hook runs.
  h.recorded.set('router', 'ovsa-worker');
  h.recorded.set('worker', 'ovsa-worker');

  const router = makeAgent({ id: 'router' });
  await h.dispatch('agent/created', { agent: router.agent, source: 'startup' });
  assert.deepEqual(h.selections, [['router', 'ovsa-router']]);
  assert.ok(router.sections.some(section => section.name === 'ovsa-policy' && section.text === 'ROUTER POLICY marker'));
  assert.equal(router.guards.length, 1);
  assert.equal(h.workingDirectories.get('router'), '/workspace');
  assert.deepEqual(router.registered.map(tool => tool.name), ['mcp__personal_agent__task_report']);
  assert.deepEqual(router.plugins[0].config, {
    includeDefaultRoots: false, customSkillDirs: [path.join(h.dir, 'skills')], watch: false,
  });
  assert.equal(router.plugins[0].module.name, 'skill-filesystem');
  assert.equal(router.agent.session.permissionPreset, 'danger-full-access');

  const worker = makeAgent({ id: 'worker' });
  await h.dispatch('agent/created', { agent: worker.agent, source: 'startup' });
  assert.deepEqual(h.selections, [['router', 'ovsa-router']], 'a worker needs no select');
  assert.equal(h.workingDirectories.get('worker'), '/workspace');
});

test('a bound session is moved to the bind cwd before it is decorated', async t => {
  const h = await harness(t);
  const taskDir = path.join(h.dir, 'tasks', 't24');
  fs.mkdirSync(taskDir, { recursive: true });
  h.sessions.bind({ sessionId: 'worker', spec: h.spec('worker', { cwd: taskDir }) });
  const worker = makeAgent({ id: 'worker' });
  await h.dispatch('agent/created', { agent: worker.agent, source: 'startup' });
  assert.equal(h.workingDirectories.get('worker'), taskDir);
  assert.equal(worker.agent.session.header.cwd, taskDir);
});

test('resume never selects: a missing or mismatched recorded preset is refused', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'missing-router', spec: h.spec('router') });
  h.sessions.bind({ sessionId: 'missing-worker', spec: h.spec('worker') });
  h.sessions.bind({ sessionId: 'mismatch', spec: h.spec('worker') });
  h.sessions.bind({ sessionId: 'match', spec: h.spec('router') });
  h.recorded.set('mismatch', 'ovsa-router');
  h.recorded.set('match', 'ovsa-router');

  // A session without a preset record is never adopted onto the ledger role.
  for (const id of ['missing-router', 'missing-worker']) {
    await assert.rejects(
      h.dispatch('agent/created', { agent: makeAgent({ id }).agent, source: 'resume' }),
      /has no stored preset/,
    );
    assert.equal(h.sessions.get(id).agent, null);
  }
  assert.deepEqual(h.selections, [], 'no-record resume refuses before any select');

  await assert.rejects(
    h.dispatch('agent/created', { agent: makeAgent({ id: 'mismatch' }).agent, source: 'resume' }),
    /stored preset ovsa-router is not ovsa-worker/,
  );
  assert.deepEqual(h.selections, []);
  assert.equal(h.sessions.get('mismatch').agent, null);

  const ok = makeAgent({ id: 'match' });
  await h.dispatch('agent/created', { agent: ok.agent, source: 'resume' });
  assert.deepEqual(h.selections, []);
  assert.ok(ok.guards.length === 1);
});

test('a subagent is decorated from its parent bind, read-only', async t => {
  const h = await harness(t, { tools: [
    { name: 'task_report', description: 'report', inputSchema: { type: 'object' } },
    { name: 'send_message', description: 'deliver', inputSchema: { type: 'object' } },
  ] });
  h.sessions.bind({ sessionId: 'parent', spec: h.spec('worker') });
  const child = makeAgent({ id: 'child', origin: 'subagent', parentSession: 'parent' });
  await h.dispatch('agent/created', { agent: child.agent, source: 'startup' });
  // Read-only withholds delivery: the tool is absent, not merely refused.
  assert.deepEqual(child.registered.map(tool => tool.name), ['mcp__personal_agent__task_report']);
  assert.ok(child.sections.some(section => section.text === 'WORKER POLICY marker'));
  assert.equal(h.workingDirectories.get('child'), '/workspace');
  assert.equal(h.selections.length, 0, 'a subagent inherits the preset, never selects one');

  const orphan = makeAgent({ id: 'orphan', origin: 'subagent', parentSession: 'unknown' });
  await assert.rejects(h.dispatch('agent/created', { agent: orphan.agent, source: 'startup' }), /unknown subagent owner/);
});

test('a reused session’s MCP closure takes the authority of the current turn', async t => {
  const calls = [];
  let current = 'worker-authority-1';
  const h = await harness(t, {
    service: {
      tools: ({ authority }) => {
        calls.push(['tools', authority]);
        return [{ name: 'task_report', description: 'report', inputSchema: { type: 'object' } }];
      },
      async call(tool, input, { authority }) {
        calls.push(['call', tool, authority]);
        if (authority !== current) throw new Error(`authority ${authority} is not current`);
        return { text: 'reported' };
      },
    },
  });
  h.sessions.bind({ sessionId: 'worker', spec: h.spec('worker', { authority: 'worker-authority-1' }) });
  const worker = makeAgent({ id: 'worker' });
  await h.dispatch('agent/created', { agent: worker.agent, source: 'startup' });
  const tool = worker.registered[0];
  const execution = { signal: new AbortController().signal, name: tool.rawName };
  assert.deepEqual(await tool.call({}, execution), { content: [{ type: 'text', text: 'reported' }] });

  // The daemon revokes turn 1's token when the turn ends and mints a new one;
  // the reused session must present the new one without being recreated.
  current = 'worker-authority-2';
  assert.deepEqual(await tool.call({}, execution), {
    content: [{ type: 'text', text: 'authority worker-authority-1 is not current' }], isError: true,
  });
  assert.deepEqual(
    h.sessions.setAuthority({ sessionId: 'worker', authority: 'worker-authority-2' }),
    { sessionId: 'worker', authority: 'current' },
  );
  assert.equal(h.sessions.get('worker').authority, 'worker-authority-2');
  assert.deepEqual(await tool.call({}, execution), { content: [{ type: 'text', text: 'reported' }] });
  assert.deepEqual(calls.filter(([kind]) => kind === 'call').slice(-2),
    [['call', 'task_report', 'worker-authority-1'], ['call', 'task_report', 'worker-authority-2']]);
  // A subagent sharing the parent bind sees the same moved endpoint.
  const child = makeAgent({ id: 'child', origin: 'subagent', parentSession: 'worker' });
  await h.dispatch('agent/created', { agent: child.agent, source: 'startup' });
  await child.registered[0].call({}, execution);
  assert.deepEqual(calls.at(-1), ['call', 'task_report', 'worker-authority-2']);
});

test('authority refresh is refused for an unknown or sealed session and an empty token', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'router', spec: h.spec('router') });
  h.recorded.set('router', 'ovsa-worker');
  await h.dispatch('agent/created', { agent: makeAgent({ id: 'router' }).agent, source: 'startup' });
  assert.throws(() => h.sessions.setAuthority({ sessionId: '', authority: 'x' }), /non-empty sessionId/);
  assert.throws(() => h.sessions.setAuthority({ sessionId: 'unknown', authority: 'x' }), /not bound/);
  assert.throws(() => h.sessions.setAuthority({ sessionId: 'router', authority: ' ' }), /non-empty authority/);
  await h.sessions.release('router');
  assert.throws(() => h.sessions.setAuthority({ sessionId: 'router', authority: 'x' }), /sealed/);
});

test('the router budget allows six local work calls per turn and never replenishes on steer', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'router', spec: h.spec('router') });
  h.sessions.bind({ sessionId: 'worker', spec: h.spec('worker') });
  h.recorded.set('router', 'ovsa-worker');
  h.recorded.set('worker', 'ovsa-worker');
  const router = makeAgent({ id: 'router' });
  await h.dispatch('agent/created', { agent: router.agent, source: 'startup' });
  const guard = router.guards[0];
  for (let call = 0; call < 6; call += 1) {
    assert.equal(guard({ name: 'read', arguments: { path: '/x' } }), undefined, `call ${call + 1} is allowed`);
  }
  assert.match(guard({ name: 'bash', arguments: { command: 'ls' } }), /used your own tools 6 times/);
  // A new turn is a new budget; more input in the same turn is not.
  await h.dispatch('session/event', { id: 'router' }, { type: 'user/message' });
  assert.match(guard({ name: 'bash', arguments: { command: 'ls' } }), /used your own tools 6 times/);
  await h.dispatch('session/event', { id: 'router' }, { type: 'turn/start' });
  assert.equal(guard({ name: 'bash', arguments: { command: 'ls' } }), undefined);
  // The router's own shell may not wait; a worker's may.
  assert.match(guard({ name: 'bash', arguments: { command: 'sleep 5' } }), /may not sleep or wait/);
  assert.equal(guard({ name: 'read_image', arguments: { path: '/x.png' } }), undefined);

  const worker = makeAgent({ id: 'worker' });
  await h.dispatch('agent/created', { agent: worker.agent, source: 'startup' });
  for (let call = 0; call < 20; call += 1) {
    assert.equal(worker.guards[0]({ name: 'bash', arguments: { command: 'sleep 1' } }), undefined);
  }
});

test('release seals a session, drains descendants, and refuses every later call', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'router', spec: h.spec('router') });
  h.recorded.set('router', 'ovsa-worker');
  const router = makeAgent({ id: 'router' });
  await h.dispatch('agent/created', { agent: router.agent, source: 'startup' });
  const guard = router.guards[0];
  assert.equal(guard({ name: 'read', arguments: { path: '/x' } }), undefined);
  assert.deepEqual(await h.sessions.release('router'), { sealed: true });
  assert.deepEqual(h.drained, [[router.agent]]);
  // Sealing is immediate and monotonic.
  assert.equal(guard({ name: 'read', arguments: { path: '/x' } }), 'OVSA task authority ended');
  assert.deepEqual(await h.sessions.release('router'), { sealed: true }, 'release is idempotent');
  // A sealed session cannot be resumed back into service.
  await assert.rejects(
    h.dispatch('agent/created', { agent: makeAgent({ id: 'router' }).agent, source: 'resume' }),
    /is sealed/,
  );
  assert.throws(() => h.sessions.release('unknown'), /not bound/);
});

test('abandon rolls back an unopened bind so the same id can be bound again', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 's1', spec: h.spec('worker') });
  assert.deepEqual(await h.sessions.abandon('s1'), { sessionId: 's1', abandoned: true });
  assert.equal(h.sessions.size, 0);
  // The failed create/resume may be retried with the same id.
  assert.deepEqual(h.sessions.bind({ sessionId: 's1', spec: h.spec('worker') }),
    { sessionId: 's1', role: 'worker' });
  // Abandon is idempotent and an unknown id is not an error: the rollback must
  // survive a process that already recycled.
  assert.deepEqual(await h.sessions.abandon('s1'), { sessionId: 's1', abandoned: true });
  assert.deepEqual(await h.sessions.abandon('s1'), { sessionId: 's1', abandoned: false });
  await assert.rejects(h.sessions.abandon(''), /non-empty sessionId/);
});

test('abandon seals instead of removing a bind whose agent exists', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 'router', spec: h.spec('router') });
  h.recorded.set('router', 'ovsa-worker');
  const router = makeAgent({ id: 'router' });
  await h.dispatch('agent/created', { agent: router.agent, source: 'startup' });
  const guard = router.guards[0];
  assert.equal(guard({ name: 'read', arguments: { path: '/x' } }), undefined);

  assert.deepEqual(await h.sessions.abandon('router'), { sessionId: 'router', abandoned: false, sealed: true });
  assert.equal(h.sessions.get('router').closed, true, 'the record stays so late calls stay refused');
  assert.equal(guard({ name: 'read', arguments: { path: '/x' } }), 'OVSA task authority ended');
  assert.throws(() => h.sessions.bind({ sessionId: 'router', spec: h.spec('worker') }), /already bound/);
  assert.deepEqual(h.drained, [[router.agent]]);
});

test('a bind retried with the same attempt is idempotent', async t => {
  const h = await harness(t);
  assert.deepEqual(h.sessions.bind({ sessionId: 's1', attempt: 'attempt-1', spec: h.spec('worker') }),
    { sessionId: 's1', role: 'worker' });
  assert.deepEqual(h.sessions.bind({ sessionId: 's1', attempt: 'attempt-1', spec: h.spec('worker') }),
    { sessionId: 's1', role: 'worker', reused: true },
    'the lost answer can be retried without reserving a second record');
  assert.throws(
    () => h.sessions.bind({ sessionId: 's1', attempt: 'attempt-1', spec: h.spec('worker', { policy: 'different' }) }),
    /conflicts with its bound spec/,
  );
  assert.throws(
    () => h.sessions.bind({ sessionId: 's1', attempt: 'attempt-2', spec: h.spec('worker') }),
    /already bound/,
    'another live attempt is not a retry',
  );
});

test('an abandoned attempt leaves a tombstone that refuses its late bind', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 's1', attempt: 'attempt-1', spec: h.spec('worker') });
  assert.deepEqual(await h.sessions.abandon('s1', 'attempt-1'), { sessionId: 's1', abandoned: true });
  assert.throws(
    () => h.sessions.bind({ sessionId: 's1', attempt: 'attempt-1', spec: h.spec('worker') }),
    /was abandoned/,
    'a request that lost the race with its own rollback must not resurrect the id',
  );
  // A fresh lease is a fresh attempt and may bind the same id at once.
  assert.deepEqual(h.sessions.bind({ sessionId: 's1', attempt: 'attempt-2', spec: h.spec('worker') }),
    { sessionId: 's1', role: 'worker' });
});

test('an abandon for an unknown session still fences the attempt it rolled back', async t => {
  const h = await harness(t);
  // The bind request may still be in flight when the client gives up on it.
  assert.deepEqual(await h.sessions.abandon('late', 'attempt-late'), { sessionId: 'late', abandoned: false });
  assert.throws(
    () => h.sessions.bind({ sessionId: 'late', attempt: 'attempt-late', spec: h.spec('worker') }),
    /was abandoned/,
    'the late request must not reserve an id its own rollback already released',
  );
  assert.deepEqual(h.sessions.bind({ sessionId: 'late', attempt: 'attempt-next', spec: h.spec('worker') }),
    { sessionId: 'late', role: 'worker' });
});

test('an abandon from an older attempt never removes the newer bind', async t => {
  const h = await harness(t);
  h.sessions.bind({ sessionId: 's1', attempt: 'attempt-new', spec: h.spec('worker') });
  assert.deepEqual(await h.sessions.abandon('s1', 'attempt-old'),
    { sessionId: 's1', abandoned: false, stale: true });
  assert.equal(h.sessions.get('s1').attempt, 'attempt-new');
  assert.deepEqual(await h.sessions.abandon('s1', 'attempt-new'), { sessionId: 's1', abandoned: true });
});

test('the plugin refuses a modules service without the event notify hub', async () => {
  const services = new Map([['ovsaDshModules', {
    createMcpToolDefinition: () => ({}),
    skillFilesystem: { apply() {} },
  }]]);
  await assert.rejects(
    () => apply({ get: name => services.get(name) }),
    /event notify service/,
  );
});

test('a bound root session emits OVSA events with contiguous seq; drops and status consume none', async t => {
  const h = await harness(t, { events: eventsStub({ subscribed: true }) });
  h.sessions.bind({ sessionId: 'worker', spec: h.spec('worker') });
  const session = makeAgent({ id: 'worker' }).agent.session;
  h.live.set('worker', h.live.get('worker') ?? makeAgent({ id: 'worker' }).agent);
  // turn/start resets the budget but is dropped from the wire and takes no seq.
  await h.dispatch('session/event', session, { type: 'turn/start', seq: 0, data: { turn: 1 } });
  await h.dispatch('session/event', session, { type: 'user/message', seq: 1, data: { id: 'u1' } });
  await h.dispatch('session/event', session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
  });
  await h.dispatch('session/event', session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } });
  const published = h.events.published;
  assert.deepEqual(published.map(entry => [entry.method, entry.params.seq, entry.params.sourceSeq, entry.params.type]), [
    ['ovsa/session/event', 1, 1, 'user/message'],
    ['ovsa/session/event', 2, 2, 'assistant/message'],
    ['ovsa/session/event', 3, 3, 'turn/end'],
  ]);
  assert.deepEqual(published[1].params, {
    sessionId: 'worker', seq: 2, sourceSeq: 2, turnId: null, type: 'assistant/message',
    payload: { text: 'hi', reasoning: '', usage: { inputTokens: 2, outputTokens: 3 } },
  });
  // agent/status becomes seq-less OVSA status for the bound root only.
  await h.dispatch('agent/status', { agent: { session }, status: 'running' });
  assert.deepEqual(published.at(-1), {
    method: 'ovsa/session/status', params: { sessionId: 'worker', status: 'running' },
  });
  await h.dispatch('agent/status', { agent: { session: { id: 'ghost', header: { origin: 'root' } } }, status: 'idle' });
  await h.dispatch('agent/status', { agent: { session: { id: 'worker', header: { origin: 'subagent' } } }, status: 'idle' });
  await h.dispatch('session/event', { id: 'ghost', header: { origin: 'root' } }, { type: 'user/message', seq: 4, data: { id: 'u2' } });
  await h.dispatch('session/event', { id: 'worker', header: { origin: 'subagent' } }, { type: 'user/message', seq: 5, data: { id: 'u3' } });
  assert.equal(published.length, 4, 'unbound and subagent notifications were not emitted');
  // Unsubscribed: no allocation and no write; the counter resumes where it was.
  h.events.setSubscribed(false);
  await h.dispatch('session/event', session, { type: 'user/message', seq: 6, data: { id: 'u4' } });
  assert.equal(published.length, 4);
  h.events.setSubscribed(true);
  await h.dispatch('session/event', session, { type: 'user/message', seq: 7, data: { id: 'u5' } });
  assert.equal(published.at(-1).params.seq, 4);
  // Sealing suppresses late events; a later fresh bind restarts seq at 1.
  await h.sessions.release('worker');
  await h.dispatch('session/event', session, { type: 'user/message', seq: 8, data: { id: 'u6' } });
  assert.equal(published.length, 5);
  h.sessions.bind({ sessionId: 'worker2', spec: h.spec('worker') });
  await h.sessions.abandon('worker2');
  h.sessions.bind({ sessionId: 'worker2', spec: h.spec('worker') });
  const fresh = makeAgent({ id: 'worker2' }).agent.session;
  await h.dispatch('session/event', fresh, { type: 'user/message', seq: 9, data: { id: 'u7' } });
  assert.deepEqual(published.at(-1).params, {
    sessionId: 'worker2', seq: 1, sourceSeq: 9, turnId: null, type: 'user/message', payload: { id: 'u7' },
  });
});
