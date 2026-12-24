// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// P0: the DSH contract is one table, and the real 0.3.0-rc.1 trace still
// matches it. No process is started here; the fixture in ./fixtures/ is a
// captured stdio trace (see its `source` field and the guidelines below).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_DAEMON_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_PATH,
  DSH_BRIDGE_ROW_ID, DSH_BRIDGE_VERSION, DSH_DISABLED_HOST_ROWS, DSH_FRAME_LIMIT_BYTES,
  DSH_ERROR_CODES, DSH_METHODS, DSH_METHOD_OWNER, DSH_MINIMUM, DSH_MODULES_SERVICE, DSH_NODE_MINIMUM,
  DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS,
  DSH_PROTOCOL, FORWARDED_NATIVE_METHODS,
  DSH_NOT_READY_CODE, DSH_NOTIFICATIONS, DSH_OVERLAY_FILENAME, DSH_PRESET_IDS,
  DSH_SESSION_ABANDON_METHOD, DSH_SESSION_ROLES, DSH_SESSION_SERVICE, DSH_SESSIONS_PATH,
  DSH_SESSIONS_ROW_ID, DSH_SETTINGS_NS, DSH_TESTED,
  DSH_SETTINGS_METHOD_PREFIX, DSH_SETTINGS_OPERATIONS, DSH_STOCK_METHODS, DSH_STOCK_SERVER_ROW_ID,
  dshErrorCode, dshExitCode, isDshConnectionLost, isDshNotReady, isDshSessionLost, isTestedDshVersion,
  normalizeDshBindSpec,
} from '../src/dsh-contract.mjs';
import {
  DSH_BRIDGE_ID as RUNTIME_BRIDGE_ID, DSH_BRIDGE_VERSION as RUNTIME_BRIDGE_VERSION,
  assertDshNodeVersion, assertSupportedDshVersion,
} from '../src/dsh-runtime.mjs';
import { dshBindSpec } from '../src/dsh-config.mjs';
import { buildDshOverlay, dshOverlayPath } from '../src/dsh-profile.mjs';
import { DshWorkerPool } from '../src/dsh-worker.mjs';
import { DSH_SETTINGS_HEADER, createDshSettingsApi } from '../src/dsh-settings-api.mjs';
import { DSH_SETTINGS_NS as SETTINGS_NAMESPACE, dshSettingsRequest } from '../src/dsh-contract.mjs';
import { DshSettingsClient } from '../src/dsh-settings-api.mjs';
import { MAX_FRAME_BYTES, DshBridgeFramer, NOT_READY_CODE, createBridgeHandlers } from '../src/dsh-bridge/protocol.mjs';
import { applyDshTurnEvent, dshTurnState, dshTurnTerminal, dshTurnOutcome } from '../src/dsh-turn.mjs';
import { DshEventStream } from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';
import { DshLeaseTransport, createDshDriver } from '../src/runtime/drivers/dsh.mjs';
import { MODEL_ERROR_KINDS, classifyModelError } from '../src/runtime-catalog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const superagentRoot = path.join(here, '..', '..', '..');
const daemonSource = path.join(superagentRoot, 'packages', 'daemon', 'src');
const fixturePath = path.join(here, 'fixtures', 'dsh-0.3.0-rc.1-turn.json');
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const flush = () => new Promise(resolve => setImmediate(resolve));
const TRANSLATE_EVENTS = new Set(DSH_OVSA_EVENT_TYPES);

// Map the captured native DSH events to the OVSA frames the S1 bridge sends:
// dense seq per session starting at 1, sourceSeq = DSH event.seq, normalized
// payload from the same schema mapping (test helper; the wire suite owns the
// production mapper).
function ovsaFromCaptured(events, sessionId, startSeq = 1) {
  let seq = startSeq;
  return events.filter(event => TRANSLATE_EVENTS.has(event.type)).map(event => ({
    sessionId,
    seq: seq++,
    sourceSeq: event.seq,
    turnId: event.type === 'user/message' ? null : (event.data?.turn ?? null),
    type: event.type,
    payload: ovsaPayload(event.type, event.data ?? {}),
  }));
}

// Replay one captured frame list through the real worker pool. The prompt
// answer names the message the session must report consuming, and the worker
// sends the turn exactly as the daemon edge would.
async function replayWorkerTurn(t, { frames, sessionId, messageId, prompt, config, workdir, taskId = 't1' }) {
  const events = frames
    .filter(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_NOTIFICATIONS.sessionEvent)
    .map(entry => JSON.parse(JSON.stringify(entry.frame.params.event)));
  const ovsaEvents = ovsaFromCaptured(events, sessionId);
  const lease = {
    spec: null, sessionId, state: 'new', calls: [], notifications: new Set(),
    eventStream: new DshEventStream({ sessionId }),
    async open() { this.state = 'open'; return { sessionId }; },
    async resume() { this.state = 'open'; return { sessionId }; },
    async release() { this.state = 'sealed'; },
    async setAuthority() { return {}; },
    onNotification(fn) { this.notifications.add(fn); return () => this.notifications.delete(fn); },
    emit(event) {
      if (!this.eventStream.observeEvent(event)) return;
      for (const fn of this.notifications) fn({ method: DSH_OVSA_NOTIFICATIONS.event, params: event });
    },
    request(method, params) {
      this.calls.push({ method, params });
      if (method === DSH_METHODS.prompt) {
        for (const event of ovsaEvents) this.emit(event);
        return Promise.resolve({ messageId });
      }
      if (method === DSH_METHODS.wait) return Promise.resolve({});
      return Promise.resolve({});
    },
  };
  const client = {
    running: true,
    handshake: {},
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    lease(spec) { lease.spec = spec; return lease; },
    onConnectionLost() { return () => {}; },
  };
  const pool = new DshWorkerPool({ client, config });
  t.after(() => pool.close());
  const result = await pool.start({
    task: { id: taskId, runtime: 'dsh', workdir, native_session: null, turns: 1 },
    prompt, authority: 'capture-authority', policy: 'CAPTURE POLICY', model: null, effort: null,
  }).done;
  return { result, lease };
}

// The files that run inside the DSH process or speak its wire. `dsh-contract`
// is the one place a literal is allowed.
const DSH_WIRE_FILES = Object.freeze([
  'packages/daemon/src/dsh-runtime.mjs',
  'packages/daemon/src/dsh-client.mjs',
  'packages/daemon/src/dsh-control.mjs',
  'packages/daemon/src/dsh-profile.mjs',
  'packages/daemon/src/dsh-settings-api.mjs',
  'packages/daemon/src/dsh-settings-migrate.mjs',
  'packages/daemon/src/dsh-turn.mjs',
  'packages/daemon/src/dsh-worker.mjs',
  'packages/daemon/src/dsh-bridge.mjs',
  'packages/daemon/src/dsh-bridge/protocol.mjs',
  'packages/daemon/src/dsh-plugin/events.mjs',
  'packages/daemon/src/dsh-plugin/index.mjs',
  'packages/daemon/src/runtime/drivers/dsh.mjs',
  // The setup probe speaks the same handshake from the CLI package.
  'packages/cli/src/runtime-probe.mjs',
  'packages/cli/src/runtimes.mjs',
  'packages/cli/src/dsh-model-wizard.mjs',
  'packages/cli/src/dsh-model.mjs',
  'packages/cli/src/dsh-model-store.mjs',
  'packages/cli/src/dsh-model-plan.mjs',
]);
const DSH_WIRE_LITERALS = Object.freeze([
  ...Object.values(DSH_METHODS),
  ...Object.values(DSH_OVSA_NOTIFICATIONS),
  ...Object.values(DSH_OVSA_GAP_REASONS),
  DSH_NOTIFICATIONS.agentStatus,
  DSH_BRIDGE_ROW_ID,
  DSH_SESSIONS_ROW_ID,
  DSH_SESSION_SERVICE,
  DSH_MODULES_SERVICE,
  DSH_OVERLAY_FILENAME,
  DSH_SETTINGS_NS,
  DSH_SETTINGS_METHOD_PREFIX,
  DSH_STOCK_SERVER_ROW_ID,
]);

function sourceText(file) {
  return fs.readFileSync(path.join(superagentRoot, file), 'utf8');
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

function quoted(line, literal) {
  return line.includes(`'${literal}'`) || line.includes(`"${literal}"`) || line.includes(`\`${literal}\``);
}

function importSpecifiers(text) {
  const specifiers = [];
  // Static imports and re-exports, including multi-line named lists.
  for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g)) {
    specifiers.push(match[1]);
  }
  for (const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specifiers.push(match[1]);
  return specifiers;
}

test('the bridge identity, rows and services have one definition', () => {
  assert.equal(DSH_BRIDGE_ROW_ID, DSH_BRIDGE_ID);
  assert.equal(RUNTIME_BRIDGE_ID, DSH_BRIDGE_ID);
  assert.equal(RUNTIME_BRIDGE_VERSION, DSH_BRIDGE_VERSION);
  assert.equal(DSH_BRIDGE_VERSION, 5);
  assert.deepEqual(DSH_PROTOCOL, { name: 'ovsa-session', version: 1 });
  assert.equal(MAX_FRAME_BYTES, DSH_FRAME_LIMIT_BYTES);
  assert.equal(SETTINGS_NAMESPACE, DSH_SETTINGS_NS);

  const handlers = createBridgeHandlers({ ctx: { get() {} }, agents: new Map(), createUserMessage() {} });
  const hello = handlers[DSH_METHODS.hello]();
  assert.equal(hello.bridge, DSH_BRIDGE_ID);
  assert.equal(hello.version, DSH_BRIDGE_VERSION);
  assert.deepEqual(hello.protocol, DSH_PROTOCOL);
  assert.deepEqual(hello.capabilities, { events: [], rawEvents: false });
  const advertised = Object.keys(handlers).filter(method => method !== DSH_METHODS.hello).sort();
  assert.deepEqual([...hello.methods].sort(), advertised);
  for (const method of DSH_BRIDGE_CLI_METHODS) assert.ok(hello.methods.includes(method), method);
  for (const method of hello.methods) assert.equal(DSH_METHOD_OWNER[method], 'bridge', method);
});

test('every method the daemon names has an owner, and the caller lists are subsets', () => {
  const names = Object.values(DSH_METHODS);
  assert.equal(new Set(names).size, names.length, 'method names are unique');
  assert.deepEqual([...new Set(names)].sort(), Object.keys(DSH_METHOD_OWNER).sort());

  const ownedBy = side => Object.entries(DSH_METHOD_OWNER).filter(([, owner]) => owner === side).map(([method]) => method);
  for (const method of DSH_BRIDGE_DAEMON_METHODS) assert.equal(DSH_METHOD_OWNER[method], 'bridge', method);
  assert.equal(new Set(DSH_BRIDGE_DAEMON_METHODS).size, DSH_BRIDGE_DAEMON_METHODS.length);
  assert.deepEqual(DSH_BRIDGE_CLI_METHODS.slice(0, DSH_BRIDGE_DAEMON_METHODS.length), DSH_BRIDGE_DAEMON_METHODS);
  for (const method of DSH_STOCK_METHODS) assert.equal(DSH_METHOD_OWNER[method], 'stock', method);
  assert.equal(DSH_STOCK_METHODS, FORWARDED_NATIVE_METHODS, 'the old stock list is the forwarded whitelist alias');
  assert.deepEqual([...FORWARDED_NATIVE_METHODS].sort(), [
    DSH_METHODS.prompt, DSH_METHODS.resume, DSH_METHODS.workingDirectoryGet,
    DSH_METHODS.initialize, DSH_METHODS.shutdown,
  ].sort());
  assert.equal(FORWARDED_NATIVE_METHODS.includes(DSH_METHODS.wait), false);
  for (const method of DSH_BRIDGE_CLI_METHODS) assert.ok(ownedBy('bridge').includes(method), method);
  // A method is answered by exactly one side, so a caller never needs a
  // fallback: the owner table is a partition of the names in DSH_METHODS.
  assert.equal(ownedBy('bridge').length + ownedBy('stock').length, names.length);
});

test('the settings operations expose one bridge method each', () => {
  assert.equal(DSH_SETTINGS_NS, 'llm-pi-ai');
  const httpNames = Object.values(DSH_SETTINGS_OPERATIONS).map(operation => operation.http);
  assert.equal(new Set(httpNames).size, httpNames.length);
  for (const [name, operation] of Object.entries(DSH_SETTINGS_OPERATIONS)) {
    assert.equal(DSH_METHOD_OWNER[operation.bridge], 'bridge', name);
    const request = dshSettingsRequest(name, name === 'mutate' ? { ops: [] } : {});
    assert.equal(request.method, operation.bridge, name);
  }
  assert.throws(() => dshSettingsRequest('nope'), /unknown DSH settings operation/);
});

test('the HTTP envelope routes to the same bridge methods', async () => {
  const token = Buffer.alloc(32, 7);
  const calls = [];
  const hello = { bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION, protocol: DSH_PROTOCOL, methods: [...DSH_BRIDGE_CLI_METHODS] };
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      return method === DSH_METHODS.hello ? hello : { ok: true };
    },
  };
  const handle = createDshSettingsApi({ client, token });
  const bodies = [
    ['hello', { op: 'hello' }],
    ['describe', { op: 'describe' }],
    ['mutate', { op: 'mutate', ops: [{ op: 'set', path: ['providers', 'route'], value: {} }] }],
    ['credentialsSet', { op: 'credential/set', ref: 'CAPTURE_KEY', value: 'secret' }],
    ['credentialsUnset', { op: 'credential/unset', ref: 'CAPTURE_KEY' }],
    ['models', { op: 'models' }],
  ];
  for (const [name, body] of bodies) {
    const request = {
      method: 'POST',
      headers: { 'content-type': 'application/json', [DSH_SETTINGS_HEADER]: token.toString('hex') },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
    };
    const answer = await handle(request);
    assert.equal(answer.status, 200, name);
    assert.equal(answer.body.ok, true, name);
  }
  assert.deepEqual(calls.map(call => call.method), bodies.map(([name]) => DSH_SETTINGS_OPERATIONS[name].bridge));
});

test('the client maps the same operation names to the HTTP envelope', async () => {
  const client = new DshSettingsClient({ port: 1, token: '0'.repeat(64) });
  const seen = [];
  client._call = async body => { seen.push(body); return {}; };
  await client.describeSettings();
  await client.mutateSettings([{ op: 'set', path: ['providers', 'route'], value: {} }]);
  await client.setCredential('CAPTURE_KEY', 'secret');
  await client.unsetCredential('CAPTURE_KEY');
  await client.listModels();
  assert.deepEqual(seen.map(body => body.op), [
    DSH_SETTINGS_OPERATIONS.describe.http,
    DSH_SETTINGS_OPERATIONS.mutate.http,
    DSH_SETTINGS_OPERATIONS.credentialsSet.http,
    DSH_SETTINGS_OPERATIONS.credentialsUnset.http,
    DSH_SETTINGS_OPERATIONS.models.http,
  ]);
  assert.equal(seen[0].ns, DSH_SETTINGS_NS);
  assert.equal(seen[1].ns, DSH_SETTINGS_NS);
});

test('the overlay inserts the one bridge row and the one sessions row', () => {
  const overlay = buildDshOverlay();
  assert.deepEqual(overlay.slice(0, DSH_DISABLED_HOST_ROWS.length),
    DSH_DISABLED_HOST_ROWS.map(id => ({ id, disabled: true })));
  assert.ok(DSH_DISABLED_HOST_ROWS.includes(DSH_STOCK_SERVER_ROW_ID));
  const insert = overlay.find(row => Array.isArray(row.insert))?.insert ?? [];
  const bridges = insert.filter(row => row.id === DSH_BRIDGE_ROW_ID);
  assert.equal(bridges.length, 1);
  assert.equal(bridges[0].name, DSH_BRIDGE_PATH);
  assert.deepEqual(bridges[0].inject, ['sdkAppStartup', 'loader']);
  assert.deepEqual(bridges[0].config, { maxTokensAsSuccess: true });
  const sessions = insert.filter(row => row.id === DSH_SESSIONS_ROW_ID);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].name, DSH_SESSIONS_PATH);
  assert.deepEqual(sessions[0].inject, ['agentPresets', DSH_MODULES_SERVICE]);
  assert.equal(dshOverlayPath({ dataDir: '/data' }), path.join('/data', 'dsh', 'run', DSH_OVERLAY_FILENAME));
});

test('the bridge frame limit is one number, and the boundary is exact', () => {
  assert.equal(DSH_FRAME_LIMIT_BYTES, 16_000_000);
  const frames = [];
  let oversized = '';
  const framer = new DshBridgeFramer({ onFrame: ({ text }) => frames.push(text), onOversized: prefix => { oversized = prefix; } });
  const atLimit = 'a'.repeat(DSH_FRAME_LIMIT_BYTES);
  framer.push(`${atLimit}\n${'b'.repeat(DSH_FRAME_LIMIT_BYTES + 1)}\nafter\n`);
  assert.deepEqual(frames, [atLimit, 'after']);
  assert.equal(oversized, 'b'.repeat(512));
});

test('every frame-limit consumer reads the contract constant', () => {
  const consumers = [
    ['packages/daemon/src/dsh-client.mjs', /maxFrameBytes: DSH_FRAME_LIMIT_BYTES/],
    ['packages/daemon/src/runtime/drivers/dsh.mjs', /maxFrameBytes: DSH_FRAME_LIMIT_BYTES/],
    ['packages/daemon/src/runtime/drivers/dsh.mjs', /> DSH_FRAME_LIMIT_BYTES\)/],
    ['packages/daemon/src/dsh-bridge/protocol.mjs', /MAX_FRAME_BYTES = DSH_FRAME_LIMIT_BYTES/],
  ];
  for (const [file, pattern] of consumers) assert.match(sourceText(file), pattern, file);
});

test('the retry code and the notification names are contract values', () => {
  assert.equal(DSH_NOT_READY_CODE, -32002);
  assert.equal(NOT_READY_CODE, DSH_NOT_READY_CODE);
  assert.equal(DSH_NOTIFICATIONS.sessionEvent, 'session.event');
  assert.equal(DSH_NOTIFICATIONS.sessionStatus, 'session.status');
  assert.equal(DSH_NOTIFICATIONS.agentStatus, 'agent/status');
  assert.deepEqual(DSH_OVSA_EVENT_TYPES, [
    'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
  ]);
  assert.deepEqual(DSH_OVSA_NOTIFICATIONS, {
    event: 'ovsa/session/event', status: 'ovsa/session/status', gap: 'ovsa/session/gap',
  });
  assert.deepEqual(DSH_OVSA_GAP_REASONS, {
    translateFailed: 'translate_failed', serializeFailed: 'serialize_failed', oversized: 'oversized',
  });
});

test('no DSH wire file repeats a contract literal', () => {
  const offenders = [];
  for (const file of DSH_WIRE_FILES) {
    const lines = sourceText(file).split('\n');
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return;
      for (const literal of DSH_WIRE_LITERALS) {
        if (quoted(line, literal)) offenders.push(`${file}:${index + 1}: ${literal}`);
      }
      if (line.includes('16_000_000') || line.includes('16000000')) offenders.push(`${file}:${index + 1}: frame limit literal`);
      if (line.includes('-32002')) offenders.push(`${file}:${index + 1}: NOT_READY literal`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('the DSH-process modules import only their layer, Node built-ins and the contract', () => {
  const bridgeDir = path.join(daemonSource, 'dsh-bridge');
  const bridgeFiles = [
    'packages/daemon/src/dsh-bridge.mjs',
    ...fs.readdirSync(bridgeDir).filter(name => name.endsWith('.mjs')).map(name => `packages/daemon/src/dsh-bridge/${name}`),
  ];
  for (const file of bridgeFiles) {
    const top = file === 'packages/daemon/src/dsh-bridge.mjs';
    const allowed = specifier => specifier.startsWith('node:')
      || specifier === (top ? './dsh-contract.mjs' : '../dsh-contract.mjs')
      // The top-level module may load the bridge's own files, nothing else in
      // the daemon source tree; a directory member may load its siblings.
      || (top
        ? specifier.startsWith('./dsh-bridge/') && !specifier.includes('/../')
        : specifier.startsWith('./') && !specifier.includes('/../'));
    for (const specifier of importSpecifiers(sourceText(file))) {
      assert.ok(allowed(specifier), `${file} imports ${specifier}`);
    }
  }
  // L3 debt: the sessions plugin still needs the preset/tool-surface
  // declarations, the MCP adapter and the tool budget. These are known P2
  // imports, not the target boundary; the test pins them so a new one is a
  // deliberate change, not a silent slide back into daemon internals.
  const L3_DEBT = new Set(['../dsh-profile.mjs', '../actions/mcp.mjs', '../router-tool-budget.mjs']);
  const plugin = sourceText('packages/daemon/src/dsh-plugin/index.mjs');
  const pluginAllowed = new Set(['node:path', '../dsh-contract.mjs', './events.mjs', ...L3_DEBT]);
  for (const specifier of importSpecifiers(plugin)) {
    assert.ok(pluginAllowed.has(specifier), `dsh-plugin/index.mjs imports ${specifier}`);
  }
  const events = sourceText('packages/daemon/src/dsh-plugin/events.mjs');
  for (const specifier of importSpecifiers(events)) {
    assert.equal(specifier, '../dsh-contract.mjs', `dsh-plugin/events.mjs imports ${specifier}`);
  }
});

test('the captured 0.3.0-rc.1 turn still matches the live contract', () => {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  assert.equal(fixture.dshVersion, '0.3.0-rc.1');
  assert.equal(typeof fixture.sourceRef, 'string');
  assert.ok(fixture.sourceRef.length > 0);
  assert.equal(assertSupportedDshVersion(fixture.dshVersion), fixture.dshVersion);
  assert.equal(fixture.bridge.id, DSH_BRIDGE_ID);
  // The capture is a historical v4 surface (no OVSA protocol, no session/wait
  // handler). The current bridge is v5: it adds the protocol and answers
  // session/wait itself, while the capture's other methods remain advertised.
  assert.equal(fixture.bridge.version, 4);
  assert.ok(DSH_BRIDGE_VERSION > fixture.bridge.version, 'the capture predates the current bridge');
  assert.equal(fixture.bridge.protocol, undefined);
  assert.equal(fixture.bridge.methods.includes(DSH_METHODS.wait), false);

  const handlers = createBridgeHandlers({ ctx: { get() {} }, agents: new Map(), createUserMessage() {} });
  const advertised = Object.keys(handlers).filter(method => method !== DSH_METHODS.hello).sort();
  assert.deepEqual(advertised, [...fixture.bridge.methods, DSH_METHODS.wait].sort(),
    'the current surface is the captured v4 surface plus the absorbed session/wait');

  const requests = fixture.frames.filter(entry => entry.dir === 'daemon->dsh').map(entry => entry.method);
  assert.deepEqual(requests, [
    'superagent/hello', 'initialize', 'superagent/settings/mutate', 'superagent/credentials/set',
    'ovsa/session/bind', 'session/working-directory/get', 'superagent/session/model/select',
    'session/prompt', 'session/wait', 'session/steer', 'session/wait', 'shutdown',
  ]);
  const known = new Set(Object.values(DSH_METHODS));
  for (const method of requests) assert.ok(known.has(method), method);
  for (const entry of fixture.frames) {
    if (entry.method === 'session.event' || entry.method === 'session.status') {
      assert.ok(Object.values(DSH_NOTIFICATIONS).includes(entry.method), entry.method);
    }
  }
});

test('the captured prompt turn reduces to the same text, usage and session', () => {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const turn = fixture.turns.prompt;
  const sessionId = turn[0].frame.params.sessionId;
  const state = dshTurnState();
  const captured = turn
    .filter(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_NOTIFICATIONS.sessionEvent)
    .map(entry => entry.frame.params.event);
  for (const event of ovsaFromCaptured(captured, sessionId)) applyDshTurnEvent(state, event);
  state.nativeSession = sessionId;
  const outcome = dshTurnOutcome(state);

  assert.equal(outcome.text, 'Hello! Nice to meet you.');
  assert.equal(outcome.nativeSession, sessionId);
  // The captured turn reports no cache reading, so the whole-turn cache subset
  // is unknown rather than a measured zero.
  assert.deepEqual(outcome.usage, { inputTokens: 128, outputTokens: 9, reasoningTokens: 0 });
  assert.equal(Object.hasOwn(outcome.usage, 'cachedInputTokens'), false);
  assert.equal(outcome.error, null);
  assert.equal(outcome.failure, null);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(dshTurnTerminal(state).kind, 'completed');
});

test('the captured steer turn ends the real driver with the same text and usage', async t => {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const turn = fixture.turns.steer;
  const sessionId = turn[0].frame.params.sessionId;
  const steerAnswer = turn.find(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_METHODS.steer);
  const messageId = steerAnswer.frame.result.messageId;
  const userMessage = turn.find(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_NOTIFICATIONS.sessionEvent
    && entry.frame.params.event.type === 'user/message' && entry.frame.params.event.data.id === messageId);
  assert.ok(userMessage, 'the steer answer names the user message the driver waits for');

  const calls = [];
  const waits = [];
  const seen = [];
  const lease = {
    sessionId,
    state: 'new',
    notifications: new Set(),
    eventStream: new DshEventStream({ sessionId }),
    onNotification(fn) { this.notifications.add(fn); return () => this.notifications.delete(fn); },
    async open() {
      this.state = 'open';
      await this.client.request(DSH_METHODS.bind, { sessionId, spec: this.spec });
      return { sessionId };
    },
    async release() { this.state = 'sealed'; },
    request(method, params, timeoutMs) { return this.client.request(method, params, timeoutMs); },
    notify(frame) { for (const fn of this.notifications) fn(frame); },
  };
  const client = {
    logger: quiet,
    running: true,
    starting: false,
    stateName: 'running',
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100, recycleGraceMs: 10 },
    onConnectionLost() { return () => {}; },
    lease(spec) { lease.spec = spec; lease.client = client; return lease; },
    request(method, params) {
      calls.push({ method, params });
      if (method === DSH_METHODS.steer) return Promise.resolve({ messageId });
      if (method === DSH_METHODS.wait) return new Promise(resolve => waits.push(resolve));
      if (method === DSH_METHODS.modelSelect) return Promise.resolve(params);
      if (method === DSH_METHODS.modelInfo) return Promise.resolve({});
      if (method === DSH_METHODS.bind) return Promise.resolve({});
      return Promise.resolve({});
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-driver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: dir, workspace: dir, connectors: [], actionMcpPath: '/fake/mcp.mjs',
    actionSocketPath: path.join(dir, 'actions.sock'), dshSkillRoots: [],
  };
  const host = Object.fromEntries(['modelWorking', 'note', 'thinking', 'toolCalled', 'toolEnded',
    'usage', 'interactionDeclined', 'settingsChanged', 'fatal'].map(name => [name, value => seen.push([name, value])]));
  const driver = createDshDriver({
    config, logger: quiet, host,
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100 },
    probe: async () => ({ stdout: '0.3.0-rc.1' }),
  });
  const transport = new DshLeaseTransport(client);
  transport.onStdout = chunk => driver.receive(chunk);
  await driver.preflight();
  driver.attach({ write: (text, timeoutMs) => transport.write(text, timeoutMs), trace() {}, transport });
  await transport.start(
    () => driver.launch({ dir: null, resume: null, model: 'capture-route/capture-model', effort: '',
      systemPrompt: 'CAPTURE POLICY', authorityToken: 'capture-authority' }),
    async () => { await driver.connect(); await driver.open(); },
  );

  const ended = [];
  driver.prompt('Now say goodbye in one short sentence.', { acknowledged() {}, ended: value => ended.push(value) });
  await flush();
  const capturedSteer = turn.find(entry => entry.dir === 'daemon->dsh' && entry.method === DSH_METHODS.steer);
  const capturedWait = turn.find(entry => entry.dir === 'daemon->dsh' && entry.method === DSH_METHODS.wait);
  const steerCall = calls.find(call => call.method === DSH_METHODS.steer);
  const waitCall = calls.find(call => call.method === DSH_METHODS.wait);
  assert.ok(steerCall && waitCall, 'the driver sent its steer and its wait');
  assert.deepEqual(steerCall.params, capturedSteer.frame.params);
  assert.deepEqual(waitCall.params, capturedWait.frame.params);
  const capturedEvents = turn
    .filter(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_NOTIFICATIONS.sessionEvent)
    .map(entry => entry.frame.params.event);
  for (const event of ovsaFromCaptured(capturedEvents, sessionId)) {
    if (!lease.eventStream.observeEvent(event)) continue;
    lease.notify({ method: DSH_OVSA_NOTIFICATIONS.event, params: event });
  }
  await flush();
  for (const resolve of waits.splice(0)) resolve({});
  await flush();

  assert.deepEqual(ended, [{}], 'a completed turn is a success');
  assert.deepEqual(seen.filter(([name]) => name === 'note').map(([, value]) => value), ['Goodbye! See you next time.']);
  const usage = seen.find(([name]) => name === 'usage')[1];
  assert.equal(usage.inputTokens, 128);
  assert.equal(Object.hasOwn(usage, 'cachedInputTokens'), false);
  assert.equal(usage.outputTokens, 9);
  assert.equal(usage.reasoningTokens, 0);
  assert.equal(seen.some(([name]) => name === 'fatal'), false);

  // The same captured stream through the worker consumer must reach the same
  // verdict: one reducer, not two readings of the same events.
  const { result: worker, lease: workerLease } = await replayWorkerTurn(t, {
    frames: turn, sessionId, messageId,
    prompt: 'Now say goodbye in one short sentence.', config, workdir: dir, taskId: 'steer',
  });
  assert.equal(worker.text, 'Goodbye! See you next time.');
  assert.deepEqual(worker.usage, { inputTokens: 128, outputTokens: 9, reasoningTokens: 0 });
  assert.equal(worker.nativeSession, sessionId);
  assert.equal(worker.error, null);
  assert.equal(worker.truncated, false);
  assert.equal(workerLease.calls.some(call => call.method === DSH_METHODS.prompt), true);
  assert.equal(workerLease.calls.some(call => call.method === DSH_METHODS.steer), false);
});

test('the captured prompt turn reduces through the worker consumer too', async t => {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const frames = fixture.turns.prompt;
  const sessionId = frames[0].frame.params.sessionId;
  const answer = frames.find(entry => entry.dir === 'dsh->daemon' && entry.method === DSH_METHODS.prompt);
  const captured = frames.find(entry => entry.dir === 'daemon->dsh' && entry.method === DSH_METHODS.prompt);
  assert.ok(answer?.frame.result.messageId, 'the captured prompt answers with the input message id');
  const messageId = answer.frame.result.messageId;
  const consumed = frames.find(entry => entry.dir === 'dsh->daemon'
    && entry.method === DSH_NOTIFICATIONS.sessionEvent
    && entry.frame.params.event.type === 'user/message'
    && entry.frame.params.event.data.id === messageId);
  assert.ok(consumed, 'the prompt turn reports the accepted input as consumed');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: dir, workspace: dir, connectors: [], actionMcpPath: '/fake/mcp.mjs',
    actionSocketPath: path.join(dir, 'actions.sock'), dshSkillRoots: [],
  };
  const promptText = captured.frame.params.contentBlocks[0].text;
  const { result, lease } = await replayWorkerTurn(t, {
    frames, sessionId, messageId, prompt: promptText, config, workdir: dir, taskId: 'prompt',
  });
  assert.equal(result.text, 'Hello! Nice to meet you.');
  assert.deepEqual(result.usage, { inputTokens: 128, outputTokens: 9, reasoningTokens: 0 });
  assert.equal(result.nativeSession, sessionId);
  assert.equal(result.error, null);
  assert.equal(result.truncated, false);
  const sent = lease.calls.find(call => call.method === DSH_METHODS.prompt);
  assert.deepEqual(sent.params.contentBlocks, captured.frame.params.contentBlocks);
});

test('one bind spec schema serves the daemon and the sessions plugin', () => {
  assert.deepEqual(Object.keys(DSH_PRESET_IDS), [...DSH_SESSION_ROLES]);
  const config = { dataDir: '/data', actionSocketPath: '/data/actions.sock', dshSkillRoots: [] };
  const built = dshBindSpec({
    config, role: 'worker', owner: 'task:t1', workspace: '/workspace', policy: 'POLICY', authority: 'token',
  });
  assert.equal(Object.isFrozen(built), true);
  assert.deepEqual(built, normalizeDshBindSpec(built));
  assert.deepEqual(normalizeDshBindSpec({ ...built, cwd: 'relative' }).cwd, path.resolve('relative'));
  assert.throws(() => normalizeDshBindSpec(null), /requires a spec object/);
  for (const field of ['owner', 'policy', 'cwd', 'socketPath', 'authority']) {
    assert.throws(() => normalizeDshBindSpec({ ...built, [field]: '' }), new RegExp(`non-empty ${field}`));
  }
  assert.throws(() => normalizeDshBindSpec({ ...built, role: 'manager' }), /role router or worker/);
  assert.throws(() => normalizeDshBindSpec({ ...built, skillDirs: 'x' }), /skillDirs/);
  assert.deepEqual(normalizeDshBindSpec({ ...built, skillDirs: undefined }).skillDirs, []);
});

test('the error taxonomy is one closed table and classification never guesses', () => {
  const codes = Object.values(DSH_ERROR_CODES);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.every(code => typeof code === 'string' && code.length > 0));

  const lost = Object.assign(new Error('dsh exited (code 1, signal null)'), { code: DSH_ERROR_CODES.connectionLost });
  assert.equal(isDshConnectionLost(lost), true);
  assert.equal(dshExitCode(lost), '1');
  assert.equal(isDshConnectionLost(new Error('socket hang up')), true);
  assert.equal(isDshConnectionLost(Object.assign(new Error('other'), { name: 'DshConnectionLostError' })), true);
  assert.equal(isDshConnectionLost(new Error('settings conflict')), false);

  // A string code in data.code wins over the error's own code.
  assert.equal(dshErrorCode({ code: 'X', data: { code: DSH_ERROR_CODES.settingsConflict } }),
    DSH_ERROR_CODES.settingsConflict);
  assert.equal(dshErrorCode({ code: DSH_ERROR_CODES.clientNotRunning }), DSH_ERROR_CODES.clientNotRunning);
  assert.equal(dshErrorCode(new Error('plain')), null);

  assert.equal(isDshNotReady({ code: DSH_NOT_READY_CODE }), true);
  assert.equal(isDshNotReady({ rpcCode: DSH_NOT_READY_CODE }), true);
  assert.equal(isDshNotReady({ code: -32603 }), false);

  // The catalog classifies a DSH connection loss as transient by the same code;
  // the literal cannot drift because runtime-catalog.mjs may not import (its own
  // dependency-direction test), so this assertion is the join.
  assert.equal(classifyModelError({ code: DSH_ERROR_CODES.connectionLost }).kind, MODEL_ERROR_KINDS.TRANSIENT);
  for (const message of ['method not found', 'provider not found']) {
    assert.equal(isDshSessionLost(new Error(message)), false, message);
  }

  for (const message of [
    'session abc does not exist',
    'unknown session: abc',
    'no such session',
    'missing session record',
    'no session found',
    'SDK session is not found',
  ]) assert.equal(isDshSessionLost(new Error(message)), true, message);
  for (const message of [
    'SDK session is already open or opening: abc',
    'session abc is sealed',
    'session abc is already bound',
    'settings conflict',
  ]) assert.equal(isDshSessionLost(new Error(message)), false, message);

  // The one stock message the text regex cannot place (`unknown SDK session:`)
  // arrives from the bridge as `SESSION_NOT_FOUND`; the code decides whether the
  // task restarts its session, so a wording change must not lose the signal.
  assert.equal(isDshSessionLost(Object.assign(new Error('unknown SDK session: abc'),
    { data: { code: DSH_ERROR_CODES.sessionNotFound } })), true);
  assert.equal(isDshSessionLost({ code: DSH_ERROR_CODES.sessionNotFound }), true);
  assert.equal(isDshSessionLost(Object.assign(new Error('session 1 is not loaded'),
    { data: { code: DSH_ERROR_CODES.sessionNotFound } })), true);
});

test('the version policy has one definition, and every gate reads it', () => {
  assert.equal(DSH_MINIMUM, '0.3.0-rc.1');
  assert.deepEqual([...DSH_TESTED], ['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-alpha.1']);
  // The managed-install manifest offers releases the suites passed on; a
  // release added there without the tested list would be installed but never
  // exercised.
  const managed = JSON.parse(fs.readFileSync(path.join(superagentRoot, 'dsh-versions.json'), 'utf8'));
  assert.ok(managed.length > 0);
  for (const entry of managed) {
    assert.ok(DSH_TESTED.includes(entry.version), `${entry.version} is managed but not tested`);
    assert.equal(assertSupportedDshVersion(entry.version), entry.version);
  }
  for (const version of DSH_TESTED) {
    assert.equal(assertSupportedDshVersion(version), version);
    assert.equal(isTestedDshVersion(version), true);
  }
  // No upper bound: a newer release starts, and only the warning names it.
  for (const version of ['0.3.0-rc.2', '0.3.0', '0.4.0-alpha.2', '1.0.0']) {
    assert.equal(assertSupportedDshVersion(version), version);
    assert.equal(isTestedDshVersion(version), false);
  }
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1']) {
    assert.throws(() => assertSupportedDshVersion(version), /unsupported DSH version/);
  }
  assert.equal(assertDshNodeVersion(`${DSH_NODE_MINIMUM.major}.${DSH_NODE_MINIMUM.minor}.0`),
    `${DSH_NODE_MINIMUM.major}.${DSH_NODE_MINIMUM.minor}.0`);
  assert.throws(() => assertDshNodeVersion(`${DSH_NODE_MINIMUM.major}.${DSH_NODE_MINIMUM.minor - 1}.99`),
    /requires Node >=/);

  // No entry point keeps its own tested-version list or node bound.
  for (const file of DSH_WIRE_FILES) {
    const text = sourceText(file);
    assert.doesNotMatch(text, /DSH_(?:SUPPORTED|TESTED|MINIMUM)\s*=/, file);
    assert.doesNotMatch(text, /0\.3\.0-rc\.1/, `${file} must read the contract's version list`);
    assert.doesNotMatch(text, /requires Node >= 24\.9/, `${file} must read the contract's node bound`);
  }
  // The old aliases still resolve to the one definition.
  assert.equal(RUNTIME_BRIDGE_VERSION, DSH_BRIDGE_VERSION);
  assert.equal(DSH_SESSION_ABANDON_METHOD, DSH_METHODS.abandon);
  assert.ok(DSH_BRIDGE_DAEMON_METHODS.includes(DSH_METHODS.abandon));
  assert.ok(DSH_BRIDGE_CLI_METHODS.includes(DSH_METHODS.abandon));
});
