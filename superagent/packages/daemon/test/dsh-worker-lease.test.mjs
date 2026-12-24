// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A DSH worker turn is a lease on the instance's shared session client (SPEC
// §5.3), not a per-turn process. These tests drive the executor and the pool
// through the lease interface R3 owns: bind spec, create/resume, session
// events, seal, connection loss, and the optional pool cap. The client itself
// is tested beside it (dsh-client*), so this file stands in for it.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DshWorkerPool, dshWorkerConcurrency, DSH_WORKER_MAX_CONCURRENCY } from '../src/dsh-worker.mjs';
import { taskScope } from '../src/dsh-session-book.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { DshSessionBook } from '../src/dsh-session-book.mjs';
import { Store } from '../src/store.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { ovsaPayload } from './dsh-ovsa-fixture.mjs';

function lostError(message = 'dsh exited (code 1, signal null)') {
  const error = new Error(message);
  error.code = 'DSH_CONNECTION_LOST';
  error.name = 'DshConnectionLostError';
  return error;
}

// The fake client below plays the wire layer: tests write DSH-shaped payloads
// and the shared helper normalizes them into the OVSA payload the daemon consumes.
function fakeClient({ prompt = null, wait = null, consumePrompt = true, holdCancelWait = false, emitOnOpen = null } = {}) {
  const client = {
    running: true,
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000, releaseTimeoutMs: 1_000 },
    leases: [],
    lostHandlers: new Set(),
    failOpen: null,
    failResume: null,
    failAuthority: null,
    prompt: prompt ?? ((lease) => {
      lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'finished' }] },
        usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2, reasoningTokens: 1 } } });
      lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    }),
    wait: wait ?? (() => Promise.resolve()),
    lease(spec) {
      const lease = {
        spec,
        sessionId: randomUUID(),
        attempt: randomUUID(),
        authority: spec.authority,
        state: 'new',
        calls: [],
        resumes: [],
        authorityUpdates: [],
        notifications: new Set(),
        releases: 0,
        eventStream: null,
        ovsaSeq: 0,
        failOpen: () => client.failOpen,
        failResume: () => client.failResume,
        async open() {
          if (client.failOpen) { lease.state = 'failed'; throw client.failOpen; }
          lease.state = 'open';
          if (emitOnOpen) {
            for (const item of emitOnOpen(lease)) {
              if (item.gap) lease.emitGap(item.gap.fromSeq, item.gap.toSeq, item.gap.reason);
              else lease.emit(item);
            }
          }
          return { sessionId: lease.sessionId, cwd: spec.cwd };
        },
        async resume(sessionId) {
          lease.resumes.push(sessionId);
          lease.sessionId = sessionId;
          if (client.failResume) { lease.state = 'failed'; throw client.failResume; }
          lease.state = 'open';
          return { sessionId };
        },
        async setAuthority(authority) {
          if (client.failAuthority) throw client.failAuthority;
          if (lease.authority === authority) return { authority };
          lease.calls.push({ method: 'ovsa/session/authority', params: { authority } });
          lease.authorityUpdates.push(authority);
          lease.authority = authority;
          return { authority };
        },
        request(method, params) {
          lease.calls.push({ method, params });
          if (method === 'session/prompt') {
            const messageId = randomUUID();
            lease.promptId = messageId;
            // DSH reports the prompt's user message; the worker proves the
            // accepted input was consumed against this id.
            if (consumePrompt) lease.emit({ type: 'user/message', data: { id: messageId } });
            client.prompt(lease, params);
            return Promise.resolve({ messageId });
          }
          if (method === 'session/wait') {
            // After a cancel the session is idle; a test can hold the cancel's
            // own wait to prove the stop path really waits for it.
            if (lease.cancelSettled) {
              return holdCancelWait
                ? new Promise((resolve) => { lease.releaseCancelWait = resolve; })
                : Promise.resolve({});
            }
            return client.wait(lease);
          }
          if (method === 'session/cancel') {
            lease.cancelled = (lease.cancelled ?? 0) + 1;
            if (!lease.cancelSettled) {
              lease.cancelSettled = true;
              lease.emit({ type: 'turn/end', data: { reason: { kind: 'aborted' } } });
            }
            // The turn's own main wait is released by the abort; the cancel's
            // separate idle wait is the one the stop path must not skip.
            lease.releaseWait?.({});
            return Promise.resolve({ cancelled: true });
          }
          return Promise.resolve({});
        },
        onNotification(fn) {
          lease.notifications.add(fn);
          return () => lease.notifications.delete(fn);
        },
        async release() {
          lease.state = 'sealed';
          lease.releases += 1;
        },
        emit(event) {
          // The wire layer allocates the OVSA seq before mapping; the fake does
          // the same so continuity checks see the dense 1,2,3… stream.
          const type = event.type;
          const seq = ++lease.ovsaSeq;
          const params = {
            sessionId: lease.sessionId, seq, sourceSeq: seq,
            turnId: type === 'user/message' ? null : 1,
            type, payload: ovsaPayload(type, event.data ?? event.payload ?? {}),
          };
          if (!lease.eventStream.observeEvent(params)) return;
          for (const fn of lease.notifications) fn({ method: DSH_OVSA_NOTIFICATIONS.event, params });
        },
        emitGap(fromSeq, toSeq, reason = 'translate_failed') {
          // Like the wire: the range's seqs were allocated before the gap.
          if (toSeq > lease.ovsaSeq) lease.ovsaSeq = toSeq;
          lease.eventStream.observeGap({ fromSeq, toSeq, reason });
        },
        emitStatus(status) {
          for (const fn of lease.notifications) {
            fn({ method: DSH_OVSA_NOTIFICATIONS.status, params: { sessionId: lease.sessionId, status } });
          }
        },
        lose(error) {
          lease.state = 'lost';
          if (lease.rejectWait) lease.rejectWait(error);
        },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      client.leases.push(lease);
      return lease;
    },
    onConnectionLost(fn) {
      client.lostHandlers.add(fn);
      return () => client.lostHandlers.delete(fn);
    },
    replacedHandlers: new Set(),
    onProcessReplaced(fn) {
      client.replacedHandlers.add(fn);
      return () => client.replacedHandlers.delete(fn);
    },
    // The client replaced its process at an idle boundary: the leases are gone,
    // the sessions stay recorded.
    replace() {
      for (const lease of client.leases) {
        if (lease.state === 'open' || lease.state === 'new' || lease.state === 'opening') lease.state = 'lost';
      }
      for (const fn of client.replacedHandlers) fn();
    },
    lose(message) {
      const error = lostError(message);
      client.running = false;
      for (const lease of client.leases) lease.lose(error);
      for (const fn of client.lostHandlers) fn(error);
      return error;
    },
  };
  return client;
}

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-lease-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: path.join(dir, 'data'), workspace: path.join(dir, 'workspace'), sendTimeoutMs: 30_000,
    actionSocketPath: localSocketPath(path.join(dir, 'data')), actionMcpPath: '/core/actions/mcp.mjs',
    agentName: 'Vika', profile: 'test-profile', dshSkillRoots: [],
  };
  const task = (fields = {}) => ({
    id: 't1', runtime: 'dsh', session_id: '6d0f2a51-0000-4000-8000-000000000001',
    native_session: null, workdir: path.join(dir, 'workspace', 'tasks', 't1'), turns: 1, ...fields,
  });
  const cachePolicy = (current) => {
    const file = path.join(config.dataDir, 'workers', current.id, 'worker-policy.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, assembleWorkerPolicy(config, { runtime: 'dsh' }));
  };
  return { dir, config, task, cachePolicy };
}

const calls = (lease, method) => lease.calls.filter((call) => call.method === method);

describe('DshWorkerPool', () => {
  it('runs a turn as one worker lease: bind, prompt, wait, and no release', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const sessions = [];
    const handle = pool.start({ task: task(), prompt: 'do the work', authority: 'tok-1',
      policy: 'POLICY', model: null, effort: null, onSession: (id) => sessions.push(id) });
    const result = await handle.done;
    assert.equal(result.error, null);
    assert.equal(result.text, 'finished');
    assert.deepEqual(result.usage, { inputTokens: 14, cachedInputTokens: 4, outputTokens: 2, reasoningTokens: 1 });
    const lease = client.leases[0];
    assert.equal(client.leases.length, 1);
    assert.equal(result.nativeSession, lease.sessionId);
    assert.deepEqual(sessions, [lease.sessionId]);
    assert.equal(lease.spec.role, 'worker');
    assert.equal(lease.spec.owner, 'task:t1');
    assert.equal(lease.spec.cwd, task().workdir);
    assert.equal(lease.spec.policy, 'POLICY');
    assert.equal(lease.spec.socketPath, config.actionSocketPath);
    assert.equal(lease.spec.authority, 'tok-1');
    assert.ok(Array.isArray(lease.spec.skillDirs));
    assert.deepEqual(calls(lease, 'session/prompt').map((call) => call.params.contentBlocks),
      [[{ type: 'text', text: 'do the work' }]]);
    assert.equal(calls(lease, 'session/wait').length, 1);
    assert.equal(calls(lease, 'session/steer').length, 0);
    // The session stays open for the task's next turn: DSH cannot resume a
    // sealed session.
    assert.equal(lease.releases, 0);
    assert.equal(lease.state, 'open');
  });

  it('selects the task’s model and effort on the session before its first input', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'work', authority: 'tok', policy: 'P',
      model: 'local/fake-model', effort: 'high' }).done;
    assert.equal(result.error, null);
    const methods = client.leases[0].calls.map((call) => call.method);
    assert.deepEqual(methods, ['superagent/session/model/select', 'session/prompt', 'session/wait']);
    assert.deepEqual(calls(client.leases[0], 'superagent/session/model/select')[0].params,
      { provider: 'local', model: 'fake-model', reasoningEffort: 'high' });
    // An effort without a task model follows the process handshake's route.
    const second = await pool.start({ task: task({ id: 't2' }), prompt: 'more', authority: 'tok',
      policy: 'P', model: null, effort: 'low' }).done;
    assert.equal(second.error, null);
    assert.deepEqual(calls(client.leases[1], 'superagent/session/model/select')[0].params,
      { provider: client.handshake.provider, model: client.handshake.model, reasoningEffort: 'low' });
  });

  it('reuses the task’s session lease instead of opening or resuming again', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const client = fakeClient();
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const first = await pool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    const session = first.nativeSession;
    cachePolicy(task());
    const second = await pool.start({ task: task({ native_session: session, turns: 2 }), prompt: 'two',
      authority: 'tok-2', policy: 'P', model: null, effort: null }).done;
    assert.equal(second.error, null);
    assert.equal(client.leases.length, 1);
    assert.equal(calls(client.leases[0], 'session/prompt').length, 2);
    // The session keeps its MCP closure, so its authority must move to this
    // turn's token before the prompt, not stay on the revoked one.
    assert.deepEqual(client.leases[0].authorityUpdates, ['tok-2']);
    assert.equal(client.leases[0].authority, 'tok-2');
    const methods = client.leases[0].calls.map((call) => call.method);
    assert.ok(methods.lastIndexOf('ovsa/session/authority') > methods.indexOf('session/wait'),
      'authority moves after the first turn and before the second prompt');
    assert.ok(methods.lastIndexOf('ovsa/session/authority') < methods.lastIndexOf('session/prompt'));
    assert.equal(client.leases[0].releases, 0);
    assert.equal(second.nativeSession, session);
  });

  it('drops the lease of a failed turn so the next turn opens a new session', async (t) => {
    const { config, task } = setup(t);
    let failing = true;
    const client = fakeClient({
      prompt: (lease) => {
        if (failing) {
          lease.emit({ type: 'turn/end', data: { reason: { kind: 'error',
            error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } } });
          return;
        }
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'recovered' }] } } });
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const failed = await pool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(failed.error, 'rate limited');
    assert.deepEqual(failed.failure, { status: 429, code: 'RATE_LIMIT' });
    // The task records no session after a failed turn, and its lease is sealed
    // rather than left open to be reused by mistake.
    assert.equal(client.leases[0].releases, 1);
    failing = false;
    const next = await pool.start({ task: task({ turns: 2 }), prompt: 'two', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(next.error, null);
    assert.equal(client.leases.length, 2);
    assert.equal(client.leases[1].state, 'open');
    assert.equal(client.leases[1].sessionId === client.leases[0].sessionId, false);
  });

  it('records a successful turn in the task scope, never in the router scope', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const router = store.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'router:1' });
    store.publishScopedSession(router, { sessionId: 'router-session', runtime: 'dsh' });
    const book = new DshSessionBook({ client, store });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    const result = await pool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, null);
    const record = book.taskSession('t1');
    assert.equal(record.scopeKey, 'task:t1');
    assert.equal(record.sessionId, result.nativeSession);
    assert.equal(record.runtime, 'dsh');
    assert.equal(record.sessionReady, true);
    assert.equal(store.getGlobalSession().sessionId, 'router-session',
      'a task write cannot move the router session');
  });

  it('clears only its own task ledger row after a failed turn', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => lease.emit({ type: 'turn/end', data: { reason: { kind: 'error',
        error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } } }),
    });
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    const seed = store.claimScopedSession({ scopeKey: 'task:t2', kind: 'task', taskId: 't2', owner: 'turn-2' });
    store.publishScopedSession(seed, { sessionId: 'other-task-session' });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    await pool.start({ task: task({ native_session: 'stale' }), prompt: 'one', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    const cleared = book.taskSession('t1');
    assert.equal(cleared.sessionId, null, 'the failed turn leaves no session to resume');
    assert.equal(book.taskSession('t2').sessionId, 'other-task-session',
      'another task scope is untouched');
  });

  it('a later failed turn clears the session an earlier turn published', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    let failing = false;
    const client = fakeClient({
      prompt: (lease) => {
        if (failing) {
          lease.emit({ type: 'turn/end', data: { reason: { kind: 'error',
            error: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } } });
          return;
        }
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    const first = await pool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(first.error, null);
    const session = first.nativeSession;
    assert.equal(book.taskSession('t1').sessionId, session);
    failing = true;
    const second = task({ native_session: session, turns: 2 });
    cachePolicy(second);
    const failed = await pool.start({ task: second, prompt: 'two', authority: 'tok-2', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(failed.error, 'rate limited');
    assert.equal(book.taskSession('t1').sessionId, null,
      'the failed turn drops the session the earlier turn published');
    assert.equal(client.leases[0].releases, 1);
  });

  it('resumes the ledger session even when the task row still names another', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const client = fakeClient();
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    const seed = book.claimTask('t1', 'turn-before');
    book.publishTask(seed, { sessionId: 'ledger-session' });
    const current = task({ native_session: 'task-row-session', turns: 2 });
    cachePolicy(current);
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    const result = await pool.start({ task: current, prompt: 'again', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, null);
    assert.equal(client.leases[0].sessionId, 'ledger-session');
    assert.equal(book.taskSession('t1').sessionId, 'ledger-session');
  });

  it('treats an empty ledger row as authoritative over a stale task projection', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    const failed = book.claimTask('t1', 'turn-before');
    book.publishTask(failed, { sessionId: 'gone-session' });
    book.clearTask(failed);
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    const result = await pool.start({ task: task({ native_session: 'stale-projection' }), prompt: 'one',
      authority: 'tok', policy: 'P', model: null, effort: null }).done;
    assert.equal(result.error, null);
    assert.notEqual(client.leases[0].sessionId, 'stale-projection',
      'the task row projection cannot revive a session the ledger cleared');
    assert.equal(calls(client.leases[0], 'session/prompt').length, 1);
  });

  it('keeps the published session across a transient resume failure', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());

    const firstClient = fakeClient();
    const firstBook = new DshSessionBook({ client: firstClient, store });
    const firstPool = new DshWorkerPool({ client: firstClient, config, book: firstBook });
    const first = await firstPool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(first.error, null);
    const session = first.nativeSession;
    await firstPool.close();

    // A new process that cannot resume right now: the checkpoint is a passing
    // failure, not a reason to forget the session.
    const secondClient = fakeClient();
    secondClient.failResume = new Error('dsh is temporarily unavailable');
    const secondBook = new DshSessionBook({ client: secondClient, store });
    const secondPool = new DshWorkerPool({ client: secondClient, config, book: secondBook });
    t.after(() => secondPool.close());
    const second = task({ native_session: session, turns: 2 });
    cachePolicy(second);
    const failed = await secondPool.start({ task: second, prompt: 'two', authority: 'tok-2', policy: 'P',
      model: null, effort: null }).done;
    assert.match(failed.error, /temporarily unavailable/);
    assert.equal(secondBook.taskSession('t1').sessionId, session,
      'a transient failure keeps the checkpoint for the next turn');

    secondClient.failResume = null;
    const retried = await secondPool.start({ task: task({ native_session: session, turns: 3 }), prompt: 'three',
      authority: 'tok-3', policy: 'P', model: null, effort: null }).done;
    assert.equal(retried.error, null);
    assert.equal(retried.nativeSession, session, 'the next turn resumes the checkpoint it kept');
  });

  it('does not shadow a pre-ledger task\'s checkpoint when its first lease never runs', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const client = fakeClient();
    client.failResume = new Error('dsh is temporarily unavailable');
    const book = new DshSessionBook({ client, store });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());
    const pre = task({ native_session: 'pre-ledger-session', turns: 2 });
    cachePolicy(pre);
    const failed = await pool.start({ task: pre, prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.match(failed.error, /temporarily unavailable/);
    assert.equal(book.taskSession('t1'), null,
      'a row the failed claim created must not become the authoritative empty session');

    client.failResume = null;
    const retried = await pool.start({ task: task({ native_session: 'pre-ledger-session', turns: 3 }), prompt: 'two',
      authority: 'tok-2', policy: 'P', model: null, effort: null }).done;
    assert.equal(retried.error, null);
    assert.equal(retried.nativeSession, 'pre-ledger-session',
      'the projection stays the resume target until a turn really runs');
    assert.equal(book.taskSession('t1').sessionId, 'pre-ledger-session');
  });

  it('releases the empty row a pre-ledger claim created when setAuthority fails', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const client = fakeClient();
    client.failAuthority = new Error('authority endpoint unavailable');
    const book = new DshSessionBook({ client, store });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());
    const pre = task({ native_session: 'pre-ledger-session', turns: 2 });
    cachePolicy(pre);
    const failed = await pool.start({ task: pre, prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.match(failed.error, /authority endpoint unavailable/);
    assert.equal(book.taskSession('t1'), null);

    client.failAuthority = null;
    const retried = await pool.start({ task: task({ native_session: 'pre-ledger-session', turns: 3 }), prompt: 'two',
      authority: 'tok-2', policy: 'P', model: null, effort: null }).done;
    assert.equal(retried.error, null);
    assert.equal(retried.nativeSession, 'pre-ledger-session');
  });

  it('restores a recorded session instead of opening one', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const client = fakeClient();
    const current = task({ native_session: 'stored-session', turns: 2 });
    cachePolicy(current);
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: current, prompt: 'again', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, null);
    assert.equal(result.nativeSession, 'stored-session');
    assert.equal(client.leases[0].sessionId, 'stored-session');
    assert.equal(client.leases[0].state, 'open');
    assert.deepEqual(calls(client.leases[0], 'session/prompt').map((call) => call.params.contentBlocks),
      [[{ type: 'text', text: 'again' }]]);
  });

  it('re-leases a task session by its ledger id after the process was replaced', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const first = await pool.start({ task: task({ turns: 2 }), prompt: 'one', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    assert.equal(first.error, null);
    const session = first.nativeSession;
    assert.equal(pool.book.entry(taskScope('t1'), 't1')?.lease.state, 'open', 'the worker keeps its lease');

    client.replace(); // the client recycled the process under an idle boundary
    assert.equal(pool.book.entry(taskScope('t1'), 't1'), null, 'the dead lease is not kept');

    const next = await pool.start({ task: task({ native_session: session, turns: 3 }), prompt: 'two',
      authority: 'tok', policy: 'P', model: null, effort: null }).done;
    assert.equal(next.error, null);
    assert.equal(client.leases.length, 2, 'the next turn leases the new process');
    assert.deepEqual(client.leases[1].resumes, [session], 'and resumes the recorded session by id');
  });

  it('turns a swept session into a fresh start rather than a failed task', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const client = fakeClient();
    client.failResume = new Error('session "gone" does not exist');
    const current = task({ native_session: 'gone', turns: 2 });
    cachePolicy(current);
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: current, prompt: 'again', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.sessionLost, true);
    assert.match(result.error, /does not exist/);
    assert.equal(client.leases[0].releases, 1);
    assert.equal(pool.book.entry(taskScope(current.id), current.id), null,
      'the swept session leaves no live lease in the book');
  });

  it('restarts the session when the wait reports it gone, instead of failing the task', async (t) => {
    const { config, task } = setup(t);
    // The bridge answers `unknown SDK session:` as SESSION_NOT_FOUND; the text
    // alone is not one the stock-message regex recognises.
    const client = fakeClient({
      wait: () => Promise.reject(Object.assign(new Error('unknown SDK session: gone'),
        { data: { code: 'SESSION_NOT_FOUND' } })),
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const current = task({ native_session: 'gone', turns: 2 });
    const result = await pool.start({ task: current, prompt: 'again', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.sessionLost, true, 'a vanished session is a session restart, not a task failure');
    assert.match(result.error, /session lost.*unknown SDK session/);
    assert.equal(pool.book.taskSession(current.id), null,
      'the failed turn leaves no session for the next turn to resume');
    assert.equal(client.leases[0].releases, 1, 'the dead lease is sealed');
  });

  it('classifies a lost connection mid-turn as a transient failure and keeps the task resumable', async (t) => {
    const { config, task } = setup(t);
    let hold = true;
    const client = fakeClient({ wait: (lease) => (hold
      ? new Promise((_resolve, reject) => { lease.rejectWait = reject; })
      : Promise.resolve()) });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const handle = pool.start({ task: task(), prompt: 'long', authority: 'tok', policy: 'P',
      model: null, effort: null });
    await new Promise((resolve) => setImmediate(resolve));
    const session = client.leases[0].sessionId;
    client.lose();
    const result = await handle.done;
    assert.match(result.error, /dsh connection lost/);
    assert.equal(result.connectionLost, true);
    assert.equal(result.nativeSession, session);
    // The daemon restarts the client after a loss; the task's recorded session
    // is restored on the new process.
    client.running = true;
    client.stateName = 'running';
    hold = false;
    const next = await pool.start({ task: task({ native_session: session, turns: 2 }), prompt: 'two',
      authority: 'tok', policy: 'P', model: null, effort: null }).done;
    assert.equal(next.error, null);
    assert.equal(client.leases.length, 2);
    assert.equal(client.leases[1].sessionId, session);
  });

  it('stops a turn by cancelling it, and reports it as stopped', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      holdCancelWait: true,
      wait: (lease) => new Promise((resolve) => { lease.releaseWait = resolve; }),
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const handle = pool.start({ task: task(), prompt: 'long', authority: 'tok', policy: 'P',
      model: null, effort: null });
    await new Promise((resolve) => setImmediate(resolve));
    let settled = false;
    handle.done.then(() => { settled = true; });
    handle.stop();
    await new Promise((resolve) => setImmediate(resolve));
    // The abort released the turn's main wait; only the cancel's own idle wait
    // is still pending, and `done` must wait for it.
    assert.equal(settled, false, 'stop does not report before the session is idle');
    client.leases[0].releaseCancelWait({});
    const result = await handle.done;
    assert.equal(result.error, 'stopped');
    assert.equal(client.leases[0].cancelled, 1);
    assert.deepEqual(calls(client.leases[0], 'session/cancel')[0].params,
      { sessionId: client.leases[0].sessionId, keepInbox: false });
    assert.equal(client.leases[0].releases, 0);
  });

  it('keeps the ledger session when a turn is stopped with the daemon', async (t) => {
    const { config, task } = setup(t);
    let hold = false;
    const client = fakeClient({
      holdCancelWait: true,
      wait: (lease) => (hold
        ? new Promise((resolve) => { lease.releaseWait = resolve; })
        : Promise.resolve({})),
    });
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const book = new DshSessionBook({ client, store });
    const pool = new DshWorkerPool({ client, config, book });
    t.after(() => pool.close());

    const first = await pool.start({ task: task(), prompt: 'one', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(first.error, null);
    const session = first.nativeSession;
    hold = true;
    const second = pool.start({ task: task({ native_session: session, turns: 2 }), prompt: 'long',
      authority: 'tok-2', policy: 'P', model: null, effort: null });
    await new Promise((resolve) => setImmediate(resolve));
    let settled = false;
    second.done.then(() => { settled = true; });
    second.stop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    client.leases[0].releaseCancelWait({});
    const result = await second.done;
    assert.equal(result.error, 'stopped');
    const record = book.taskSession('t1');
    assert.equal(record.sessionId, session, 'a stopped turn keeps the session it ran in');
    assert.equal(record.sessionReady, true);
    assert.equal(client.leases[0].releases, 0);
  });

  it('treats max-tokens as a truncated success, not a failed turn', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => {
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'cut' }] },
          usage: { inputTokens: 2, outputTokens: 1 } } });
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } });
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'long answer', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    assert.equal(result.error, null);
    assert.equal(result.truncated, true);
    assert.equal(result.text, 'cut');
  });

  it('sends neither a prompt nor a cancel when stopped before the first input', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    let handle;
    let sessions = 0;
    handle = pool.start({
      task: task(), prompt: 'never sent', authority: 'tok', policy: 'P', model: null, effort: null,
      onSession: () => { sessions += 1; handle.stop(); },
    });
    const result = await handle.done;
    assert.equal(result.error, 'stopped');
    assert.equal(sessions, 1);
    assert.equal(client.leases.length, 1);
    assert.equal(calls(client.leases[0], 'session/prompt').length, 0);
    assert.equal(calls(client.leases[0], 'session/cancel').length, 0);
    assert.equal(client.leases[0].releases, 0);
  });

  it('reports a cancelled turn as a failure and drops the lease', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => lease.emit({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'work', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    assert.equal(result.error, 'dsh turn ended: cancelled');
    assert.equal(result.truncated, false);
    // A failed turn drops the lease, so the next turn opens a new session.
    assert.equal(client.leases[0].releases, 1);
  });

  it('waits again after a forked turn/end for the parent turn to finish', async (t) => {
    const { config, task } = setup(t);
    let waits = 0;
    const client = fakeClient({
      prompt: (lease) => {
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'parent' }] } } });
      },
      wait: (lease) => {
        waits += 1;
        lease.emit({ type: 'turn/end', data: { reason: { kind: waits === 1 ? 'forked' : 'completed' } } });
        return Promise.resolve();
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'fork', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    assert.equal(result.error, null);
    assert.equal(result.text, 'parent');
    // The forked event does not end the turn; the completed one does.
    assert.equal(waits, 2);
  });

  it('never reports an accepted prompt as successful when DSH did not confirm consuming it', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      consumePrompt: false,
      prompt: (lease) => lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'dropped', authority: 'tok',
      policy: 'P', model: null, effort: null }).done;
    assert.match(result.error, /confirm consumption/);
    assert.equal(result.unconfirmed, true);
    assert.equal(calls(client.leases[0], 'session/wait').length, 3);
    // The input is not replayed in the same session and the turn is not a success.
    assert.equal(client.leases[0].releases, 1);
  });

  it('adopts a loss observed before the turn listener was attached', async (t) => {
    const { config, task } = setup(t);
    // The lease tracker exists from lease construction; this gap arrives during
    // open(), before `_run` attaches its listener and opens the turn window.
    const client = fakeClient({
      emitOnOpen: () => [{ gap: { fromSeq: 1, toSeq: 1, reason: 'oversized' } }],
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'work', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, 'dsh event stream gap: seq 1..1');
    assert.equal(result.eventsLost, true);
    assert.deepEqual(result.eventsLostRanges, [
      { kind: 'gap', fromSeq: 1, toSeq: 1, reason: 'oversized' },
    ]);
    // The prompt's own user/message is seq 2 (the gap covered seq 1), so the
    // input is still proven consumed and the failure is the gap, not unconfirmed.
    assert.equal(result.unconfirmed, undefined);
    assert.equal(client.leases[0].releases, 1);
  });

  it('fails the turn on a gap: eventsLost metadata, non-transient, lease closed', async (t) => {
    const { config, task } = setup(t);
    let gap = true;
    const client = fakeClient({
      prompt: (lease) => {
        if (gap) lease.emitGap(2, 2, 'oversized');
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'work', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    gap = false;
    assert.equal(result.error, 'dsh event stream gap: seq 2..2');
    assert.equal(result.eventsLost, true);
    assert.equal(result.truncated, false);
    assert.equal(result.failure, undefined, 'a gap is not a model failure');
    assert.deepEqual(result.eventsLostRanges, [
      { kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'oversized' },
    ]);
    // Non-connectionLost failed turn: ledger cleared and the lease sealed.
    assert.equal(client.leases[0].releases, 1);
    assert.equal(pool.book.taskSession('t1')?.sessionId ?? null, null);
    // The next turn opens a new session instead of resuming the failed one.
    const next = await pool.start({ task: task({ turns: 2 }), prompt: 'next', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(next.error, null);
    assert.equal(client.leases.length, 2);
  });

  it('fails a max-tokens turn on an unannounced jump instead of reporting truncation', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => {
        lease.ovsaSeq += 1; // the assistant seq is allocated but never delivered
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'cut' }] } } });
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } });
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'work', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, 'dsh event stream gap: seq 2..2');
    assert.equal(result.eventsLost, true);
    assert.equal(result.truncated, false);
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.eventsLostRanges, [
      { kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'unannounced' },
    ]);
  });

  it('prefers the gap message when the accepted input was also unconfirmed', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      consumePrompt: false,
      prompt: (lease) => {
        lease.emitGap(1, 1, 'serialize_failed');
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const result = await pool.start({ task: task(), prompt: 'dropped', authority: 'tok', policy: 'P',
      model: null, effort: null }).done;
    assert.equal(result.error, 'dsh event stream gap: seq 1..1');
    assert.equal(result.unconfirmed, true, 'the unconfirmed input is still reported');
    assert.equal(result.eventsLost, true);
    assert.equal(client.leases[0].releases, 1);
    assert.equal(calls(client.leases[0], 'session/wait').length, 3);
  });

  it('keeps a stopped turn stopped and records its lost events as metadata', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      holdCancelWait: true,
      prompt: (lease) => lease.emitGap(2, 2, 'oversized'),
      wait: (lease) => new Promise((resolve) => { lease.releaseWait = resolve; }),
    });
    const pool = new DshWorkerPool({ client, config });
    t.after(() => pool.close());
    const handle = pool.start({ task: task(), prompt: 'long', authority: 'tok', policy: 'P',
      model: null, effort: null });
    await new Promise((resolve) => setImmediate(resolve));
    handle.stop();
    await new Promise((resolve) => setImmediate(resolve));
    client.leases[0].releaseCancelWait({});
    const result = await handle.done;
    assert.equal(result.error, 'stopped', 'cancellation/stop semantics are preserved');
    assert.equal(result.eventsLost, true, 'the loss is not lost');
    assert.deepEqual(result.eventsLostRanges, [
      { kind: 'gap', fromSeq: 2, toSeq: 2, reason: 'oversized' },
    ]);
    assert.equal(client.leases[0].releases, 0, 'a stopped turn keeps its session');
  });

  it('leaves turns to the scheduler by default, with an optional cap', async (t) => {
    assert.equal(dshWorkerConcurrency({}), Number.POSITIVE_INFINITY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 4 }), 4);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 99 }), DSH_WORKER_MAX_CONCURRENCY);
    assert.equal(dshWorkerConcurrency({ dshWorkerConcurrency: 0 }), Number.POSITIVE_INFINITY);
    const { config, task } = setup(t);
    const gates = [];
    const client = fakeClient({
      prompt: (lease) => lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      wait: (lease) => new Promise((resolve) => { gates.push({ lease, resolve }); }),
    });
    const pool = new DshWorkerPool({ client, config, limit: 2 });
    t.after(() => pool.close());
    const handles = [1, 2, 3, 4, 5].map((n) => pool.start({ task: task({ id: `t${n}` }), prompt: `p${n}`,
      authority: 'tok', policy: 'P', model: null, effort: null }));
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    await tick(); await tick();
    assert.equal(pool.running, 2);
    assert.equal(pool.queued, 3);
    assert.equal(client.leases.length, 2);
    gates[0].resolve();
    await tick(); await tick();
    assert.equal(client.leases.length, 3);
    while (gates.length) { gates.shift().resolve(); await tick(); await tick(); }
    await Promise.all(handles.map((handle) => handle.done));
    assert.equal(pool.running, 0);
    assert.equal(pool.queued, 0);
    assert.equal(client.leases.length, 5);
  });
});

describe('WorkerExecutor over the shared DSH client', () => {
  it('sends a DSH task to the lease pool and keeps its session id in the result', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const seen = [];
    const handle = executor.start({ task: task(), prompt: 'work', authority: 'tok',
      onSession: (id) => seen.push(id) });
    const result = await handle.done;
    assert.equal(result.error, null);
    assert.equal(result.text, 'finished');
    assert.equal(client.leases.length, 1);
    assert.equal(result.nativeSession, client.leases[0].sessionId);
    assert.deepEqual(seen, [result.nativeSession]);
    assert.equal(executor.dshWorkerLimit, Number.POSITIVE_INFINITY);
  });

  it('marks a lost shared connection transient, so the turn runs again', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({ wait: (lease) => new Promise((_resolve, reject) => { lease.rejectWait = reject; }) });
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const handle = executor.start({ task: task(), prompt: 'work', authority: 'tok' });
    await new Promise((resolve) => setImmediate(resolve));
    client.lose('dsh connection lost: dsh exited (code 1, signal null)');
    const result = await handle.done;
    assert.equal(result.transient, true);
    assert.match(result.error, /connection lost/);
  });

  it('reports a gap turn as a non-transient failure, so the scheduler does not replay it', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => {
        lease.emitGap(2, 2, 'translate_failed');
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const result = await executor.start({ task: task(), prompt: 'work', authority: 'tok' }).done;
    assert.equal(result.error, 'dsh event stream gap: seq 2..2');
    assert.equal(result.transient, false, 'a gap may follow side effects; never retry automatically');
    assert.equal(result.eventsLost, true);
    assert.equal(result.connectionLost, undefined);
  });

  it('keeps a gap final when the process died too, so a lost turn is never replayed', async (t) => {
    const { config, task } = setup(t);
    // The bridge dropped a range (the turn ran), then the process died before
    // the turn closed. The connection loss alone would be transient, but a
    // retry would re-run input whose effects are unknown.
    const client = fakeClient({
      prompt: (lease) => { lease.emitGap(2, 2, 'translate_failed'); },
      wait: (lease) => new Promise((_resolve, reject) => { lease.rejectWait = reject; }),
    });
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const handle = executor.start({ task: task(), prompt: 'work', authority: 'tok' });
    await new Promise((resolve) => setImmediate(resolve));
    client.lose('dsh connection lost: dsh exited (code 1, signal null)');
    const result = await handle.done;
    assert.equal(result.error, 'dsh event stream gap: seq 2..2', 'the lost events are the verdict');
    assert.equal(result.eventsLost, true);
    assert.equal(result.connectionLost, true);
    assert.equal(result.transient, false, 'lost events are never replayed, not even after a process loss');
  });

  it('keeps a gap final when the session vanished too, instead of replaying on a new session', async (t) => {
    const { config, task, cachePolicy } = setup(t);
    const client = fakeClient({
      prompt: (lease) => { lease.emitGap(2, 2, 'serialize_failed'); },
      wait: () => Promise.reject(Object.assign(new Error('unknown SDK session: gone'),
        { data: { code: 'SESSION_NOT_FOUND' } })),
    });
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const current = task({ native_session: 'gone', turns: 2 });
    cachePolicy(current);
    const result = await executor.start({ task: current, prompt: 'again', authority: 'tok' }).done;
    assert.equal(result.error, 'dsh event stream gap: seq 2..2');
    assert.equal(result.eventsLost, true);
    assert.equal(result.sessionLost, true);
    assert.equal(result.transient, false, 'a lost turn is not replayed on a fresh session');
  });

  it('keeps high-seq gap losses non-transient across seq/status collisions', async (t) => {
    const { config, task } = setup(t);
    // 402 (quota regex), 429/500..599 (HTTP transient regex), 3003/3083
    // (gateway recoverable regex): the gap text embeds the seq by contract, so
    // the classifier must exempt the gap prefix before reading those numbers.
    for (const seq of [402, 429, 500, 599, 3003, 3083]) {
      const client = fakeClient({
        prompt: (lease) => {
          lease.emitGap(seq, seq, 'oversized');
          lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
      });
      const executor = new WorkerExecutor({ config, dshClient: client });
      try {
        const result = await executor.start({ task: task(), prompt: 'work', authority: 'tok' }).done;
        assert.equal(result.error, `dsh event stream gap: seq 2..${seq}`, `seq ${seq}`);
        assert.equal(result.transient, false, `seq ${seq} must not be retried`);
        assert.equal(result.failure, undefined, `seq ${seq} is not a model failure`);
        assert.equal(result.eventsLost, true, `seq ${seq}`);
        assert.equal(result.connectionLost, undefined, `seq ${seq}`);
        assert.deepEqual(result.eventsLostRanges, [
          { kind: 'gap', fromSeq: 2, toSeq: seq - 1, reason: 'unannounced' },
          { kind: 'gap', fromSeq: seq, toSeq: seq, reason: 'oversized' },
        ], `seq ${seq}`);
        assert.equal(client.leases.length, 1, `seq ${seq} opened one lease`);
        assert.equal(client.leases[0].releases, 1, `seq ${seq}: non-connectionLost failure closes the lease`);
        assert.equal(executor.dshPool.book.taskSession('t1')?.sessionId ?? null, null,
          `seq ${seq}: the failed turn clears the ledger row`);
      } finally {
        await executor.close();
      }
    }
  });

  it('carries a cut-short answer through the executor result unchanged', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient({
      prompt: (lease) => {
        lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'cut' }] } } });
        lease.emit({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } });
      },
    });
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const result = await executor.start({ task: task(), prompt: 'long answer', authority: 'tok' }).done;
    assert.equal(result.error, null);
    assert.equal(result.truncated, true, 'the executor does not drop the field the task report reads');
    assert.equal(result.text, 'cut');
  });

  it('fences a changed worker policy on the ledger session while the projection is empty', async (t) => {
    const { config, task } = setup(t);
    const store = new Store(path.join(config.dataDir, 'state.sqlite3'),
      { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    t.after(() => store.close());
    const client = fakeClient();
    const book = new DshSessionBook({ client, store });
    const claim = book.claimTask('t1', 'attempt-old');
    book.publishTask(claim, { sessionId: 'ledger-session' });
    const policyFile = path.join(config.dataDir, 'workers', 't1', 'worker-policy.md');
    fs.mkdirSync(path.dirname(policyFile), { recursive: true });
    fs.writeFileSync(policyFile, 'OLD POLICY');
    const executor = new WorkerExecutor({ config, dshClient: client, sessionBook: book });
    t.after(() => executor.close());
    const result = await executor.start({ task: task({ native_session: null, turns: 2 }), prompt: 'work',
      authority: 'tok' }).done;
    assert.equal(result.sessionLost, true);
    assert.match(result.error, /policy changed/);
    assert.equal(client.leases.length, 0, 'a session with a changed policy is not resumed');
  });

  it('retries a turn the scheduler admits while the shared client is down', async (t) => {
    const { config, task } = setup(t);
    const client = fakeClient();
    client.running = false;
    client.stateName = 'stopped';
    const executor = new WorkerExecutor({ config, dshClient: client });
    t.after(() => executor.close());
    const result = await executor.start({ task: task(), prompt: 'work', authority: 'tok' }).done;
    assert.equal(result.transient, true);
    assert.match(result.error, /dsh client is stopped/);
    assert.equal(client.leases.length, 0);
  });

  it('creates no worker pool when no shared client is handed over', () => {
    const executor = new WorkerExecutor({ config: {} });
    assert.equal(executor.dshPool, null);
    assert.equal(executor.dshWorkerLimit, Number.POSITIVE_INFINITY);
  });
});
