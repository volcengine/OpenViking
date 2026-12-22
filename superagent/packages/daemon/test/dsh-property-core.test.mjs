// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the DSH adapter's core invariants (SPEC §5.1-§5.6).
// Each case is generated from a deterministic seed, so a failure prints the
// seed and a shrunk counterexample. No real DSH process is started.

import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionLease } from '../src/dsh-client.mjs';
import { DshSessionBook } from '../src/dsh-session-book.mjs';
import { DshWorkerPool } from '../src/dsh-worker.mjs';
import { Store } from '../src/store.mjs';
import { applyDshTurnEvent, dshTurnOutcome, dshTurnState } from '../src/dsh-turn.mjs';
import { checkProperty } from './fixtures/dsh-property-gen.mjs';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../src/dsh-event-stream.mjs';
import { ovsaPayload, toOvsaEvent } from './dsh-ovsa-fixture.mjs';

const quiet = Object.freeze({
  debug() {}, info() {}, warn() {}, error() {}, child() { return this; },
});

const CLAIM = 'task:t1';
const BIND = 'ovsa/session/bind';
const ABANDON = 'ovsa/session/abandon';
const RELEASE = 'ovsa/session/release';
const WDG = 'session/working-directory/get';
const RESUME = 'session/resume';

function connectionLost(message) {
  const error = new Error(message);
  error.name = 'DshConnectionLostError';
  error.code = 'DSH_CONNECTION_LOST';
  return error;
}

// One lease over a scripted client that models the plugin's bind table: a
// failed open/resume after a successful bind must be rolled back, so the same
// session id can be bound again.
function scriptedLeaseClient(scenario) {
  const calls = [];
  let bindCalls = 0;
  const leases = new Map();
  const client = {
    running: scenario.running !== false,
    logger: { warn() {} },
    timeouts: { startTimeoutMs: 20, controlTimeoutMs: 20, releaseTimeoutMs: 20 },
    leases,
    calls,
    async _call(method, params) {
      calls.push({ method, params });
      if (method === BIND) {
        bindCalls += 1;
        if (scenario.bind === 'refuse') throw Object.assign(new Error('OVSA session is already bound'), { code: -32000 });
        if (scenario.bind === 'lost') throw connectionLost('dsh exited (code 1, signal null)');
        if ((scenario.bind === 'timeout' && bindCalls === 1) || scenario.bind === 'timeout-twice') {
          throw Object.assign(new Error('bind answer timed out'), { rpcTimeout: true });
        }
        return { sessionId: params.sessionId };
      }
      if (method === WDG || method === RESUME) {
        if (scenario.run === 'fail') throw new Error('dsh could not create the session');
        if (scenario.run === 'lost') throw connectionLost('dsh connection lost');
        return { sessionId: params.sessionId, cwd: params.sessionId };
      }
      return {};
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === ABANDON) {
        if (scenario.abandon === 'lost') throw connectionLost('dsh exited (code 2, signal null)');
        if (scenario.abandon === 'fail') throw new Error('abandon endpoint unavailable');
        return { sessionId: params.sessionId, abandoned: true };
      }
      if (method === RELEASE) return { sealed: true };
      return {};
    },
    _sealed(lease) { leases.delete(lease.sessionId); },
    _rekey(lease, id) {
      if (leases.has(id)) throw new Error(`dsh session ${id} already has a live lease`);
      leases.delete(lease.sessionId);
      lease._sessionId = id;
      leases.set(id, lease);
    },
  };
  client.lease = (spec, sessionId) => {
    const lease = new SessionLease(client, spec, sessionId ?? `session-${leases.size + 1}`);
    leases.set(lease.sessionId, lease);
    return lease;
  };
  client.bindCalls = () => bindCalls;
  client.abandons = () => calls.filter((call) => call.method === ABANDON);
  return client;
}

const BIND_MODES = ['ok', 'timeout', 'timeout-twice', 'refuse', 'lost'];
const RUN_MODES = ['ok', 'fail', 'lost'];
const ABANDON_MODES = ['ok', 'fail', 'lost'];

function failedLeaseCase(rng) {
  return {
    op: rng.pick(['open', 'resume']),
    bind: rng.pick(BIND_MODES),
    run: rng.pick(RUN_MODES),
    abandon: rng.pick(ABANDON_MODES),
    running: rng.bool(0.85),
  };
}

test('property: a failed bind never leaves the session reserved (bind rollback)', async () => {
  await checkProperty({
    name: 'bind rollback',
    seed: 0x51a7b100,
    runs: 40,
    gen: failedLeaseCase,
    shrink: (input) => simplifyFields(input, {
      op: ['open', 'resume'],
      bind: ['ok', 'timeout', 'timeout-twice', 'refuse', 'lost'],
      run: ['ok', 'fail', 'lost'],
      abandon: ['ok', 'fail', 'lost'],
      running: [false, true],
    }),
    async check(scenario) {
      const client = scriptedLeaseClient(scenario);
      const lease = client.lease({ role: 'worker', owner: 'task:t1', policy: 'P', cwd: '/tmp/w',
        skillDirs: [], socketPath: '/tmp/a.sock', authority: 'tok' }, 'session-x');
      const op = scenario.op === 'resume' ? () => lease.resume('persisted-1') : () => lease.open();
      let failure = null;
      try { await op(); } catch (error) { failure = error; }

      // A retried bind keeps the attempt id: the plugin can tell a retry from a
      // new attempt, and a rollback from an older attempt cannot remove it.
      const binds = client.calls.filter((call) => call.method === BIND);
      const abandons = client.abandons();
      for (const call of [...binds, ...abandons]) {
        assert.equal(call.params.attempt, lease.attempt, 'every bind/abandon carries the lease attempt');
        assert.equal(call.params.sessionId, lease.sessionId, 'every bind/abandon names the lease session');
      }

      if (!failure) {
        assert.equal(lease.state, 'open');
        assert.equal(abandons.length, 0, 'a successful open/resume never abandons');
        assert.equal(client.leases.get(lease.sessionId), lease);
        return;
      }

      const bindOk = scenario.bind === 'ok' || scenario.bind === 'timeout';
      const bindTimedOutTwice = scenario.bind === 'timeout-twice';
      const bindLost = scenario.bind === 'lost';
      const bindRefused = scenario.bind === 'refuse';
      const runLost = scenario.run === 'lost';
      const runFailed = scenario.run === 'fail';
      const lost = bindLost || (bindOk && runLost);
      assert.equal(lease.state, lost ? 'lost' : 'failed', 'a failed lease records failed or lost');
      assert.equal(client.leases.has(lease.sessionId), false, 'a failed lease is not left registered');
      assert.equal(client.bindCalls(), scenario.bind === 'timeout' || bindTimedOutTwice ? 2 : 1,
        'only a timed-out bind is retried, with the same attempt');

      // Abandon iff a bind may have applied (success or an uncertain timeout),
      // the process is alive, and the failure is not a lost connection. A
      // refused bind belongs to whatever collided with it and is not abandoned.
      const mayHaveApplied = bindOk || bindTimedOutTwice;
      const shouldAbandon = mayHaveApplied && !lost && scenario.running !== false;
      if (shouldAbandon) {
        assert.equal(abandons.length, 1, 'the uncommitted bind is rolled back exactly once');
        assert.equal(abandons[0].params.attempt, lease.attempt);
      } else {
        assert.equal(abandons.length, 0, 'no rollback when the bind cannot have applied or the process is gone');
      }
      assert.equal(bindRefused && abandons.length > 0, false);
      assert.equal(runFailed || bindTimedOutTwice || runLost || bindLost || bindRefused, true);

      // Releasing a failed lease retries the rollback (the first call is best
      // effort and may have been lost); a lost process has nothing to retry.
      await lease.release().catch(() => {});
      // A lost lease has nothing to retry; a failed one retries its rollback.
      if (lost) {
        assert.equal(lease.state, 'lost');
        assert.equal(client.abandons().length - abandons.length, 0, 'a lost lease retries nothing');
      } else {
        assert.equal(lease.state, 'sealed');
        assert.equal(client.abandons().length - abandons.length, 1,
          'release retries the rollback of a failed lease');
      }
      assert.equal(client.leases.has('session-x'), false);
    },
  });
});

// ---- ledger: a stale turn can never write a newer owner's row ---------------

function ledgerCase(rng) {
  const owners = ['turn-1', 'turn-2', 'turn-3'];
  const ops = [];
  const length = rng.int(1, 12);
  for (let i = 0; i < length; i += 1) {
    ops.push({
      kind: rng.pick(['claim', 'publish', 'clear', 'advance', 'unresumable']),
      owner: rng.pick(owners),
      sessionId: rng.pick(['s1', 's2', 's3']),
      seq: rng.int(0, 9),
    });
  }
  return { ops };
}

function ledgerShrink(input) {
  return dropOne(input.ops).map((ops) => ({ ops }));
}

test('property: only the current ledger owner can change a scope', async () => {
  await checkProperty({
    name: 'ledger owner compare-and-set',
    seed: 0x1ed6e000,
    runs: 40,
    gen: ledgerCase,
    shrink: ledgerShrink,
    async check({ ops }) {
      const store = new Store(':memory:', quiet);
      try {
        const scope = { scopeKey: CLAIM, kind: 'task', taskId: 't1' };
        const model = { owner: null, generation: 0, sessionId: null, ready: false, synced: 0 };
        let latestClaim = null;
        for (const op of ops) {
          if (op.kind === 'claim') {
            const created = model.owner === null;
            latestClaim = store.claimScopedSession({ ...scope, owner: op.owner });
            assert.equal(latestClaim.owner, op.owner);
            assert.equal(latestClaim.created, created, 'created is true only for the row the claim created');
            assert.equal(latestClaim.generation, model.generation + 1, 'every claim takes the next generation');
            model.owner = op.owner;
            model.generation += 1;
            continue;
          }
          const claim = { ...scope, owner: op.owner };
          const ownerMatches = model.owner === op.owner;
          if (op.kind === 'publish') {
            const written = store.publishScopedSession(claim, { sessionId: op.sessionId });
            assert.equal(written, ownerMatches, 'only the current owner publishes');
            if (written) { model.sessionId = op.sessionId; model.ready = true; model.synced = 0; }
          } else if (op.kind === 'clear') {
            const cleared = store.clearScopedSession(claim);
            assert.equal(cleared, ownerMatches, 'only the current owner clears');
            if (cleared) { model.sessionId = null; model.ready = false; model.synced = 0; }
          } else if (op.kind === 'advance') {
            const advanced = store.advanceScopedSessionAcceptance(claim, op.seq);
            assert.equal(advanced, ownerMatches, 'only the current owner advances the watermark');
            if (advanced) model.synced = Math.max(model.synced, op.seq);
          } else {
            const marked = store.markScopedSessionUnresumable(claim);
            assert.equal(marked, ownerMatches, 'only the current owner demotes a session');
            if (marked) model.ready = false;
          }
          const row = store.getScopedSession(CLAIM);
          if (model.owner === null) {
            assert.equal(row, null, 'no write can create a row without a claim');
            continue;
          }
          assert.equal(row.owner, model.owner);
          assert.equal(row.sessionId, model.sessionId, `stale write changed the row after ${op.kind}`);
          assert.equal(row.sessionReady, Boolean(model.sessionId) && model.ready);
          assert.equal(row.syncedThroughSeq, model.synced);
          assert.equal(row.generation, model.generation);
        }
        if (latestClaim) assert.ok(latestClaim.generation >= 1);
      } finally {
        store.close();
      }
    },
  });
});

// ---- worker: authority moves to the turn's token before every prompt -------

function workerClient({ sessions = null } = {}) {
  let nextSession = 1;
  const client = {
    running: true,
    stateName: 'running',
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 100, controlTimeoutMs: 100, releaseTimeoutMs: 100 },
    leases: [],
    lostHandlers: new Set(),
    failResume: null,
    failAuthority: null,
    lease(spec) {
      const lease = {
        spec,
        sessionId: `session-${nextSession++}`,
        attempt: `attempt-${nextSession}`,
        authority: spec.authority,
        state: 'new',
        releases: 0,
        authorityUpdates: [],
        prompts: [],
        notifications: new Set(),
        ovsaSeq: 0,
        async open() { lease.state = 'open'; return { sessionId: lease.sessionId, cwd: spec.cwd }; },
        async resume(id) {
          if (client.failResume) { lease.state = 'failed'; throw client.failResume; }
          lease.sessionId = id;
          if (lease.eventStream) lease.eventStream.sessionId = id;
          lease.state = 'open';
          return { sessionId: id };
        },
        async setAuthority(authority) {
          if (client.failAuthority) throw client.failAuthority;
          if (lease.authority === authority) return { authority };
          lease.authority = authority;
          lease.authorityUpdates.push(authority);
          return { authority };
        },
        request(method, params) {
          if (method === 'session/prompt') {
            lease.prompts.push({ authority: lease.authority, text: params.contentBlocks[0].text });
            const messageId = `m-${lease.prompts.length}`;
            lease.emit({ type: 'user/message', data: { id: messageId } });
            lease.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
            lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
            return Promise.resolve({ messageId });
          }
          return Promise.resolve();
        },
        onNotification(fn) { lease.notifications.add(fn); return () => lease.notifications.delete(fn); },
        emit(event) {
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
        async release() { lease.releases += 1; lease.state = 'sealed'; },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      client.leases.push(lease);
      return lease;
    },
    onConnectionLost(fn) { client.lostHandlers.add(fn); return () => client.lostHandlers.delete(fn); },
  };
  if (sessions) client.sessions = sessions;
  return client;
}

function authorityCase(rng) {
  const length = rng.int(1, 5);
  const tokens = [];
  for (let i = 0; i < length; i += 1) {
    tokens.push(i > 0 && rng.bool(0.4) ? tokens[i - 1] : rng.string('abcd123', 1, 5));
  }
  return { tokens };
}

test('property: a reused worker session presents the current turn authority', async () => {
  await checkProperty({
    name: 'authority refresh per turn',
    seed: 0xa0707000,
    runs: 24,
    gen: authorityCase,
    shrink: (input) => dropOne(input.tokens).map((tokens) => ({ tokens })),
    async check({ tokens }) {
      const client = workerClient();
      const store = new Store(':memory:', quiet);
      try {
        const book = new DshSessionBook({ client, store });
        const pool = new DshWorkerPool({ client, config: { workspace: '/tmp/w', dataDir: '/tmp/prop-data', actionSocketPath: '/tmp/prop-data/a.sock' }, book });
        const task = { id: 't1', runtime: 'dsh', native_session: null, workdir: '/tmp/w/t1', turns: 1 };
        for (let i = 0; i < tokens.length; i += 1) {
          const result = await pool.start({ task, prompt: `p${i}`, authority: tokens[i], policy: 'P' }).done;
          assert.equal(result.error, null, `turn ${i} completed`);
        }
        assert.equal(client.leases.length, 1, 'every turn reused the one live lease');
        const lease = client.leases[0];
        assert.equal(lease.releases, 0, 'a successful turn never seals its session');
        assert.deepEqual(lease.prompts.map((prompt) => prompt.authority), tokens,
          'each prompt presented its own turn token');
        for (let i = 0; i < tokens.length; i += 1) {
          assert.equal(lease.prompts[i].authority, tokens[i], `prompt ${i} carried the current token`);
        }
        // Only the turns whose token changed send an authority request.
        const expectedUpdates = tokens.slice(1).filter((token, index) => token !== tokens[index]);
        assert.deepEqual(lease.authorityUpdates, expectedUpdates);
        await pool.close();
      } finally {
        store.close();
      }
    },
  });
});

// ---- worker: a missing session is a fresh start, a passing failure is not ---

const LOST_MESSAGES = [
  'session "wanted" does not exist',
  'session wanted not found',
  'unknown session',
  'no such session',
  'session wanted no longer exists',
  'missing session',
];
const PASSING_MESSAGES = [
  'dsh is temporarily unavailable',
  'provider not found',
  'method not found',
  'rate limited',
  'dsh exited (code 1, signal null)',
];

function sessionLostCase(rng) {
  return {
    message: rng.pick([...LOST_MESSAGES, ...PASSING_MESSAGES]),
    ledger: rng.pick(['pre', 'post']),
  };
}

test('property: a vanished session clears the checkpoint, a passing failure keeps it', async () => {
  await checkProperty({
    name: 'missing session sessionLost',
    seed: 0x10557e55,
    runs: 30,
    gen: sessionLostCase,
    shrink: (input) => {
      const [first] = LOST_MESSAGES;
      return [{ ...input, message: first }, { ...input, ledger: 'pre' }];
    },
    async check(scenario) {
      const client = workerClient();
      const store = new Store(':memory:', quiet);
      try {
        const book = new DshSessionBook({ client, store });
        let task = { id: 't1', runtime: 'dsh', native_session: 'wanted', workdir: '/tmp/w/t1', turns: 2 };
        if (scenario.ledger === 'post') {
          const seed = book.claimTask('t1', 'turn-1');
          book.publishTask(seed, { sessionId: 'wanted' });
          task = { ...task, native_session: null };
        }
        client.failResume = new Error(scenario.message);
        const pool = new DshWorkerPool({ client, config: { workspace: '/tmp/w', dataDir: '/tmp/prop-data', actionSocketPath: '/tmp/prop-data/a.sock' }, book });
        const failed = await pool.start({ task, prompt: 'one', authority: 'tok', policy: 'P' }).done;
        const row = book.taskSession('t1');
        const lost = LOST_MESSAGES.some((message) => message === scenario.message);
        const isConnectionLost = /dsh exited/.test(scenario.message);

        if (lost) {
          assert.equal(failed.sessionLost, true, 'a missing session is a sessionLost result');
          assert.match(failed.error, /does not exist/);
          assert.equal(row?.sessionId ?? null, null, 'the vanished session leaves an empty authoritative row');
          assert.equal(client.leases[0].releases, 1, 'the failed lease is closed');
          client.failResume = null;
          const next = await pool.start({ task: { ...task, turns: 3 }, prompt: 'two', authority: 'tok2', policy: 'P' }).done;
          assert.equal(next.error, null);
          assert.equal(client.leases.length, 2);
          assert.notEqual(client.leases[1].sessionId, 'wanted', 'the next turn opens a new session, not the stale id');
        } else {
          assert.equal(Boolean(failed.sessionLost), false, 'a passing failure is not a lost session');
          assert.equal(Boolean(failed.connectionLost), isConnectionLost);
          if (scenario.ledger === 'pre') {
            assert.equal(row, null, 'a claim that never ran cannot shadow a pre-ledger projection');
          } else {
            assert.equal(row.sessionId, 'wanted', 'a passing failure keeps the published checkpoint');
          }
          client.failResume = null;
          const next = await pool.start({ task: { ...task, turns: 3 }, prompt: 'two', authority: 'tok2', policy: 'P' }).done;
          assert.equal(next.error, null);
          assert.equal(client.leases[1].sessionId, 'wanted', 'the next turn resumes the kept checkpoint');
        }
        await pool.close();
      } finally {
        store.close();
      }
    },
  });
});

// ---- turn: max-tokens is the only truncating terminal ----------------------

function turnCase(rng) {
  const count = rng.int(0, 7);
  const events = [];
  for (let i = 0; i < count; i += 1) {
    const kind = rng.pick(['assistant', 'assistant', 'assistant', 'user', 'tool-call', 'tool-result', 'forked', 'error', 'terminal']);
    if (kind === 'assistant') {
      const text = rng.string('abc', 0, 3);
      const content = [];
      if (text) content.push({ type: 'text', text });
      if (rng.bool(0.4)) content.push({ type: 'reasoning', text: rng.string('xyz', 1, 2) });
      const data = { message: { content } };
      if (rng.bool(0.6)) {
        data.usage = {
          inputTokens: rng.int(0, 9),
          ...(rng.bool(0.6) ? { cacheReadTokens: rng.int(0, 4) } : {}),
          outputTokens: rng.int(0, 5),
          reasoningTokens: rng.int(0, 3),
        };
      }
      events.push({ type: 'assistant/message', data });
    } else if (kind === 'user') {
      events.push({ type: 'user/message', data: { id: `u${i}` } });
    } else if (kind === 'tool-call') {
      events.push({ type: 'tool/call', data: { callId: `c${i}`, name: rng.bool(0.5) ? 'mcp__core__read' : 'bash', arguments: '{}' } });
    } else if (kind === 'tool-result') {
      events.push({ type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError: rng.bool(0.3), content: [{ type: 'text', text: 'out' }] } } });
    } else if (kind === 'forked') {
      events.push({ type: 'turn/end', data: { reason: { kind: 'forked' } } });
    } else if (kind === 'error') {
      events.push({ type: 'error', data: { message: 'stream failed' } });
    } else {
      events.push({ type: 'turn/end', data: { reason: { kind: rng.pick(['completed', 'max-tokens', 'aborted', 'error']) } } });
    }
  }
  return { events };
}

test('property: truncated iff the terminal verdict is max-tokens', async () => {
  await checkProperty({
    name: 'turn truncation',
    seed: 0x7a000000,
    runs: 40,
    gen: turnCase,
    shrink: (input) => dropOne(input.events).map((events) => ({ events })),
    async check({ events }) {
      const turn = dshTurnState({ sessionId: 's1' });
      for (const event of events) applyDshTurnEvent(turn, toOvsaEvent(event));
      const outcome = dshTurnOutcome(turn);

      const terminals = events.filter((event) => event.type === 'turn/end' && event.data.reason.kind !== 'forked');
      const last = terminals.at(-1)?.data.reason.kind ?? null;
      const expectedKind = last === 'completed' ? 'completed'
        : last === 'max-tokens' ? 'max-tokens'
          : last === 'aborted' ? 'cancelled'
            : 'error';
      assert.equal(outcome.terminal.kind, expectedKind);
      assert.equal(outcome.truncated, outcome.terminal.kind === 'max-tokens',
        'only max-tokens reports a cut-short (successful) answer');
      if (outcome.truncated) assert.equal(outcome.error, null, 'a truncated answer is not a failed turn');
      if (outcome.terminal.kind === 'cancelled') assert.equal(outcome.failure, null, 'a cancel is not a retryable failure');
      if (outcome.terminal.kind === 'completed') assert.equal(outcome.error, null);
      if (outcome.terminal.kind === 'error') assert.ok(outcome.error, 'an error verdict carries an error');

      // Usage: input includes cache reads; the cache subset is exposed only
      // when every step measured it (the addInputUsage rule).
      const steps = events.filter((event) => event.type === 'assistant/message' && event.data.usage);
      const expectedInput = steps.reduce((sum, event) => sum
        + event.data.usage.inputTokens + (event.data.usage.cacheReadTokens ?? 0), 0);
      assert.equal(turn.usage.inputTokens, expectedInput);
      const everyMeasured = steps.every((event) => Number.isSafeInteger(event.data.usage.cacheReadTokens));
      if (steps.length === 0) {
        assert.equal(turn.usage.cachedInputTokens, 0, 'no measured step leaves the initial zero');
      } else if (everyMeasured) {
        const expectedCache = steps.reduce((sum, event) => sum + event.data.usage.cacheReadTokens, 0);
        assert.equal(turn.usage.cachedInputTokens, expectedCache);
      } else {
        assert.equal(turn.usage.cachedInputTokens, undefined,
          'one missing cache reading makes the whole turn cache subset unknown');
      }
      // The last assistant message is the turn text (empty blocks do not erase it).
      const texts = events.filter((event) => event.type === 'assistant/message')
        .map((event) => event.data.message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n'))
        .filter((text) => text);
      assert.equal(outcome.text, texts.at(-1) ?? '');
    },
  });
});
