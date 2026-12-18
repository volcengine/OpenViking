// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { EventEmitter } from 'node:events';
import { createCodexDriver } from '../../src/runtime/drivers/codex.mjs';
import { SessionRuntime } from '../../src/runtime/engine.mjs';
import { journalFixture } from '../ov-fixture.mjs';

export const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// An app-server that never runs. It answers the handshake and names each turn
// by itself (`turn-1`, `turn-2`, ...), as the server does at once; what a turn
// does afterwards, a test feeds it. `answers[method]` replaces an answer:
// a function of the request's params, or false to leave the request to the test.
export class FakeAppServer extends EventEmitter {
  constructor({ threadId = 'th-1', model = undefined, answers = {} } = {}) {
    super();
    this.pid = 987_654_321;
    this.exitCode = null;
    this.frames = [];
    this.turns = 0;
    this.answers = {
      initialize: () => ({ userAgent: 'ov-superagent/0.0.0' }),
      'thread/start': () => ({ thread: { id: threadId }, model }),
      'thread/resume': (params) => ({ thread: { id: params.threadId }, model }),
      'turn/start': () => ({ turn: { id: `turn-${this.turns += 1}` } }),
      'turn/steer': (params) => ({ turnId: params.expectedTurnId }),
      'turn/interrupt': false,
      'model/list': false,
      ...answers,
    };
    this.stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write: (line) => {
        const frame = JSON.parse(line);
        this.frames.push(frame);
        const answer = frame.id !== undefined && frame.method ? this.answers[frame.method] : null;
        if (answer) queueMicrotask(() => this.feed({ id: frame.id, result: answer(frame.params) }));
        return true;
      },
    });
    this.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  }

  feed(message) { this.stdout.emit('data', `${JSON.stringify(message)}\n`); }
  ofMethod(method) { return this.frames.filter((frame) => frame.method === method); }
  // The text of every turn/start, in order.
  get prompts() { return this.ofMethod('turn/start').map((frame) => frame.params.input[0].text); }
  get steers() { return this.ofMethod('turn/steer').map((frame) => frame.params.input[0].text); }
  // The end of the turn the server named last.
  complete(status = 'completed', error = null, id = `turn-${this.turns}`) {
    this.feed({ method: 'turn/completed', params: { turn: { id, status, error } } });
  }
  finish(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

// The store as a runtime uses it, with `history` as the journal's earlier rows.
export function makeStore({ history = [], runtime = 'codex', session = {} } = {}) {
  const rows = history.map((item, index) => ({
    seq: index + 1, epoch: 1, kind: 'outbound', status: 'COMMITTED', atMs: index + 1, chatId: 'oc-old', actor: 'me', text: item.text,
  }));
  const store = {
    session: { sessionId: null, policyHash: null, runtime: null, epoch: 0, syncedThroughSeq: 0, sessionReady: false, ...session },
    activities: [],
    settings: {},
    getGlobalSession: () => store.session,
    publishOwnedSession({ sessionId, policyHash, epoch, acceptedThroughSeq, sessionReady, runtime: owner }) {
      store.session = { sessionId, policyHash, runtime: owner, epoch, syncedThroughSeq: acceptedThroughSeq, sessionReady };
      return true;
    },
    advanceOwnedSessionAcceptance({ acceptedThroughSeq }) {
      store.session.syncedThroughSeq = Math.max(store.session.syncedThroughSeq, acceptedThroughSeq);
      return true;
    },
    markOwnedSessionUnresumable() {
      store.session.sessionReady = false;
      return true;
    },
    getSetting: (key) => store.settings[key] ?? null,
    recordActivity: (activity) => store.activities.push(activity),
    cognitionJournalBeforeInbound: () => rows.length,
    cognitionJournalSeqForInbound: (seq) => seq,
    recentCognitionJournal: journalFixture(rows),
  };
  store.runtime = runtime;
  return store;
}

// The runtime as the factory builds it, over scripted app-server children.
export function newAgent(store, options = {}, config = {}, createDriver = createCodexDriver) {
  const children = [];
  const spawnCalls = [];
  const env = { children, spawnCalls, failures: [], successes: [], abandoned: [], available: 0, store };
  const { child = () => new FakeAppServer(), ...runtimeOptions } = options;
  env.agent = new SessionRuntime({
    codexBin: 'codex',
    codexEffort: 'medium',
    traexBin: 'traecli',
    traexEffort: 'medium',
    workspace: '/tmp/superagent-workspace',
    databasePath: '/tmp/superagent-test.sqlite3',
    profile: 'test-profile',
    sendTimeoutMs: 5_000,
    historyLimit: 30,
    ...config,
  }, store, quietLogger, {
    authorityToken: 'token-1',
    cognitionEpoch: 1,
    spawn: (bin, args, spawnOptions) => {
      const next = child(children.length);
      children.push(next);
      spawnCalls.push({ bin, args, options: spawnOptions });
      return next;
    },
    terminateProcessTree: (target, signal) => target.finish(signal === 'SIGKILL' ? 137 : 0, signal),
    startTimeoutMs: 1_000,
    startStabilityMs: 1,
    authMonitor: false,
    reconnectBaseMs: 2,
    reconnectCapMs: 8,
    onTurnFailed: (info) => env.failures.push(info),
    onTurnSucceeded: (info) => env.successes.push(info),
    onTurnAbandoned: (info) => env.abandoned.push(info),
    onAvailable: () => { env.available += 1; },
    ...runtimeOptions,
  }, createDriver);
  return env;
}

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('timed out waiting for condition');
}

// Start the runtime; resolves with the child it spawned.
export async function handshake(env) {
  await env.agent.start();
  return env.children[0];
}

// Submit and let the server name the turn.
export async function deliver(agent, text, seq = null, receiptId = undefined) {
  const result = agent.submit([{ text, seq, receiptId }]);
  await flush();
  return result;
}
