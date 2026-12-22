// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the OVSA sessions plugin (SPEC §5.6): bind-table fences,
// the per-session working directory, the resume preset refusal, the authority
// a reused session presents, and the tool-call budget carried with the tool
// surface. One fake DSH context drives the real plugin; no DSH process runs.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { apply } from '../src/dsh-plugin/index.mjs';
import { checkProperty, makeRng } from './fixtures/dsh-property-gen.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

const eventsStub = {
  isSubscribed: () => false,
  notify: () => ({ ok: false, reason: 'not_subscribed' }),
};

function modulesStub() {
  return {
    createMcpToolDefinition: (ctx, options) => ({ ...options, owner: ctx }),
    skillFilesystem: { name: 'skill-filesystem', inject: ['skills'], apply() {} },
    events: eventsStub,
  };
}

function makeAgent({ id, origin = 'root', parentSession = null, cwd = '/workspace', order = null }) {
  const registered = [];
  const sections = [];
  const plugins = [];
  const session = { id, header: { origin, parentSession, cwd } };
  const agent = {
    id,
    status: 'idle',
    session,
    order,
    ctx: {
      tools: {
        guard() { return () => {}; },
        register(definition) { order?.push('tool'); registered.push(definition); return () => {}; },
        get() { return undefined; },
      },
      systemPrompt: { section(section) { order?.push('prompt'); sections.push(section); return () => {}; } },
      plugin(module, config) { order?.push('skill'); plugins.push({ module, config }); return { await: async () => ({}) }; },
    },
  };
  return { agent, registered, sections, plugins };
}

async function pluginHarness(t, { tools = () => [], call = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-dsh-property-'));
  const api = await startActionApi({
    socketPath: localSocketPath(dir),
    logger: quiet,
    service: {
      tools: ({ authority }) => tools(authority),
      call: call ?? (async () => ({ text: 'ok' })),
    },
  });
  const services = new Map();
  const live = new Map();
  const recorded = new Map();
  const selections = [];
  const workingDirectories = new Map();
  const drained = [];
  const order = [];
  services.set('ovsaDshModules', modulesStub());
  services.set('agents', { get: (id) => live.get(id) });
  services.set('workingDirectory', {
    async set(agent, directory) {
      agent.order?.push('cwd');
      order.push('cwd');
      workingDirectories.set(agent.id, directory);
      agent.session.header.cwd = directory;
      return directory;
    },
  });
  services.set('subagents', { async drainDescendants(agents) { drained.push(agents); } });
  services.set('permissionPresets', { set(session, preset) { session.permissionPreset = preset; } });
  const handlers = new Map();
  const agentPresets = {
    presetForSession: (session) => recorded.get(session.id) ?? null,
    async select(agent, preset) {
      order.push('select');
      selections.push([agent.id, preset]);
      recorded.set(agent.id, preset);
      return preset;
    },
  };
  const ctx = {
    agents: { get: (id) => live.get(id) },
    agentPresets,
    get(name) { return services.get(name); },
    provide(name, value) { services.set(name, value); return () => {}; },
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
  };
  await apply(ctx);
  t.after(async () => {
    await stopActionApi(api);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dispatch = async (event, ...args) => {
    const results = [];
    for (const handler of handlers.get(event) ?? []) results.push(await handler(...args));
    return results;
  };
  const spec = (role, overrides = {}) => ({
    role,
    owner: `task:${role}`,
    policy: `${role.toUpperCase()} POLICY`,
    cwd: '/workspace',
    skillDirs: [path.join(dir, 'skills')],
    socketPath: localSocketPath(dir),
    authority: `${role}-authority`,
    ...overrides,
  });
  return {
    ctx, dir, sessions: ctx.get('ovsaSessions'), dispatch, live, recorded, selections,
    workingDirectories, drained, order, spec,
  };
}

let sessionCounter = 0;
function nextSession(prefix) {
  sessionCounter += 1;
  return `${prefix}-${sessionCounter}`;
}

// ---- worker cwd --------------------------------------------------------------

test('property: a decorated session works in its bind cwd before anything else', async (t) => {
  const h = await pluginHarness(t, { tools: () => [{ name: 'task_report', description: 'report', inputSchema: { type: 'object' } }] });
  await checkProperty({
    name: 'worker cwd',
    seed: 0xc0de0000,
    runs: 24,
    gen: (rng) => ({
      role: rng.pick(['router', 'worker']),
      cwd: path.join('/tmp/ovsa', rng.pick(['a', 'b', 'deep/nested', 'with space']), rng.string('xyz', 1, 3)),
    }),
    shrink: (input) => [
      { ...input, cwd: '/tmp/ovsa/a' },
    ],
    async check({ role, cwd }) {
      const id = nextSession('cwd');
      h.sessions.bind({ sessionId: id, spec: h.spec(role, { cwd }) });
      const order = [];
      const agent = makeAgent({ id, order });
      h.order.length = 0;
      await h.dispatch('agent/created', { agent: agent.agent, source: 'startup' });
      assert.equal(path.resolve(h.workingDirectories.get(id)), path.resolve(cwd));
      assert.equal(agent.agent.session.header.cwd, path.resolve(cwd));
      const cwdIndex = order.indexOf('cwd');
      assert.ok(cwdIndex >= 0, 'the session is moved into its bind cwd');
      for (const later of ['skill', 'prompt', 'tool']) {
        const index = order.indexOf(later);
        if (index >= 0) assert.ok(cwdIndex < index, `the cwd move precedes ${later}`);
      }
      assert.ok(agent.sections.some((section) => section.name === 'ovsa-policy'));
      assert.ok(agent.registered.length >= 1, 'tools are registered after the cwd move');
    },
  });

  // Without the working-directory service a session cannot be moved: refuse
  // before any tool or prompt exists.
  const h2 = await pluginHarness(t);
  const id = nextSession('no-cwd');
  h2.sessions.bind({ sessionId: id, spec: h2.spec('worker', { cwd: '/tmp/elsewhere' }) });
  const original = h2.ctx.get('workingDirectory');
  h2.ctx.provide('workingDirectory', undefined);
  const agent = makeAgent({ id });
  await assert.rejects(h2.dispatch('agent/created', { agent: agent.agent, source: 'startup' }),
    /working-directory service is not mounted/);
  assert.equal(agent.registered.length, 0, 'no tool surface is built without a cwd');
  h2.ctx.provide('workingDirectory', original);
});

// ---- resume preset -----------------------------------------------------------

const PRESETS = [null, 'ovsa-router', 'ovsa-worker', 'some-other-preset'];

test('property: a resume is never repaired by selecting a preset', async (t) => {
  const h = await pluginHarness(t);
  await checkProperty({
    name: 'resume preset refusal',
    seed: 0x9e5e7000,
    runs: 30,
    gen: (rng) => ({
      role: rng.pick(['router', 'worker']),
      recorded: rng.pick(PRESETS),
      source: rng.pick(['startup', 'resume']),
    }),
    shrink: (input) => [
      { ...input, source: 'resume' },
      { ...input, recorded: null },
    ],
    async check({ role, recorded, source }) {
      const id = nextSession('preset');
      h.sessions.bind({ sessionId: id, spec: h.spec(role) });
      if (recorded !== null) h.recorded.set(id, recorded);
      const expected = role === 'router' ? 'ovsa-router' : 'ovsa-worker';
      const agent = makeAgent({ id });
      h.selections.length = 0;
      if (source === 'resume') {
        if (recorded !== expected) {
          // A missing record is refused with its own reason; a different
          // recorded preset is a mismatch. Both are refusals, never a select.
          await assert.rejects(h.dispatch('agent/created', { agent: agent.agent, source }),
            recorded === null ? /has no stored preset/ : /preset/);
          assert.deepEqual(h.selections, [], 'resume never selects a preset');
          assert.equal(h.sessions.get(id).agent, null);
        } else {
          await h.dispatch('agent/created', { agent: agent.agent, source });
          assert.deepEqual(h.selections, []);
          assert.equal(h.sessions.get(id).agent, agent.agent);
        }
        return;
      }
      await h.dispatch('agent/created', { agent: agent.agent, source });
      if (recorded === expected) assert.deepEqual(h.selections, []);
      else assert.deepEqual(h.selections, [[id, expected]], 'a fresh session moves onto its role preset');
    },
  });

  // A resume with no stored preset is refused with its own reason, before any
  // select could "repair" it.
  const id = nextSession('preset-missing');
  h.sessions.bind({ sessionId: id, spec: h.spec('worker') });
  await assert.rejects(
    h.dispatch('agent/created', { agent: makeAgent({ id }).agent, source: 'resume' }),
    /has no stored preset/,
  );
});

// ---- authority + tool budget -------------------------------------------------

test('property: a reused session presents the current authority and its tool budget', async (t) => {
  let currentAuthority = '';
  const calls = [];
  let rate = 0;
  let tools = [];
  const h = await pluginHarness(t, {
    tools: (authority) => tools.map((tool) => ({ ...tool, ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }), authority })),
    call: async (tool, input, { authority }) => {
      calls.push({ tool, authority });
      if (authority !== currentAuthority) throw new Error(`authority ${authority} is revoked`);
      return { text: 'ok' };
    },
  });

  await checkProperty({
    name: 'authority and tool budget',
    seed: 0xa0701000,
    runs: 20,
    gen: (rng) => {
      rate += 1;
      const tokens = Array.from({ length: rng.int(1, 4) }, () => `tok-${rate}-${rng.string('abcdef', 1, 4)}`);
      const toolList = Array.from({ length: rng.int(1, 3) }, (_value, index) => ({
        name: `tool-${index}`,
        description: 'd',
        inputSchema: { type: 'object' },
        ...(rng.bool(0.5) ? { timeoutMs: rng.int(0, 9_000) } : {}),
      }));
      return { tokens, toolList };
    },
    shrink: (input) => input.tokens.length > 1 ? [{ ...input, tokens: [input.tokens[0]] }] : [],
    async check({ tokens, toolList }) {
      const id = nextSession('authority');
      tools = toolList;
      currentAuthority = tokens[0];
      h.sessions.bind({ sessionId: id, spec: h.spec('worker', { authority: tokens[0] }) });
      const agent = makeAgent({ id });
      await h.dispatch('agent/created', { agent: agent.agent, source: 'startup' });

      // The tool surface carries the MCP budget exactly when the source has it.
      assert.equal(agent.registered.length, toolList.length);
      for (let i = 0; i < toolList.length; i += 1) {
        assert.equal(agent.registered[i].timeoutMs, toolList[i].timeoutMs);
      }

      const execution = { signal: new AbortController().signal, name: agent.registered[0].rawName };
      currentAuthority = tokens[0];
      await agent.registered[0].call({}, execution);
      assert.equal(calls.at(-1).authority, tokens[0]);
      for (const token of tokens.slice(1)) {
        currentAuthority = token;
        h.sessions.setAuthority({ sessionId: id, authority: token });
        await agent.registered[0].call({}, execution);
        assert.equal(calls.at(-1).authority, token, 'the reused closure presents the current turn token');
      }
      // A subagent shares the moved endpoint (read-only closure, same authority).
      const child = makeAgent({ id: nextSession('child'), origin: 'subagent', parentSession: id });
      await h.dispatch('agent/created', { agent: child.agent, source: 'startup' });
      await child.registered[0].call({}, execution);
      assert.equal(calls.at(-1).authority, tokens.at(-1), 'a subagent presents the parent session authority');

      // Refusals: unknown, sealed and empty token.
      assert.throws(() => h.sessions.setAuthority({ sessionId: '', authority: 'x' }), /non-empty sessionId/);
      assert.throws(() => h.sessions.setAuthority({ sessionId: 'unknown-session', authority: 'x' }), /not bound/);
      assert.throws(() => h.sessions.setAuthority({ sessionId: id, authority: ' ' }), /non-empty authority/);
      await h.sessions.release(id);
      assert.throws(() => h.sessions.setAuthority({ sessionId: id, authority: 'x' }), /sealed/);
    },
  });
});

// ---- bind/abandon attempt fence ---------------------------------------------

const ATTEMPTS = ['a1', 'a2', 'a3'];
const OPS = ['bind', 'abandon', 'release'];

function bindFenceCase(rng) {
  const ops = [];
  const length = rng.int(1, 8);
  for (let i = 0; i < length; i += 1) {
    ops.push({
      kind: rng.pick(OPS),
      attempt: rng.pick(ATTEMPTS),
      role: rng.pick(['router', 'worker']),
      specVariant: rng.pick(['same', 'other']),
    });
  }
  return { ops };
}

test('property: a bind-table fence only lets the newest attempt own a session', async (t) => {
  const h = await pluginHarness(t);
  await checkProperty({
    name: 'bind attempt fence',
    seed: 0xb1d00000,
    runs: 40,
    gen: bindFenceCase,
    shrink: (input) => {
      const candidates = [];
      for (let i = input.ops.length - 1; i >= 0; i -= 1) {
        candidates.push({ ops: [...input.ops.slice(0, i), ...input.ops.slice(i + 1)] });
      }
      return candidates;
    },
    async check({ ops }) {
      const id = nextSession('fence');
      let attempt = null;
      let closed = false;
      const abandoned = new Set();
      for (const op of ops) {
        if (op.kind === 'bind') {
          const spec = h.spec(op.role, op.specVariant === 'same' ? {} : { policy: 'OTHER POLICY' });
          const matches = attempt !== null && op.attempt === attempt;
          const called = h.sessions.bind.bind(h.sessions);
          if (attempt !== null) {
            if (matches) {
              if (closed) assert.throws(() => called({ sessionId: id, attempt: op.attempt, spec }), /sealed/);
              else if (!sameSpec(spec, h.sessions.get(id).spec)) {
                assert.throws(() => called({ sessionId: id, attempt: op.attempt, spec }), /conflicts/);
              } else {
                assert.deepEqual(called({ sessionId: id, attempt: op.attempt, spec }), {
                  sessionId: id, role: op.role, reused: true,
                });
              }
            } else {
              assert.throws(() => called({ sessionId: id, attempt: op.attempt, spec }), /already bound/);
            }
            continue;
          }
          if (abandoned.has(op.attempt)) {
            assert.throws(() => called({ sessionId: id, attempt: op.attempt, spec }), /was abandoned/);
            continue;
          }
          const bound = called({ sessionId: id, attempt: op.attempt, spec });
          attempt = op.attempt;
          h.recorded.set(id, op.role === 'router' ? 'ovsa-router' : 'ovsa-worker');
          assert.equal(bound.role, op.role);
          continue;
        }
        if (op.kind === 'abandon') {
          const result = await h.sessions.abandon(id, op.attempt);
          if (attempt === null) {
            abandoned.add(op.attempt);
            assert.equal(result.abandoned, false);
          } else if (op.attempt !== attempt) {
            assert.equal(result.stale, true, 'an older attempt cannot remove the newer bind');
            assert.ok(h.sessions.get(id), 'the newer bind survives a stale abandon');
          } else {
            assert.equal(result.abandoned, true);
            abandoned.add(op.attempt);
            attempt = null;
            assert.equal(h.sessions.get(id), undefined);
          }
          continue;
        }
        // release seals in place; an attempt cannot bind the same id again.
        if (attempt === null) {
          assert.throws(() => h.sessions.release(id), /not bound/);
          continue;
        }
        await h.sessions.release(id);
        closed = true;
      }
    },
  });
});

function sameSpec(left, right) {
  return ['role', 'owner', 'policy', 'cwd', 'socketPath', 'authority'].every((field) => left[field] === right[field]);
}
