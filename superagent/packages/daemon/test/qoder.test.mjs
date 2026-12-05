// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { QoderAgent } from '../src/qoder.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

const baseConfig = {
  workspace: process.cwd(),
  dataDir: os.tmpdir(),
  actionSocketPath: path.join(os.tmpdir(), 'superagent-qoder-actions.sock'),
  actionMcpPath: path.resolve('packages/daemon/src/actions/mcp.mjs'),
  qoderBin: '',
  qoderModel: '',
  qoderSite: 'cn',
  qoderConfigDir: '',
  qoderSdkPath: '',
};

const probeVersion = async () => ({
  ok: true,
  raw: '1.1.103',
  version: { major: 1, minor: 1, patch: 103, raw: '1.1.103' },
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, { timeout = 3000, label = 'condition' } = {}) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function makeStore() {
  const settings = {};
  const activities = [];
  let global = {};
  return {
    settings,
    activities,
    getCognitionState: () => ({ runtime: 'qoder', epoch: 1, authorityToken: 'qoder-token' }),
    getGlobalSession: () => global,
    setGlobalSession(sessionId, policyHash, fields) {
      global = { sessionId, policyHash, ...fields };
    },
    publishOwnedSession(entry) {
      global = { ...entry };
      return true;
    },
    advanceOwnedSessionAcceptance: () => true,
    markOwnedSessionUnresumable: () => true,
    getSetting: (key) => settings[key],
    setSetting: (key, value) => { settings[key] = value; },
    recordActivity: (activity) => activities.push(activity),
    cognitionJournalBeforeInbound: () => 0,
    cognitionJournalSeqForInbound: (seq) => seq,
    prepareOVContext: async () => {},
  };
}

function fakeSdk() {
  const state = {
    daemonStarts: 0,
    shutdowns: 0,
    daemons: [],
    defaultDaemon: null,
    daemonOptions: null,
    queries: [],
    inputs: [],
    sessionSeq: 0,
    models: [{
      value: 'auto',
      displayName: 'Auto',
      thinking_config: { enabled: { efforts: { low: {}, high: {} } } },
    }],
  };

  class FakeQuery {
    constructor(params) {
      this.params = params;
      this.options = params.options;
      this.output = [];
      this.waiters = [];
      this.ended = false;
      this.closed = false;
      this.interrupts = 0;
      this.modelCalls = [];
      this.pushedInputs = [];
      (async () => {
        try {
          for await (const message of params.prompt) {
            this.pushedInputs.push(message);
            state.inputs.push(message);
          }
        } catch { /* closed while waiting */ }
      })();
      const sessionId = params.options.resume || `sid-${++state.sessionSeq}`;
      queueMicrotask(() => this.push({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: 'Auto',
        plugins: [],
        mcp_servers: [],
      }));
    }

    push(message) {
      if (this.ended) return;
      const waiter = this.waiters.shift();
      if (waiter) waiter({ value: message, done: false });
      else this.output.push(message);
    }

    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (this.output.length > 0) return Promise.resolve({ value: this.output.shift(), done: false });
          if (this.ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => this.waiters.push(resolve));
        },
      };
    }

    async close() {
      if (this.ended) return;
      this.ended = true;
      this.closed = true;
      for (const resolve of this.waiters.splice(0)) resolve({ value: undefined, done: true });
    }

    interrupt() {
      this.interrupts += 1;
      queueMicrotask(() => this.push({ type: 'result', subtype: 'interrupted', is_error: false }));
    }

    async getAvailableModels() { return state.models; }
    setModel(model) { this.modelCalls.push(model); }
  }

  const sdk = {
    accessToken: (token) => ({ type: 'accessToken', token }),
    qodercliAuth: () => ({ type: 'qodercli' }),
    async startDaemon(options) {
      state.daemonStarts += 1;
      state.daemonOptions = options;
      const daemon = {
        state: 'ready',
        stops: 0,
        onFailure() { return () => {}; },
        async stop() { this.stops += 1; this.state = 'stopped'; },
      };
      state.daemons.push(daemon);
      state.defaultDaemon = daemon;
      return daemon;
    },
    async shutdownDaemon() { state.shutdowns += 1; await state.defaultDaemon?.stop(); },
    query(params) {
      const query = new FakeQuery(params);
      state.queries.push(query);
      return query;
    },
  };

  return { sdk, state };
}

async function startedAgent(extra = {}) {
  const { sdk, state } = fakeSdk();
  const store = makeStore();
  const events = { succeeded: [], failed: [], abandoned: [] };
  const agent = new QoderAgent(baseConfig, store, quietLogger, {
    sdk,
    probeVersion,
    onTurnSucceeded: (event) => events.succeeded.push(event),
    onTurnFailed: (event) => events.failed.push(event),
    onTurnAbandoned: (event) => events.abandoned.push(event),
    ...extra,
  });
  await agent.start();
  return { agent, sdk, state, store, events };
}

describe('qoder runtime', () => {
  it('starts a daemon-backed session with the policy, isolation and Core tools', async () => {
    const { agent, state } = await startedAgent();
    try {
      assert.equal(state.daemonStarts, 1);
      assert.equal(agent.threadId, 'sid-1');
      assert.equal(agent.state.connected, true);
      assert.equal(state.daemonOptions.env.PERSONAL_AGENT_SOCKET, baseConfig.actionSocketPath);
      assert.equal(state.daemonOptions.env.PERSONAL_AGENT_AUTHORITY, 'qoder-token');
      assert.equal(state.daemonOptions.env.FORCE_COLOR, '0');
      const options = state.queries[0].options;
      assert.equal(options.systemPrompt.type, 'preset');
      assert.equal(options.systemPrompt.preset, 'qodercli');
      assert.equal(typeof options.systemPrompt.append, 'string');
      assert.deepEqual(options.settingSources, []);
      assert.deepEqual(options.plugins, []);
      assert.deepEqual(options.skills, []);
      assert.equal(options.mcpServers.superagent.command, process.execPath);
      assert.equal(options.mcpServers.superagent.type, 'stdio');
      assert.equal(options.permissionMode, 'bypassPermissions');
      assert.equal(options.resume, undefined);
    } finally {
      await agent.stop();
    }
  });

  it('stops only its own daemon when a replacement is already running', async () => {
    const { sdk, state } = fakeSdk();
    const old = new QoderAgent(baseConfig, makeStore(), quietLogger, { sdk, probeVersion });
    const replacement = new QoderAgent(baseConfig, makeStore(), quietLogger, { sdk, probeVersion });
    try {
      await old.start();
      await replacement.start();
      await old.stop();
      assert.equal(state.daemons[0].state, 'stopped');
      assert.equal(state.daemons[1].state, 'ready');
      assert.equal(state.shutdowns, 0, 'adapter cleanup must not use the SDK global default');
    } finally {
      await replacement.stop();
    }
  });

  it('cleans up its own failed start without stopping another adapter', async () => {
    const { sdk, state } = fakeSdk();
    const current = new QoderAgent(baseConfig, makeStore(), quietLogger, { sdk, probeVersion });
    await current.start();
    try {
      const query = sdk.query;
      sdk.query = () => { throw new Error('query failed'); };
      const failed = new QoderAgent(baseConfig, makeStore(), quietLogger, { sdk, probeVersion });
      await assert.rejects(failed.start(), /query failed/);
      assert.equal(state.daemons[0].state, 'ready');
      assert.equal(state.daemons[1].state, 'stopped');
      sdk.query = query;
      sdk.startDaemon = async () => { throw new Error('daemon failed'); };
      const noDaemon = new QoderAgent(baseConfig, makeStore(), quietLogger, { sdk, probeVersion });
      await assert.rejects(noDaemon.start(), /daemon failed/);
      assert.equal(state.daemons[0].state, 'ready');
      assert.equal(state.shutdowns, 0);
    } finally {
      await current.stop();
    }
  });

  for (const commit of [false, true]) {
    it(`keeps a prepared session unpublished and holds input until ${commit ? 'commit' : 'rollback'}`, async (t) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-rotation-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
      store.initializeCognition('qoder', 'qoder-token');
      const { sdk, state } = fakeSdk();
      const agent = new QoderAgent(baseConfig, store, quietLogger, { sdk, probeVersion });
      try {
        await agent.start();
        const previous = store.getGlobalSession();
        const prepared = await agent.prepareSessionRotation();
        assert.notEqual(prepared.id, previous.sessionId);
        assert.deepEqual(store.getGlobalSession(), previous, 'init cannot publish the candidate under the old epoch');
        agent.deliverBatch([{ text: 'queued during prepare' }]);
        await delay(10);
        assert.equal(state.inputs.length, 0);
        assert.equal(agent.turnInProgress, false);
        if (commit) {
          const cognition = store.commitCognitionSessionRotation({
            runtime: 'qoder', authorityToken: 'qoder-token', expectedEpoch: 1,
            sessionId: prepared.id, policyHash: agent.policyHash, sessionReady: false,
          });
          agent.cognitionEpoch = cognition.epoch;
          agent.commitSessionRotation(prepared, { persist: false });
          assert.equal(store.getGlobalSession().sessionId, prepared.id);
          assert.equal(store.getGlobalSession().epoch, 2);
        } else {
          await agent.cancelSessionRotation();
          assert.equal(agent.sessionId, previous.sessionId);
          assert.deepEqual(store.getGlobalSession(), previous);
        }
        await until(() => state.inputs.length === 1);
        agent.query.push({ type: 'result', subtype: 'success', is_error: false });
        await agent.whenIdle();
      } finally {
        await agent.stop();
        store.close();
      }
    });
  }

  it('rebuilds an uncertain transcript with history before retrying failed input', async () => {
    const { agent, state, store, events } = await startedAgent();
    let unresumable = null;
    store.markOwnedSessionUnresumable = (owner) => { unresumable = owner.sessionId; return true; };
    store.getOVContext = () => ({ sessionId: 'ov-history', messages: [
      { parts: [{ type: 'text', text: 'previous conversation from OpenViking' }] },
    ] });
    try {
      agent.needsHistoryPrefix = false;
      agent.deliverBatch([{ text: 'retry me', seq: 1, receiptId: 'r1' }]);
      await until(() => state.inputs.length === 1);
      const previous = agent.sessionId;
      await state.queries[0].close();
      await until(() => events.failed.length === 1);
      assert.equal(unresumable, previous);
      assert.equal(agent.sessionId, null);
      assert.equal(agent.sessionInitialized, false);
      assert.equal(agent.needsHistoryPrefix, true);
      await agent._reconnect();
      assert.equal(state.queries[1].options.resume, undefined);
      assert.notEqual(agent.sessionId, previous);
      agent.deliverBatch([{ text: 'retry me', seq: 1, receiptId: 'r1' }]);
      await until(() => state.inputs.length === 2);
      const body = state.inputs[1].message.content[0].text;
      assert.match(body, /previous conversation from OpenViking/);
      assert.match(body, /retry me/);
      state.queries[1].push({ type: 'result', subtype: 'success', is_error: false });
      await agent.whenIdle();
      assert.equal(events.succeeded.length, 1);
    } finally {
      await agent.stop();
    }
  });

  it('delivers a batch and settles the turn on result', async () => {
    const { agent, state, events } = await startedAgent();
    try {
      assert.equal(agent.deliverBatch([{ text: 'hello', seq: 1, receiptId: 'r1' }]), true);
      await until(() => state.inputs.length === 1, { label: 'input delivered' });
      assert.equal(state.inputs[0].message.content[0].text, 'hello');
      assert.equal(agent.turnInProgress, true);

      state.queries[0].push({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'hi' }] },
      });
      state.queries[0].push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { output_tokens: 3 },
      });

      await agent.whenIdle();
      assert.equal(agent.turnInProgress, false);
      assert.equal(events.succeeded.length, 1);
      assert.deepEqual(events.succeeded[0].inboundSeqs, [1]);
      assert.equal(events.failed.length, 0);
    } finally {
      await agent.stop();
    }
  });

  it('steers input arriving mid-turn and refuses claim-if-idle while busy', async () => {
    const { agent, state } = await startedAgent();
    try {
      agent.deliverBatch([{ text: 'first', seq: 1 }]);
      await until(() => state.inputs.length === 1, { label: 'first input' });
      assert.equal(agent.tryStartBatch([{ text: 'second', seq: 2 }]), false);

      agent.deliverBatch([{ text: 'second', seq: 2 }]);
      await until(() => state.inputs.length === 2, { label: 'steering input' });
      assert.equal(agent.state.activeTurn, 1);

      state.queries[0].push({ type: 'result', subtype: 'success', is_error: false });
      await agent.whenIdle();
      assert.equal(agent.state.activeTurn, 0);
      assert.equal(agent.state.queued, 0);
    } finally {
      await agent.stop();
    }
  });

  it('settles a soft cancel from the CLI result and hard-interrupts by reopening with resume', async () => {
    const { agent, state, events } = await startedAgent();
    try {
      agent.deliverBatch([{ text: 'one', seq: 1 }]);
      await until(() => state.inputs.length === 1, { label: 'turn one input' });
      assert.equal(agent.cancelTurn(), true);
      assert.equal(state.queries[0].interrupts, 1);
      await agent.whenIdle();
      assert.equal(events.failed.length, 0);

      agent.deliverBatch([{ text: 'two', seq: 2 }]);
      await until(() => state.inputs.length === 2, { label: 'turn two input' });
      await agent.interruptTurn();
      assert.equal(state.queries[0].closed, true);
      assert.equal(agent.turnInProgress, false);
      assert.equal(events.abandoned.length, 1);

      agent.deliverBatch([{ text: 'three', seq: 3 }]);
      await until(() => state.queries.length === 2, { label: 'reopened query' });
      assert.equal(state.queries[1].options.resume, 'sid-1');
      await until(() => state.inputs.length === 3, { label: 'resumed input' });
      state.queries[1].push({ type: 'result', subtype: 'success', is_error: false });
      await agent.whenIdle();
    } finally {
      await agent.stop();
    }
  });

  it('rotates to a fresh session and back to the retained one', async () => {
    const { agent, state } = await startedAgent();
    try {
      const fresh = await agent.rotateSession({ resume: false });
      assert.equal(fresh, 'sid-2');
      assert.equal(state.queries[0].closed, true);
      assert.equal(state.queries[1].options.resume, undefined);
      assert.equal(agent.threadId, 'sid-2');

      const resumed = await agent.rotateSession({ resume: true });
      assert.equal(resumed, 'sid-2');
      assert.equal(state.queries[2].options.resume, 'sid-2');
    } finally {
      await agent.stop();
    }
  });

  it('maps the live model catalogue', async () => {
    const { agent } = await startedAgent();
    try {
      const models = await agent.listModels();
      assert.deepEqual(models, [{
        id: 'auto',
        name: 'Auto',
        resolvedModel: undefined,
        efforts: ['low', 'high'],
        isDefault: false,
      }]);
    } finally {
      await agent.stop();
    }
  });
});
