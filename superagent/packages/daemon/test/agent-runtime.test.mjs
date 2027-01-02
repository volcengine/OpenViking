// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { AgentRuntime } from '../src/agent-runtime.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';
import { createOpencodeDriver } from '../src/runtime/drivers/opencode.mjs';
import { createAgyDriver } from '../src/runtime/drivers/agy.mjs';
import { resolveRuntimeModelTarget as parseRuntimeModelTarget } from '../src/runtime-catalog.mjs';
import { fakeRuntime } from './helpers/fake-runtime.mjs';
import { OVRecall } from '../src/ov-recall.mjs';
import { composeTurnInput, unstartedInfo } from '../src/runtime-input.mjs';
import { DecisionPolicy } from '../src/decisions.mjs';
import { Harness } from '../src/harness.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { Store } from '../src/store.mjs';
import { cognitionHistoryPrefix } from '../src/cognition.mjs';
import { runClaudeRuntimeSimulation } from '../simulator/claude-runtime-simulator.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// An `opencode acp` child that answers the startup handshake by itself, with
// the session's own default model and no daemon-side model configured.
function autoAnsweringOpencode(spawns, { defaultModel = 'volcengine-ark/ep-default' } = {}) {
  return () => {
    const child = new EventEmitter();
    child.pid = 987_654_400 + spawns.length;
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.end = () => {};
    child.kill = (signal) => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      child.emit('exit', 0, signal);
    };
    child.requests = [];
    const send = (frame) => setImmediate(() => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
    const answer = (id, result) => send({ id, result });
    const models = [defaultModel, 'volcengine-ark/ep-other'];
    child.stdin.write = (line) => {
      const message = JSON.parse(line);
      if (message.method) child.requests.push(message);
      if (message.method === 'initialize') {
        answer(message.id, { protocolVersion: 1, agentInfo: { name: 'OpenCode', version: '1.19.5' } });
      } else if (message.method === 'session/new') {
        answer(message.id, {
          sessionId: 'ses_switch',
          configOptions: [{ id: 'model', type: 'select', currentValue: defaultModel, options: [
            { value: defaultModel, name: 'Default' },
            { value: 'volcengine-ark/ep-other', name: 'Other' },
          ] }],
        });
      } else if (message.method === 'session/set_config_option') {
        if (models.includes(message.params.value)) answer(message.id, {});
        // What opencode 1.19.5 answers for a model it does not know.
        else send({ id: message.id, error: { code: -32602, message: `Invalid params: model not found: ${message.params.value}` } });
      }
      return true;
    };
    spawns.push(child);
    return child;
  };
}

// An `agy acp` child that answers its own handshake, with agy's model calls.
function autoAnsweringAgy(spawns, { defaultModel = 'gemini-3.8-flash-low', models = [defaultModel, 'gemini-3.8-flash-high'] } = {}) {
  return () => {
    const child = new EventEmitter();
    child.pid = 987_654_500 + spawns.length;
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.end = () => {};
    child.kill = (signal) => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      child.emit('exit', 0, signal);
    };
    child.requests = [];
    const send = (frame) => setImmediate(() => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
    const answer = (id, result) => send({ id, result });
    child.stdin.write = (line) => {
      const message = JSON.parse(line);
      if (message.method) child.requests.push(message);
      if (message.method === 'initialize') {
        answer(message.id, {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        });
      } else if (message.method === 'session/new' || message.method === 'session/load') {
        answer(message.id, {
          sessionId: message.params?.sessionId ?? 'agy_switch',
          models: { availableModels: models.map((modelId) => ({ modelId, name: modelId })), currentModelId: defaultModel },
        });
      } else if (message.method === 'session/set_model') {
        if (models.includes(message.params.modelId)) answer(message.id, {});
        else send({ id: message.id, error: { code: -32602, message: `Unknown model ID: ${message.params.modelId}` } });
      }
      return true;
    };
    spawns.push(child);
    return child;
  };
}

function agySwitchRuntime(directory, store, spawns) {
  const config = {
    agyBin: 'agy', workspace: directory, dataDir: directory,
    profile: 'test-profile', connectors: ['lark'], actionSocketPath: path.join(directory, 'actions.sock'),
    actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs', sendTimeoutMs: 5_000, maxReplyChars: 1_000,
  };
  return new AgentRuntime(config, store, quietLogger, {
    codexFactory: (options) => fakeRuntime('codex', options),
    agyFactory: (options) => new SessionRuntime(config, store, quietLogger, {
      ...options, spawn: autoAnsweringAgy(spawns), startStabilityMs: 1,
    }, createAgyDriver),
  });
}

// The real OpenCode runtime behind AgentRuntime, starting from a fake Codex.
function opencodeSwitchRuntime(directory, store, spawns) {
  const config = {
    opencodeBin: 'opencode', workspace: directory, dataDir: directory,
    profile: 'test-profile', connectors: ['lark'], actionSocketPath: path.join(directory, 'actions.sock'),
    actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs', sendTimeoutMs: 5_000, maxReplyChars: 1_000,
  };
  return new AgentRuntime(config, store, quietLogger, {
    codexFactory: (options) => fakeRuntime('codex', options),
    opencodeFactory: (options) => new SessionRuntime(config, store, quietLogger, {
      ...options, spawn: autoAnsweringOpencode(spawns), startStabilityMs: 1,
    }, createOpencodeDriver),
  });
}

describe('global Codex/Claude hard switch', () => {
  it('temporary switches drain accepted work, preserve preference and reconcile primary on restart', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-failback-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const config = { initialModel: 'codex:primary-model', connectors: ['lark'] };
    const saved = [];
    let active;
    const create = runtime => options => {
      const instance = fakeRuntime(runtime, options);
      if (runtime === 'codex') active = instance;
      return instance;
    };
    const options = { codexFactory: create('codex'), claudeFactory: create('claude'),
      persistRuntimePreference: runtime => saved.push(runtime) };
    let runtime = new AgentRuntime(config, store, quietLogger, options);
    try {
      await runtime.start();
      active.turnInProgress = true;
      // The turn ends as a runtime reports it: its state first, then the callback.
      const finish = () => { active.turnInProgress = false; active.options.onTurnSucceeded({ inboundSeqs: [] }); };
      active.interruptTurn = () => { assert.equal(active.turnInProgress, false, 'must not interrupt accepted work'); };
      const switchPromise = runtime.transition({ kind: 'select-runtime', runtime: 'claude', model: 'sonnet',
        persistPreference: false, whenIdle: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(runtime.runtime, 'codex');
      assert.equal(runtime.submit([{ text: 'later', seq: 2 }]).accepted, false);
      finish();
      await switchPromise;
      assert.equal(runtime.runtime, 'claude');
      assert.deepEqual(saved, []);
      await runtime.stop();
      runtime = new AgentRuntime(config, store, quietLogger, options);
      await runtime.start();
      assert.equal(runtime.runtime, 'codex');
      assert.equal(runtime.model, 'primary-model');
      assert.deepEqual(saved, []);
    } finally { await runtime.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('keeps admission closed across a failed return until its owner releases it', async () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    runtime.backend = fakeRuntime('codex');
    const release = runtime.holdAdmission();
    await assert.rejects(runtime.transition({ kind: 'select-runtime', runtime: 'missing', persistPreference: false }));
    assert.equal(runtime.submit([{ text: 'later' }]).reason, 'switching');
    assert.equal(runtime.snapshot().session.connected, false);
    release();
    assert.notEqual(runtime.submit([{ text: 'later' }]).reason, 'switching');
  });

  it('shutdown cancels a failback idle wait even if a backend never becomes idle', async () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    const instance = fakeRuntime('codex');
    instance.turnInProgress = true;
    runtime.backend = instance;
    const returning = runtime.transition({ kind: 'select-runtime', runtime: 'claude', whenIdle: true, persistPreference: false });
    const rejected = assert.rejects(returning, /stopped during idle wait/);
    await new Promise(resolve => setImmediate(resolve));
    await runtime.stop();
    await rejected;
  });
  // whenIdle is the Core's, not the runtime's (contract.mjs: waiting for idle). No integration
  // test covers it; keep this unless replaced by an equivalent.
  it('[contract] whenIdle waits out a live turn and held input, returns at once when idle, and never outlives stop', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-idle-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let backend;
    const runtime = new AgentRuntime({ connectors: ['lark'] }, store, quietLogger, {
      codexFactory: (options) => { backend = fakeRuntime('codex', options); return backend; },
    });
    const settled = (promise) => {
      const state = { done: false };
      promise.then(() => { state.done = true; });
      return state;
    };
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    try {
      await runtime.start();
      assert.equal(await Promise.race([runtime.whenIdle().then(() => 'idle'), tick()]), 'idle');

      backend.turnInProgress = true;
      const waiting = settled(runtime.whenIdle());
      // The turn ends with an input still held: the runtime starts the next turn from it.
      backend.turnInProgress = false;
      backend.state.queued = 1;
      backend.options.onTurnSucceeded({ inboundSeqs: [1] });
      await tick();
      assert.equal(waiting.done, false);
      backend.state.queued = 0;
      backend.options.onAvailable();
      await tick();
      assert.equal(waiting.done, true);

      backend.turnInProgress = true;
      const stuck = settled(runtime.whenIdle());
      await runtime.stop();
      await tick();
      assert.equal(stuck.done, true);
    } finally { await runtime.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('keeps catalogs scoped and validates max/ultra using the active default model', async () => {
    const runtime = new AgentRuntime({}, { setSetting() {} }, quietLogger);
    const implementation = fakeRuntime('codex');
    implementation.resolvedModel = 'gpt-active';
    implementation.listModels = async () => [
      { id: 'gpt-active', efforts: ['medium', 'max', 'ultra'] },
      { id: 'gpt-other', efforts: ['minimal'] },
    ];
    runtime.backend = implementation;
    const snapshot = await runtime.snapshot({ catalog: 'refresh' });
    assert.deepEqual(snapshot.models.map((entry) => entry.id), ['gpt-active', 'gpt-other']);
    for (const effort of ['max', 'ultra']) {
      assert.equal((await runtime.transition({ kind: 'select-effort', effort })).ok, true);
    }
    for (const effort of ['managed', 'minimal']) {
      assert.equal((await runtime.transition({ kind: 'select-effort', effort })).ok, false);
    }
    assert.equal(runtime.effort, 'ultra');
  });

  it('rejects cross-runtime model intents and makes selecting the current runtime a no-op', async () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    const implementation = fakeRuntime('codex');
    implementation.interruptTurn = () => assert.fail('must not interrupt');
    runtime.backend = implementation;
    for (const selector of ['claude:sonnet', 'pi', 'sonnet']) {
      await assert.rejects(runtime.transition({ kind: 'select-model', selector }), /runtime|unavailable/);
    }
    const before = runtime.backend;
    const result = await runtime.transition({ kind: 'select-runtime', runtime: 'codex' });
    assert.equal(result.unchanged, true);
    assert.equal(runtime.backend, before);
    assert.equal(runtime.threadId, 'codex-session');
  });

  it('retires stale sessions, fences authority, and rolls back target-start failure', async () => {
    const result = await runClaudeRuntimeSimulation();
    assert.equal(result.ok, true);
    assert.deepEqual(result.switches, ['claude', 'codex']);
    assert.equal(result.oldAuthorityRevoked, true);
    assert.equal(result.staleCodexReused, false);
    assert.equal(result.failurePreservedOldRuntime, true);
  });

  it('infers direct model providers while retaining hidden qualified aliases', () => {
    assert.deepEqual(parseRuntimeModelTarget('sonnet'), {
      runtime: 'claude', model: 'sonnet', canonical: 'sonnet',
    });
    assert.deepEqual(parseRuntimeModelTarget('gpt-5.6-sol'), {
      runtime: 'codex', model: 'gpt-5.6-sol', canonical: 'gpt-5.6-sol',
    });
    assert.deepEqual(parseRuntimeModelTarget('claude'), {
      runtime: 'codex', model: 'claude', canonical: 'claude',
    });
    assert.deepEqual(parseRuntimeModelTarget('codex'), {
      runtime: 'codex', model: 'codex', canonical: 'codex',
    });
    assert.deepEqual(parseRuntimeModelTarget('claude:sonnet'), {
      runtime: 'claude', model: 'sonnet', canonical: 'sonnet',
    });
    assert.deepEqual(parseRuntimeModelTarget('codex:gpt-5.6-sol'), {
      runtime: 'codex', model: 'gpt-5.6-sol', canonical: 'gpt-5.6-sol',
    });
    assert.deepEqual(parseRuntimeModelTarget('traex'), {
      runtime: 'traex', model: '', canonical: 'traex',
    });
    assert.deepEqual(parseRuntimeModelTarget('trae:gpt-5.6-sol'), {
      runtime: 'traex', model: 'gpt-5.6-sol', canonical: 'gpt-5.6-sol',
    });
    assert.deepEqual(parseRuntimeModelTarget('pi'), {
      runtime: 'pi', model: '', canonical: 'pi',
    });
    assert.deepEqual(parseRuntimeModelTarget('pi:openai/gpt-4o'), {
      runtime: 'pi', model: 'openai/gpt-4o', canonical: 'openai/gpt-4o',
    });
  });

  it('stays on Pi for qualified and unprefixed live-list model selectors', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-pi-select-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('pi', 'pi-authority');
    let instance;
    const selected = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => {
        selected.push('codex');
        return fakeRuntime('codex', options);
      },
      piFactory: (options) => {
        selected.push('pi');
        instance = fakeRuntime('pi', options);
        instance.model = options.model || 'google/gemini-pro';
        instance.listModels = async () => [{ id: 'google/gemini-pro', efforts: ['medium'] }, { id: 'openai/gpt-4o', efforts: ['medium'] }];
        instance.calls = [];
        instance.interruptTurn = async function interruptTurn() {
          this.calls.push('interrupt');
        };
        instance.prepareSession = async function prepareSession() {
          this.calls.push('prepare');
          return { id: 'pi-fresh', sessionReady: true };
        };
        instance.commitSession = function commitSession(prepared) {
          this.calls.push('commit');
          this.threadId = prepared.id;
          return this.threadId;
        };
        return instance;
      },
    });

    try {
      await runtime.start();
      assert.equal(runtime.runtime, 'pi');

      const qualified = await runtime.transition({
        kind: 'select-model', selector: 'pi:openai/gpt-4o',
      });
      assert.equal(qualified.runtimeChanged, false);
      assert.equal(qualified.runtime, 'pi');
      assert.equal(qualified.model, 'openai/gpt-4o');
      assert.equal(runtime.runtime, 'pi');
      assert.equal(runtime.model, 'openai/gpt-4o');
      assert.equal(store.getCognitionState().runtime, 'pi');

      const live = await runtime.transition({
        kind: 'select-model', selector: 'openai/gpt-4o',
      });
      assert.equal(live.runtimeChanged, false);
      assert.equal(live.runtime, 'pi');
      assert.equal(runtime.runtime, 'pi');
      assert.equal(selected.filter((id) => id === 'codex').length, 0);
      assert.equal(instance.model, 'openai/gpt-4o');
      assert.equal(store.getSetting('pi_model'), 'openai/gpt-4o');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts Pi rather than Codex on a fresh database configured with model pi', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-fresh-pi-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const selected = [];
    const runtime = new AgentRuntime({
      initialModel: 'pi',
    }, store, quietLogger, {
      codexFactory: () => {
        selected.push('codex');
        return fakeRuntime('codex');
      },
      piFactory: (options) => {
        selected.push('pi');
        return fakeRuntime('pi', options);
      },
    });
    try {
      assert.equal(store.hasCognitionRuntime(), false);
      await runtime.start();
      assert.deepEqual(selected, ['pi']);
      assert.equal(runtime.runtime, 'pi');
      assert.equal(store.getCognitionState().runtime, 'pi');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts TraeX rather than Codex on a fresh database configured with model traex', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-fresh-traex-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const selected = [];
    const runtime = new AgentRuntime({
      initialModel: 'traex',
    }, store, quietLogger, {
      codexFactory: () => {
        selected.push('codex');
        return fakeRuntime('codex');
      },
      traexFactory: (options) => {
        selected.push('traex');
        return fakeRuntime('traex', options);
      },
    });
    try {
      assert.equal(store.hasCognitionRuntime(), false);
      await runtime.start();
      assert.deepEqual(selected, ['traex']);
      assert.equal(runtime.runtime, 'traex');
      assert.equal(store.getCognitionState().runtime, 'traex');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('passes a qualified TraeX initial model to the fresh backend', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-fresh-traex-model-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let initialOptions;
    const runtime = new AgentRuntime({
      initialModel: 'trae:gpt-5.6-sol',
    }, store, quietLogger, {
      codexFactory: () => fakeRuntime('codex'),
      traexFactory: (options) => {
        initialOptions = options;
        return fakeRuntime('traex', options);
      },
    });
    try {
      assert.equal(store.hasCognitionRuntime(), false);
      await runtime.start();
      assert.equal(runtime.runtime, 'traex');
      assert.equal(runtime.model, 'gpt-5.6-sol');
      assert.equal(initialOptions.initialModel, 'gpt-5.6-sol');
      assert.equal(store.getCognitionState().runtime, 'traex');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reconciles a setup runtime change from config into an existing database', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-config-reconcile-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('codex', 'token-before-setup');
    const selected = [];
    const persisted = [];
    const runtime = new AgentRuntime({
      initialModel: 'pi',
    }, store, quietLogger, {
      persistRuntimePreference: (target) => persisted.push(target),
      codexFactory: () => {
        selected.push('codex');
        return fakeRuntime('codex');
      },
      piFactory: (options) => {
        selected.push('pi');
        return fakeRuntime('pi', options);
      },
    });
    try {
      await runtime.start();
      assert.deepEqual(selected, ['pi']);
      assert.deepEqual(persisted, [], 'config already contains the desired runtime');
      assert.equal(runtime.runtime, 'pi');
      assert.equal(store.getCognitionState().runtime, 'pi');
      assert.notEqual(store.getCognitionState().authorityToken, 'token-before-setup');
      assert.equal(store.getGlobalSession().runtime, 'pi');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('applies a newly configured explicit agy model on a non-fresh restart and keeps later /model choices', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-agy-configured-model-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    // Existing database previously running agy without a persisted agy_model.
    store.initializeCognition('agy', 'token-before-restart');
    const spawns = [];
    const availableModels = ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high'];
    const startWith = async (initialModel) => {
      const config = {
        agyBin: 'agy', initialModel, workspace: directory, dataDir: directory,
        profile: 'test-profile', connectors: ['lark'], actionSocketPath: path.join(directory, 'actions.sock'),
        actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs', sendTimeoutMs: 5_000, maxReplyChars: 1_000,
      };
      const runtime = new AgentRuntime(config, store, quietLogger, {
        agyFactory: (options) => new SessionRuntime(config, store, quietLogger, {
          ...options,
          spawn: autoAnsweringAgy(spawns, { defaultModel: 'gemini-3.8-flash-low', models: availableModels }),
          startStabilityMs: 1,
        }, createAgyDriver),
      });
      await runtime.start();
      return runtime;
    };

    let runtime = null;
    try {
      // 1. Explicit manifest/env model on non-fresh restart must take effect instead of falling back to CLI default.
      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(runtime.model, 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      assert.deepEqual(
        spawns.at(-1).requests.filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId),
        ['gemini-3.8-flash-high'],
      );
      await runtime.stop();

      // 2. Ordinary restart without changing config keeps a later /model choice from SQLite
      //    (distinct from both CLI default and configured model), including equivalent alias spellings.
      store.setSetting('agy_model', 'gemini-3.8-flash-medium');
      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.model, 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-medium');
      assert.deepEqual(
        spawns.at(-1).requests.filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId),
        ['gemini-3.8-flash-medium'],
      );
      await runtime.stop();

      runtime = await startWith('antigravity:gemini-3.8-flash-high');
      assert.equal(runtime.model, 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-medium');
      assert.deepEqual(
        spawns.at(-1).requests.filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId),
        ['gemini-3.8-flash-medium'],
      );
      await runtime.stop();

      // 3. Changing explicit model on the same runtime (agy:A -> agy:B) applies the new model.
      runtime = await startWith('agy:gemini-3.8-flash-low');
      assert.equal(runtime.model, 'gemini-3.8-flash-low');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-low');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-low');
      await runtime.stop();

      // 4. Switching config back to bare runtime clears the tracked selector so re-pinning applies again.
      store.setSetting('agy_model', 'gemini-3.8-flash-medium');
      runtime = await startWith('agy');
      assert.equal(store.getSetting('configured_model'), '');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.model, 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      await runtime.stop();

      // 5. Unsetting OV_SUPERAGENT_MODEL (empty string) also clears configured_model so re-pinning applies again.
      store.setSetting('agy_model', 'gemini-3.8-flash-medium');
      runtime = await startWith('');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(runtime.model, 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('configured_model'), '');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.model, 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
    } finally {
      await runtime?.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('applies a newly configured explicit model when reconciling a runtime change into an existing database', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-reconcile-explicit-model-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('codex', 'token-before-setup');
    store.setSetting('agy_model', 'gemini-old');
    let startedModel;
    const runtime = new AgentRuntime({
      initialModel: 'agy:gemini-4-hydrogen-low',
    }, store, quietLogger, {
      codexFactory: (options) => fakeRuntime('codex', options),
      agyFactory: (options) => {
        startedModel = options.model;
        return fakeRuntime('agy', options);
      },
    });
    try {
      await runtime.start();
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedModel, 'gemini-4-hydrogen-low');
      assert.equal(store.getSetting('agy_model'), 'gemini-4-hydrogen-low');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-4-hydrogen-low');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('clears configured_model on persistent cross-runtime switches and preserves it across automatic failover', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-cross-runtime-configured-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let startedAgyModel;
    const startWith = async (initialModel) => {
      startedAgyModel = undefined;
      const runtime = new AgentRuntime({ initialModel }, store, quietLogger, {
        codexFactory: (options) => fakeRuntime('codex', options),
        agyFactory: (options) => {
          startedAgyModel = options.model;
          return fakeRuntime('agy', options);
        },
      });
      await runtime.start();
      return runtime;
    };

    let runtime = null;
    try {
      // Initial start with explicit agy model, then user picks another model via /model.
      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      store.setSetting('agy_model', 'gemini-3.8-flash-medium');

      // Automatic failover (persistPreference: false) must NOT clear configured_model,
      // and manually switching back to the primary runtime via /runtime agy (persistPreference: true)
      // must also preserve configured_model so a later ordinary restart keeps the /model choice.
      await runtime.transition({ kind: 'select-runtime', runtime: 'codex', persistPreference: false });
      assert.equal(runtime.runtime, 'codex');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      await runtime.transition({ kind: 'select-runtime', runtime: 'agy', persistPreference: true });
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedAgyModel, 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedAgyModel, undefined);
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-medium');

      // Failover followed directly by restart reconciliation back to agy also preserves /model.
      await runtime.transition({ kind: 'select-runtime', runtime: 'codex', persistPreference: false });
      assert.equal(runtime.runtime, 'codex');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedAgyModel, 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-medium');

      // User /runtime codex (persistPreference: true) clears configured_model,
      // so later returning to agy:gemini-3.8-flash-high via manifest applies it again.
      await runtime.transition({ kind: 'select-runtime', runtime: 'codex', persistPreference: true });
      assert.equal(runtime.runtime, 'codex');
      assert.equal(store.getSetting('configured_model'), '');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedAgyModel, 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
      await runtime.stop();

      // Reconciling via manifest to bare "codex:" also clears configured_model,
      // so returning to agy:gemini-3.8-flash-high later applies it instead of reading stale agy_model.
      store.setSetting('agy_model', 'gemini-3.8-flash-medium');
      runtime = await startWith('codex:');
      assert.equal(runtime.runtime, 'codex');
      assert.equal(store.getSetting('configured_model'), '');
      await runtime.stop();

      runtime = await startWith('agy:gemini-3.8-flash-high');
      assert.equal(runtime.runtime, 'agy');
      assert.equal(startedAgyModel, 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-high');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
    } finally {
      await runtime?.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not persist model or configured_model when starting an explicit configured model fails', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-configured-model-fail-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('agy', 'token-before-restart');
    store.setSetting('agy_model', 'gemini-3.8-flash-medium');
    store.setSetting('configured_model', 'agy:gemini-3.8-flash-high');
    const runtime = new AgentRuntime({
      initialModel: 'agy:nonexistent-model',
    }, store, quietLogger, {
      agyFactory: (options) => {
        const backend = fakeRuntime('agy', options);
        backend.start = async () => {
          throw new Error('Unknown model ID: nonexistent-model');
        };
        return backend;
      },
    });
    try {
      await assert.rejects(() => runtime.start(), /Unknown model ID: nonexistent-model/);
      assert.equal(store.getSetting('agy_model'), 'gemini-3.8-flash-medium');
      assert.equal(store.getSetting('configured_model'), 'agy:gemini-3.8-flash-high');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('falls back to legacy dsh_configured_model and compares normalized selectors', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-legacy-dsh-configured-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('dsh', 'token-before-restart');
    store.setSetting('dsh_model', 'deepseek-official/deepseek-chat');
    store.setSetting('dsh_configured_model', 'dsh:deepseek-flash');
    let passedModel;
    const runtime = new AgentRuntime({
      initialModel: 'dsh:deepseek-official/deepseek-flash',
    }, store, quietLogger, {
      dshFactory: (options) => {
        passedModel = options.model;
        return fakeRuntime('dsh', options);
      },
    });
    try {
      await runtime.start();
      assert.equal(passedModel, undefined);
      assert.equal(store.getSetting('dsh_model'), 'deepseek-official/deepseek-chat');
      assert.equal(store.getSetting('configured_model'), 'dsh:deepseek-official/deepseek-flash');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the stored model on the first start without a configured_model record', async () => {
    // An instance `ovsa setup` made on DSH: the manifest names a model, but
    // setup drops dshVersion, so no dsh_configured_model was ever written. The
    // owner later left the manifest's model with /model because it stopped
    // serving. The first start of this release must neither undo that choice
    // nor bring the dead model back.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-untracked-configured-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('dsh', 'token-before-upgrade');
    store.setSetting('dsh_model', 'deepseek-official/deepseek-chat');
    let started;
    const startWith = async (initialModel) => {
      started = undefined;
      const runtime = new AgentRuntime({ initialModel }, store, quietLogger, {
        dshFactory: (options) => {
          const backend = fakeRuntime('dsh', options);
          const model = options.model ?? store.getSetting('dsh_model');
          backend.start = async () => {
            if (model === 'deepseek-official/deepseek-flash') throw new Error('model deepseek-flash is not served');
            started = model;
            backend.state.connected = true;
          };
          return backend;
        },
      });
      await runtime.start();
      return runtime;
    };

    let runtime = null;
    try {
      runtime = await startWith('dsh:deepseek-official/deepseek-flash');
      assert.equal(started, 'deepseek-official/deepseek-chat');
      assert.equal(store.getSetting('dsh_model'), 'deepseek-official/deepseek-chat');
      assert.equal(store.getSetting('configured_model'), 'dsh:deepseek-official/deepseek-flash');
      await runtime.stop();

      // Recorded now: an ordinary restart keeps /model, an edited manifest applies.
      runtime = await startWith('dsh:deepseek-official/deepseek-flash');
      assert.equal(started, 'deepseek-official/deepseek-chat');
      await runtime.stop();
      runtime = await startWith('dsh:deepseek-official/deepseek-reasoner');
      assert.equal(started, 'deepseek-official/deepseek-reasoner');
      assert.equal(store.getSetting('dsh_model'), 'deepseek-official/deepseek-reasoner');
      assert.equal(store.getSetting('configured_model'), 'dsh:deepseek-official/deepseek-reasoner');
    } finally {
      await runtime?.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('persists a live runtime choice before committing its SQLite authority', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-persist-choice-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('codex', 'old-token');
    const order = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      persistRuntimePreference: async (target) => {
        assert.equal(target, 'pi');
        assert.equal(store.getCognitionState().runtime, 'codex');
        assert.equal(runtime.runtime, 'codex');
        order.push('config');
      },
      codexFactory: (options) => fakeRuntime('codex', options),
      piFactory: (options) => fakeRuntime('pi', options),
    });
    try {
      await runtime.start();
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'pi' });
      order.push('sqlite');
      assert.equal(result.runtimeChanged, true);
      assert.deepEqual(order, ['config', 'sqlite']);
      assert.equal(runtime.runtime, 'pi');
      assert.equal(store.getCognitionState().runtime, 'pi');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rereads the soul before a runtime switch builds the new backend, and not for the same runtime', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-refresh-policy-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('codex', 'old-token');
    const config = { soulText: 'old soul' };
    const order = [];
    const runtime = new AgentRuntime(config, store, quietLogger, {
      refreshPolicy: async () => { order.push('refresh'); config.soulText = 'new soul'; },
      codexFactory: (options) => fakeRuntime('codex', options),
      piFactory: (options) => { order.push(`construct pi with ${config.soulText}`); return fakeRuntime('pi', options); },
    });
    try {
      await runtime.start();
      await runtime.transition({ kind: 'select-runtime', runtime: 'codex' });
      assert.deepEqual(order, []);
      await runtime.transition({ kind: 'select-runtime', runtime: 'pi' });
      assert.deepEqual(order, ['refresh', 'construct pi with new soul']);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the old runtime authoritative when persisting a live choice fails', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-persist-failure-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('codex', 'old-token');
    let staged;
    const runtime = new AgentRuntime({}, store, quietLogger, {
      persistRuntimePreference: () => { throw new Error('manifest write failed'); },
      codexFactory: (options) => fakeRuntime('codex', options),
      piFactory: (options) => {
        staged = fakeRuntime('pi', options);
        return staged;
      },
    });
    try {
      await runtime.start();
      const before = store.getCognitionState();
      await assert.rejects(
        runtime.transition({ kind: 'select-runtime', runtime: 'pi' }),
        /manifest write failed/,
      );
      assert.equal(runtime.runtime, 'codex');
      assert.deepEqual(store.getCognitionState(), before);
      assert.equal(staged.state.connected, false);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports the root model idle while only an external tool or subagent is running', () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    runtime.backend = fakeRuntime('codex');
    runtime.backend.turnInProgress = true;
    runtime.backend.modelWorking = false;
    runtime.backend.modelStartedAtMs = null;
    assert.equal(runtime.workStatus.working, false);

    runtime.backend.modelWorking = true;
    runtime.backend.modelStartedAtMs = 5678;
    runtime.backend.turnStartedAtMs = 1234;
    assert.deepEqual(runtime.workStatus, {
      working: true,
      startedAtMs: 1234,
      connected: false,
      queued: 0,
      switching: false,
    });
  });

  it('forwards opaque delivery receipts without requiring an inbound sequence', () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    const calls = [];
    runtime.backend = fakeRuntime('codex');
    runtime.backend.submit = (items) => {
      calls.push(['submit', items]);
      return { accepted: true, disposition: 'enqueued' };
    };

    assert.equal(runtime.submit([{ text: 'normal inbound', seq: 7 }]).accepted, true);
    assert.equal(runtime.submit([{
      text: 'meeting audio', seq: null, receiptId: 'receipt-1',
    }]).accepted, true);
    assert.equal(runtime.submit([
      { text: 'next segment', receiptId: 'receipt-2' },
    ]).accepted, true);
    assert.deepEqual(calls, [
      ['submit', [{ text: 'normal inbound', seq: 7 }]],
      ['submit', [{ text: 'meeting audio', seq: null, receiptId: 'receipt-1' }]],
      ['submit', [{ text: 'next segment', receiptId: 'receipt-2' }]],
    ]);
  });

  it('follows the last document comment of a batch with the rules for answering it, and nothing else', () => {
    const runtime = new AgentRuntime({ connectors: ['lark'] }, {}, quietLogger);
    runtime.backend = fakeRuntime('codex');
    const calls = runtime.backend.submitted;
    const chat = { text: '[chat=oc_a] hi', seq: 1, chatType: 'group' };
    runtime.submit([chat]);
    runtime.submit([
      { text: '[chat=doc:docx:A] first', seq: 2, chatType: 'doc_comment' },
      chat,
      { text: '[chat=doc:docx:A] second', seq: 3, chatType: 'doc_comment', receiptId: 'r-3' },
    ]);
    assert.deepEqual(calls[0], [chat], 'a chat batch is passed through untouched');
    const [first, again, second] = calls[1];
    assert.equal(first.text, '[chat=doc:docx:A] first');
    assert.equal(again, chat);
    assert.equal(second.receiptId, 'r-3');
    assert.match(second.text, /^\[chat=doc:docx:A\] second\n\[daemon notice\] How to answer the document comment above\. /);
    assert.equal(second.text.split('\n').length, 2);
  });

  it('publishes an immutable normalized snapshot', async () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    const implementation = fakeRuntime('claude');
    implementation.model = 'sonnet';
    implementation.effort = 'high';
    implementation.state = { connected: true, activeTurn: 1, queued: 2 };
    implementation.turnInProgress = true;
    implementation.modelWorking = true;
    implementation.turnStartedAtMs = 1234;
    runtime.runtime = 'claude';
    runtime.backend = implementation;

    const snapshot = await runtime.snapshot();
    assert.equal(snapshot.runtime, 'claude');
    assert.equal(snapshot.phase, 'working');
    assert.equal(snapshot.session.id, 'claude-session');
    assert.equal(snapshot.capabilities.activeInput, 'steer');
    assert.equal(snapshot.queued, 2);
    assert.equal(snapshot.work.turnInProgress, true);
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.session), true);
    assert.equal(Object.isFrozen(snapshot.work), true);
    await assert.rejects(async () => { snapshot.session.id = 'mutated'; }, /read only|Cannot assign/);
  });

  it('live-validates a direct Codex name before switching from Claude', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-direct-model-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    store.initializeCognition('claude', 'old-token');
    const stagedCodex = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      claudeFactory: (options) => {
        const instance = fakeRuntime('claude', options);
        instance.model = 'sonnet';
        return instance;
      },
      codexFactory: (options) => {
        const instance = fakeRuntime('codex', options);
        instance.listModels = async () => [{ id: 'gpt-5.6-sol', efforts: ['medium'] }];
        stagedCodex.push(instance);
        return instance;
      },
    });

    try {
      await runtime.start();
      await assert.rejects(() => runtime.transition({
        kind: 'select-runtime', runtime: 'codex', model: 'gpt-missing',
      }), /unavailable/);
      assert.equal(runtime.runtime, 'claude');
      assert.equal(store.getCognitionState().runtime, 'claude');
      assert.equal(stagedCodex[0].state.connected, false);

      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'codex', model: 'gpt-5.6-sol' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(result.model, 'gpt-5.6-sol');
      assert.equal(runtime.runtime, 'codex');
      assert.equal(runtime.model, 'gpt-5.6-sol');
      assert.equal(store.getCognitionState().runtime, 'codex');
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('switches runtimes immediately by interrupting a stuck in-flight turn', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-stuck-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let previous;
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => {
        previous = fakeRuntime('codex', options);
        previous.calls = [];
        // A stuck turn: the switch would hang forever if it waited for it.
        previous.turnInProgress = true;
        previous.interruptTurn = async function interruptTurn() {
          this.calls.push('interrupt');
          this.turnInProgress = false;
        };
        return previous;
      },
      claudeFactory: (options) => {
        const instance = fakeRuntime('claude', options);
        instance.model = options.model;
        return instance;
      },
    });

    try {
      await runtime.start();
      store.setSetting('claude_model', 'sonnet');
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'claude' });
      assert.equal(runtime.model, 'sonnet');
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'claude');
      assert.deepEqual(previous.calls, ['interrupt']);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('switches to OpenCode with no configured model, keeping the session default', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-opencode-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const spawns = [];
    const runtime = opencodeSwitchRuntime(directory, store, spawns);

    try {
      await runtime.start();
      // No opencode_model setting, as on an instance that never ran OpenCode:
      // the target model is the default ''.
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'opencode' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'opencode');
      // The canonical default stands for "OpenCode's own model"; the session
      // reports which one that is.
      assert.equal(runtime.model, 'opencode');
      assert.equal(runtime.backend.model, '');
      assert.equal(runtime.backend.resolvedModel, 'volcengine-ark/ep-default');
      // The session default needs no set_config_option round trip.
      assert.equal(spawns.at(-1).requests.some((message) => message.method === 'session/set_config_option'), false);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('falls back to the OpenCode default when the saved model is gone', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-opencode-gone-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const spawns = [];
    const runtime = opencodeSwitchRuntime(directory, store, spawns);

    try {
      await runtime.start();
      store.setSetting('opencode_model', 'volcengine-ark/ep-removed');
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'opencode' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'opencode');
      assert.equal(runtime.backend.model, '');
      assert.equal(runtime.backend.resolvedModel, 'volcengine-ark/ep-default');
      assert.equal(spawns.length, 2);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('switches to Antigravity with no configured model, keeping the session default', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-agy-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const spawns = [];
    const runtime = agySwitchRuntime(directory, store, spawns);

    try {
      await runtime.start();
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'agy' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'agy');
      assert.equal(runtime.model, 'agy');
      assert.equal(runtime.backend.model, '');
      assert.equal(runtime.backend.resolvedModel, 'gemini-3.8-flash-low');
      assert.equal(spawns.at(-1).requests.some((message) => message.method === 'session/set_model'), false);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('falls back to the Antigravity default when the saved model is gone', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-agy-gone-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const spawns = [];
    const runtime = agySwitchRuntime(directory, store, spawns);

    try {
      await runtime.start();
      store.setSetting('agy_model', 'gemini-removed');
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'agy' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'agy');
      assert.equal(runtime.backend.model, '');
      assert.equal(runtime.backend.resolvedModel, 'gemini-3.8-flash-low');
      assert.equal(spawns.length, 2);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('hands the journal\'s recent history to the target runtime without OpenViking', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-history-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => fakeRuntime('codex', options),
      claudeFactory: (options) => {
        const instance = fakeRuntime('claude', options);
        instance.model = options.model;
        return instance;
      },
    });

    try {
      await runtime.start();
      store.appendCognitionJournal({ kind: 'inbound', actor: 'user', chatId: 'chat', messageId: 'm1', text: 'earlier request' });
      store.appendCognitionJournal({ kind: 'inbound', actor: 'user', chatId: 'chat', messageId: 'm2', text: 'recent request' });
      store.setSetting('claude_model', 'sonnet');
      const result = await runtime.transition({ kind: 'select-runtime', runtime: 'claude' });
      assert.equal(result.runtimeChanged, true);
      assert.equal(runtime.runtime, 'claude');
      // Nothing has reached OpenViking: the fresh session reads SQLite.
      const prefix = cognitionHistoryPrefix(store, store.getCognitionState().epoch, result.syncedThroughSeq).text;
      assert.match(prefix, /earlier request[^]*recent request/);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves the active turn, session, epoch and authority on a same-runtime model change', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-samemodel-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let instance;
    const authorities = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      onAuthorityChanged: (authority) => authorities.push(authority),
      codexFactory: (options) => {
        instance = fakeRuntime('codex', options);
        instance.calls = [];
        instance.turnInProgress = true;
        instance.interruptTurn = async function interruptTurn() {
          this.calls.push('interrupt');
          this.turnInProgress = false;
        };
        return instance;
      },
    });

    try {
      await runtime.start();
      const before = store.getCognitionState();
      const result = await runtime.transition({ kind: 'select-model', selector: 'gpt-5.6-sol' });
      assert.deepEqual(instance.calls, []);
      assert.equal(instance.model, 'gpt-5.6-sol');
      assert.equal(instance.turnInProgress, true);
      assert.equal(result.runtimeChanged, false);
      assert.equal(result.threadId, 'codex-session');
      // Both native and logical sessions are preserved.
      assert.equal(store.getCognitionState().epoch, before.epoch);
      assert.equal(store.getSetting('codex_model'), 'gpt-5.6-sol');
      assert.equal(store.getCognitionState().authorityToken, before.authorityToken);
      assert.equal(authorities.length, 1);
      assert.equal(authorities.at(-1).authorityToken, store.getCognitionState().authorityToken);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a stale effort intent before interrupting the current runtime', async () => {
    const runtime = new AgentRuntime({}, {}, quietLogger);
    const calls = [];
    const implementation = fakeRuntime('codex');
    implementation.interruptTurn = async () => { calls.push('interrupt'); };
    implementation.applySettings = ({ effort }) => { calls.push(`effort:${effort}`); };
    runtime.runtime = 'codex';
    runtime.backend = implementation;
    runtime.revision = 4;

    const result = await runtime.transition({
      kind: 'select-effort',
      effort: 'high',
      expectedRuntime: 'claude',
      expectedRevision: 3,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'stale-snapshot');
    assert.deepEqual(calls, []);
  });

  for (const id of ['codex', 'traex', 'claude', 'pi']) it(`${id} effort preserves an active turn, session, epoch and authority`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-effort-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    try {
      store.initializeCognition(id, 'token');
      const cognition = store.getCognitionState();
      store.setGlobalSession(`${id}-session`, 'policy', { runtime: id, epoch: cognition.epoch, syncedThroughSeq: 7 });
      const session = store.getGlobalSession();
      const runtime = new AgentRuntime({}, store, quietLogger);
      const implementation = fakeRuntime(id);
      implementation.turnInProgress = true;
      implementation.interruptTurn = () => assert.fail('effort must not interrupt');
      let updates = 0;
      implementation.applySettings = ({ effort }) => {
        updates += 1;
        implementation.effort = effort;
      };
      runtime.runtime = id;
      runtime.backend = implementation;

      const result = await runtime.transition({ kind: 'select-effort', effort: 'high' });
      assert.deepEqual(result, { ok: true, kind: 'select-effort', runtime: id, effort: 'high', unchanged: false });
      assert.equal(implementation.turnInProgress, true);
      assert.equal(runtime.threadId, session.sessionId);
      assert.deepEqual(store.getCognitionState(), cognition);
      assert.deepEqual(store.getGlobalSession(), session);
      assert.equal(store.getSetting(`${id}_effort`), 'high');
      const repeated = await runtime.transition({ kind: 'select-effort', effort: 'high' });
      assert.equal(repeated.unchanged, true);
      assert.equal(updates, 1);
    } finally {
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('propagates an effort persistence failure without rotating or interrupting', async () => {
    const runtime = new AgentRuntime({}, { setSetting() { throw new Error('settings write failed'); } }, quietLogger);
    runtime.backend = fakeRuntime('codex');
    runtime.backend.threadId = 'same-session';
    runtime.backend.interruptTurn = () => assert.fail('effort must not interrupt');
    await assert.rejects(runtime.transition({ kind: 'select-effort', effort: 'high' }), /settings write failed/);
    assert.equal(runtime.effort, 'medium');
    assert.equal(runtime.threadId, 'same-session');
    assert.equal(runtime.pendingTransitions, 0);
  });

  it('rotates process authority on startup so a crash survivor loses read and write access', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-restart-'));
    const databasePath = path.join(directory, 'state.sqlite3');
    const store = new Store(databasePath, quietLogger);
    store.initializeCognition('codex', 'token-from-crashed-daemon');
    const connectors = fakeConnectors();
    const actions = new ActionService({ config: {}, store, connectors, logger: quietLogger });
    const stale = { authority: 'token-from-crashed-daemon' };
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => fakeRuntime('codex', options),
    });

    try {
      await runtime.start();
      assert.notEqual(store.getCognitionState().authorityToken, 'token-from-crashed-daemon');
      await assert.rejects(() => actions.call('chats', { action: 'list' }, stale), /no longer owns/);
      await assert.rejects(() => actions.call('send_message', {
        chat_id: 'oc_restart123456',
        markdown: 'must stay fenced',
        decision_id: 'message:om_restart123456',
      }, stale), /no longer owns/);
      assert.equal(connectors.calls.length, 0);
    } finally {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('cancels and retires a staged backend when shutdown races a hard switch', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-stop-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let releaseStart;
    let markStarted;
    const startGate = new Promise((resolve) => { releaseStart = resolve; });
    const stagedStarted = new Promise((resolve) => { markStarted = resolve; });
    let staged;
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => fakeRuntime('codex', options),
      claudeFactory: (options) => {
        staged = fakeRuntime('claude', options);
        staged.stopCount = 0;
        staged.start = async function start() {
          markStarted();
          await startGate;
          this.state.connected = true;
        };
        staged.stop = async function stop() {
          this.stopCount += 1;
          this.state.connected = false;
        };
        return staged;
      },
    });

    try {
      await runtime.start();
      const switchResult = runtime.transition({ kind: 'select-runtime', runtime: 'claude', model: 'sonnet' });
      assert.deepEqual(runtime.submit([{ text: 'must remain caller-owned', seq: 9 }]), {
        accepted: false,
        reason: 'switching',
      });
      await stagedStarted;
      const stopped = runtime.stop();
      releaseStart();
      await stopped;
      await assert.rejects(() => switchResult, /stopped during runtime switch/);
      assert.equal(store.getCognitionState().runtime, 'codex');
      assert.equal(runtime.runtime, 'codex');
      assert.ok(staged.stopCount >= 1);
    } finally {
      releaseStart();
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('waits for and retires a same-runtime provider operation during stop', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-stop-transition-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    let releaseModel;
    let markModelStarted;
    const modelStarted = new Promise((resolve) => { markModelStarted = resolve; });
    const modelGate = new Promise((resolve) => { releaseModel = resolve; });
    let instance;
    const runtime = new AgentRuntime({}, store, quietLogger, {
      codexFactory: (options) => {
        instance = fakeRuntime('codex', options);
        instance.stopCount = 0;
        instance.interruptTurn = async () => {};
        instance.listModels = async function listModels() {
          markModelStarted();
          await modelGate;
          return [{ id: 'gpt-5.6-sol', efforts: ['medium'] }];
        };
        instance.stop = async function stop() {
          this.stopCount += 1;
          this.state.connected = false;
        };
        return instance;
      },
    });

    try {
      await runtime.start();
      const epoch = store.getCognitionState().epoch;
      const changing = runtime.transition({ kind: 'select-model', selector: 'gpt-5.6-sol' });
      await modelStarted;
      const stopped = runtime.stop();
      releaseModel();
      await stopped;
      await assert.rejects(() => changing, /stopped during model transition/);
      assert.equal(store.getCognitionState().epoch, epoch);
      assert.ok(instance.stopCount >= 2);
    } finally {
      releaseModel();
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

// /new and the loop breaker's reset start a second instance and switch to it (contract.mjs: a new
// session is the Core's job). No integration test covers it; these unit tests are its only fence,
// so do not delete or rewrite them without an equivalent.
describe('[contract] a new session: a second instance of the same runtime', () => {
  // Codex stand-ins, one per instance the coordinator builds. The first has a
  // live turn on [1, 2] (2 steered into it) and holds line 3 and a task report
  // no turn has started; its interrupt lets go of all of it.
  function sessionRuntime(t, options = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-new-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const config = { connectors: ['lark'], soulText: 'original soul' };
    const instances = [];
    const seen = { abandoned: [], failed: [], stopped: [], authorities: [] };
    const control = { startFails: false };
    const unstarted = [{ text: 'line 3', seq: 3 }, { text: '[task report]', seq: null, receiptId: 'task-report:4' }];
    const runtime = new AgentRuntime(config, store, quietLogger, {
      onTurnAbandoned: (info) => seen.abandoned.push(info),
      onTurnFailed: (info) => seen.failed.push(info),
      onTurnStopped: (info) => seen.stopped.push(info),
      onAuthorityChanged: (authority) => seen.authorities.push(authority),
      codexFactory: (backendOptions, candidate) => {
        const instance = fakeRuntime('codex', backendOptions);
        instance.threadId = `codex-session-${instances.length}`;
        instance.soulText = candidate.soulText;
        instance.activate = (activation) => { instance.activation = activation; };
        if (instances.length === 0) {
          instance.turnInProgress = true;
          instance.interruptTurn = async () => {
            if (!instance.turnInProgress) return;
            instance.turnInProgress = false;
            backendOptions.onTurnAbandoned({ inboundSeqs: [1, 2] });
            backendOptions.onTurnAbandoned(unstartedInfo(unstarted));
          };
        } else if (control.startFails) {
          instance.start = async () => { throw new Error('replacement failed'); };
        }
        instances.push(instance);
        return instance;
      },
      ...options,
    });
    t.after(async () => {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    return { runtime, store, config, instances, seen, control, unstarted };
  }

  it('ignores background compaction from a replaced backend', async (t) => {
    let resets = 0;
    const { runtime, instances } = sessionRuntime(t, { onContextCompacted: () => { resets += 1; } });
    await runtime.start();
    await runtime.transition({ kind: 'new-session' });
    const [original, replacement] = instances;
    original.options.onContextCompacted();
    assert.equal(resets, 0);
    replacement.options.onContextCompacted();
    assert.equal(resets, 1);
  });

  for (const [prompt, refreshPolicy] of [
    ['the prompt unchanged', undefined],
    ['a changed prompt', async (candidate) => { candidate.soulText = 'updated soul'; }],
  ]) {
    it(`/new with ${prompt} opens the next epoch on a second instance and hands it only what no turn had started`, async (t) => {
      const { runtime, store, config, instances, seen, unstarted } = sessionRuntime(t, { refreshPolicy });
      await runtime.start();
      const before = store.getCognitionState();
      const result = await runtime.transition({ kind: 'new-session' });
      const [original, replacement] = instances;
      assert.equal(instances.length, 2);
      assert.equal(runtime.backend, replacement);
      assert.equal(result.threadId, 'codex-session-1');
      // Staged beside the old one, for the epoch /new opens, and told to start clean.
      const staged = replacement.options;
      assert.deepEqual([staged.sessionPersistence, staged.allowResume, staged.cognitionEpoch], [false, false, before.epoch + 1]);
      assert.deepEqual(replacement.activation, { catchUp: false });
      assert.equal(original.state.connected, false, 'the old instance is stopped after the commit');
      const after = store.getCognitionState();
      assert.equal(after.epoch, before.epoch + 1);
      assert.notEqual(after.authorityToken, before.authorityToken);
      assert.equal(after.authorityToken, staged.authorityToken);
      assert.equal(seen.authorities.at(-1).authorityToken, after.authorityToken);
      assert.equal(store.getGlobalSession().sessionId, 'codex-session-1');
      assert.equal(replacement.soulText, refreshPolicy ? 'updated soul' : 'original soul');
      assert.equal(config.soulText, replacement.soulText);
      // The interrupted turn is not continued. What no turn had started is.
      assert.deepEqual(seen.abandoned, [{ inboundSeqs: [1, 2] }]);
      assert.deepEqual(replacement.submitted, [unstarted]);
      assert.deepEqual(original.submitted, []);
    });
  }

  it('the loop breaker\'s reset goes the same way, in the same epoch, with the history and its notice', async (t) => {
    const { runtime, store, instances, seen, unstarted } = sessionRuntime(t);
    await runtime.start();
    const before = store.getCognitionState();
    // The stand-in cannot cancel in place.
    assert.deepEqual(runtime.breakLoop({ tool: 'create_timer', count: 3 }), { action: 'new-session' });
    await runtime.transitionBarrier;
    const [original, replacement] = instances;
    assert.equal(runtime.backend, replacement);
    assert.equal(replacement.options.cognitionEpoch, before.epoch);
    assert.deepEqual(replacement.activation, { catchUp: true });
    assert.equal(original.state.connected, false);
    const after = store.getCognitionState();
    assert.equal(after.epoch, before.epoch);
    assert.notEqual(after.authorityToken, before.authorityToken);
    // The stopped turn is the decision ledger's to recover; the rest goes on behind the notice.
    assert.deepEqual(seen.stopped, [{ inboundSeqs: [1, 2] }]);
    assert.deepEqual(seen.abandoned, []);
    assert.equal(replacement.submitted.length, 1);
    assert.match(replacement.submitted[0][0].text, /^\[daemon notice\] The daemon stopped your previous turn.* You are now in a new session/);
    assert.deepEqual(replacement.submitted[0].slice(1), unstarted);
  });

  it('does not resubmit an empty batch when policy fails closed during /new', async t => {
    const { runtime, store, config, unstarted } = sessionRuntime(t, {
      recheckQueuedItem: item => harness.recheckQueuedItem(item),
      refreshPolicy: async () => { config.governance.invalid = true; },
    });
    const harness = new Harness({ config, store, runtime, logger: quietLogger });
    t.after(() => harness.stop());
    const row = store.ingest(chatEvent({ chatType: 'group', external: false })).inbound;
    config.governance = { internalAccess: 'delegate', whitelist: [row] };
    unstarted.splice(0, unstarted.length, { text: 'queued', seq: row.seq, recall: 'old memory' });
    await runtime.start();
    await runtime.transition({ kind: 'new-session' });
    assert.deepEqual(runtime.backend.submitted, []);
  });

  for (const mode of ['new-session', 'loop-reset', 'fallback', 'failed-new', 'failed-fallback']) {
    it(`rechecks unstarted group inputs before handing them on after ${mode}`, async t => {
      const { runtime, store, config, control, unstarted } = sessionRuntime(t, {
        recheckQueuedItem: item => harness.recheckQueuedItem(item),
        claudeFactory(options) {
          const instance = fakeRuntime('claude', options);
          instance.model = options.model;
          if (mode === 'failed-fallback') instance.start = async () => { throw new Error('target failed'); };
          return instance;
        },
      });
      const harness = new Harness({ config, store, runtime, logger: quietLogger });
      t.after(() => harness.stop());
      const post = (messageId, chatId, external = false) => store.ingest(chatEvent({
        messageId, chatId, chatType: 'group', external,
      })).inbound;
      const allowed = post('m1', 'allowed');
      const revoked = post('m2', 'revoked');
      const changed = post('m3', 'changed');
      config.governance = { internalAccess: 'delegate', whitelist: [allowed, revoked, changed] };
      const receipt = unstarted[1];
      const queued = row => ({ seq: row.seq, text: 'original input', recall: 'private recall',
        preferences: { owner: 'private' }, skills: 'private skills', onAttached: () => assert.fail() });
      const kept = queued(allowed);
      const note = { text: 'notice', seq: null };
      const reminder = harness.redelivery(changed, { seq: changed.seq, undecided: true, idleForMs: 51000 }).item;
      unstarted.splice(0, unstarted.length, kept, queued(revoked), receipt,
        { ...queued(changed), ...reminder, receiptId: 'group-receipt' }, note);
      store.setSetting('claude_model', 'sonnet');
      await runtime.start();
      config.governance.whitelist = [allowed, { ...revoked, tenantKey: 'other' }, changed];
      post('m4', 'changed', true);
      if (mode === 'loop-reset') {
        assert.equal(runtime.breakLoop({ tool: 'create_timer', count: 3 }).action, 'new-session');
        await runtime.transitionBarrier;
      } else {
        control.startFails = mode === 'failed-new';
        const transition = runtime.transition(mode.endsWith('fallback')
          ? { kind: 'select-runtime', runtime: 'claude', persistPreference: false }
          : { kind: 'new-session' });
        if (mode.startsWith('failed-')) await assert.rejects(transition, /replacement failed|target failed/);
        else await transition;
      }
      assert.equal(runtime.backend.submitted.length, 1);
      const batch = runtime.backend.submitted[0].slice(mode === 'loop-reset' ? 1 : 0);
      assert.deepEqual(batch.map(item => item.seq), [allowed.seq, null, changed.seq, null]);
      assert.deepEqual([batch[0], batch[1], batch[3]], [kept, receipt, note]);
      assert.match(batch[2].text, /external=true/);
      assert.match(batch[2].text, / idle=51s undecided=1\] /);
      assert.equal(batch[2].receiptId, 'group-receipt');
      for (const field of ['recall', 'preferences', 'skills', 'onAttached']) assert.equal(batch[2][field], undefined);
    });
  }

  it('a changed soul is reloaded only while idle, in a new session of the same epoch that keeps the history', async (t) => {
    let soul = 'original soul';
    const reads = [];
    const { runtime, store, config, instances, seen } = sessionRuntime(t, {
      refreshPolicy: async (candidate, options) => { reads.push(options); candidate.soulText = soul; },
    });
    await runtime.start();
    const [original] = instances;
    const before = store.getCognitionState();

    // A live turn keeps it out: nothing is read, cut or replaced.
    assert.deepEqual(await runtime.transition({ kind: 'reload-soul' }),
      { ok: false, kind: 'reload-soul', reason: 'busy', runtime: 'codex' });
    assert.deepEqual([reads.length, instances.length, original.turnInProgress], [0, 1, true]);

    original.turnInProgress = false;
    assert.deepEqual(await runtime.transition({ kind: 'reload-soul' }),
      { ok: true, kind: 'reload-soul', runtime: 'codex', unchanged: true });
    assert.equal(instances.length, 1, 'the same soul keeps the session');
    assert.deepEqual(reads, [{ keepLastOnError: true }]);

    soul = 'soul with the subject';
    const result = await runtime.transition({ kind: 'reload-soul' });
    const replacement = instances[1];
    assert.equal(runtime.backend, replacement);
    assert.equal(result.threadId, 'codex-session-1');
    assert.equal(replacement.options.cognitionEpoch, before.epoch);
    assert.deepEqual(replacement.activation, { catchUp: true });
    assert.equal(replacement.soulText, 'soul with the subject');
    assert.equal(config.soulText, 'soul with the subject');
    assert.equal(original.state.connected, false);
    assert.equal(store.getCognitionState().epoch, before.epoch);
    assert.deepEqual([seen.abandoned, seen.stopped, replacement.submitted], [[], [], []]);
  });

  for (const [failure, arrange] of [
    ['cannot start', ({ control }) => { control.startFails = true; return () => { control.startFails = false; }; }],
    ['is refused by the store', ({ store }) => {
      store.commitCognitionSessionRotation = () => { throw new Error('sqlite CAS failed'); };
      return () => { delete store.commitCognitionSessionRotation; };
    }],
  ]) {
    it(`a replacement that ${failure} leaves the old instance, its session and the cognition as they were, and /new works again after`, async (t) => {
      const context = sessionRuntime(t, { refreshPolicy: async (candidate) => { candidate.soulText = 'updated soul'; } });
      const { runtime, store, config, instances, seen, unstarted } = context;
      await runtime.start();
      const original = instances[0];
      const before = store.getCognitionState();
      const session = store.getGlobalSession();
      const repair = arrange(context);

      await assert.rejects(runtime.transition({ kind: 'new-session' }), /replacement failed|sqlite CAS failed/);
      assert.equal(runtime.backend, original);
      assert.equal(original.state.connected, true);
      assert.equal(instances[1].state.connected, false, 'the replacement is retired');
      assert.deepEqual(store.getCognitionState(), before);
      assert.deepEqual(store.getGlobalSession(), session);
      assert.equal(config.soulText, 'original soul');
      // What the interrupt found unstarted runs where it was.
      assert.deepEqual(original.submitted, [unstarted]);
      assert.deepEqual(seen.failed, []);

      repair();
      await runtime.transition({ kind: 'new-session' });
      assert.equal(runtime.backend, instances[2]);
      assert.equal(original.state.connected, false);
      assert.equal(store.getCognitionState().epoch, before.epoch + 1);
      assert.equal(config.soulText, 'updated soul');
    });
  }
});

describe('a failed turn', () => {
  it('is classified by the status and code its runtime reported, not by the words of its error', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-failed-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const failed = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      onTurnFailed: (info) => failed.push(info),
      codexFactory: (backendOptions) => fakeRuntime('codex', backendOptions),
    });
    t.after(async () => { await runtime.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    await runtime.start();
    const report = runtime.backend.options.onTurnFailed;
    report({ inboundSeqs: [1], error: 'API Error: Request rejected (429)', failure: { status: 429, code: 'RATE_LIMIT_ERROR' } });
    report({ inboundSeqs: [2], error: 'the limit was reached', failure: { code: 'USAGE_LIMIT_EXCEEDED' } });
    report({ inboundSeqs: [3], error: 'request refused', failure: { status: 401 } });
    report({ inboundSeqs: [4], error: 'API Error: Request rejected (429)' });
    assert.deepEqual(failed.map((info) => [info.modelError?.kind, info.modelError?.retryable]),
      [['transient', true], ['transient', true], ['no-permission', false], [undefined, undefined]]);
  });
});

describe('loop breaker', () => {
  // Codex stand-ins; the first has a live turn. `ended(kind, info)` plays the
  // runtime in use reporting that turn's end through its callbacks. A reset
  // builds the next stand-in (activated with `catchUp`, recorded in `resets`).
  function loopRuntime(t, { cancels = true, decided = true, reportsAbandon = true, sessionId = (index) => `codex-session-${index}`, ...options } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-loop-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const seen = { succeeded: [], failed: [], abandoned: [], stopped: [], activities: [], resets: [] };
    const instances = [];
    const runtime = new AgentRuntime({}, store, quietLogger, {
      onTurnSucceeded: (info) => seen.succeeded.push(info),
      onTurnFailed: (info) => seen.failed.push(info),
      onTurnAbandoned: (info) => seen.abandoned.push(info),
      onTurnStopped: (info) => seen.stopped.push(info),
      // What the loop breaker records; a new session writes a row of its own.
      recordActivity: (kind, fields) => { if (kind === 'agent.loop_stopped') seen.activities.push({ kind, ...fields }); },
      codexFactory: (backendOptions) => {
        const instance = fakeRuntime('codex', backendOptions);
        instance.threadId = sessionId(instances.length);
        instance.turnInProgress = instances.length === 0;
        instance.cancelCalls = 0;
        instance.interrupts = 0;
        instance.cancelTurn = () => { instance.cancelCalls += 1; return cancels; };
        instance.interruptTurn = async () => {
          instance.interrupts += 1;
          if (!instance.turnInProgress) return;
          instance.turnInProgress = false;
          // A turn with no seq or receipt (a reminder line) reports nothing.
          if (reportsAbandon) backendOptions.onTurnAbandoned({ inboundSeqs: [7] });
        };
        instance.activate = (activation) => seen.resets.push(activation);
        instances.push(instance);
        return instance;
      },
      ...options,
    });
    t.after(async () => {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const ended = (kind, info) => {
      runtime.backend.turnInProgress = false;
      runtime.backend.options[{ failed: 'onTurnFailed', succeeded: 'onTurnSucceeded', abandoned: 'onTurnAbandoned' }[kind]](info);
    };
    const looped = store.ingest(chatEvent({ messageId: 'om-looped', eventId: 'evt-looped', chatType: 'group' })).inbound;
    // The repeated call was a stay_silent or send on a decided input.
    if (decided) store.recordDecision({ row: store.acceptedEvents('evt-looped')[0], outcome: 'silent' });
    return { runtime, store, seen, ended, looped, backend: () => runtime.backend };
  }

  // The daemon notice after a loop break appears once, on the turn that follows (contract.mjs:
  // daemon notices are the Core's). No integration test covers it; keep it unless replaced.
  it('[contract] cancels the looping turn in place and ends it as a normal turn, with a notice for the next prompt', async (t) => {
    const { runtime, seen, ended, looped, backend: current } = loopRuntime(t);
    await runtime.start();
    const result = runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 });
    assert.deepEqual(result, { action: 'cancel' });
    assert.equal(current().cancelCalls, 1);
    assert.deepEqual(runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 4 }),
      { action: 'skipped', reason: 'stop-in-flight' });
    // OpenCode, Pi and Claude report a cancelled prompt as failed.
    ended('failed', { inboundSeqs: [looped.seq, 8], error: 'opencode turn ended: cancelled' });
    assert.deepEqual(seen.failed, []);
    assert.deepEqual(seen.succeeded, []);
    assert.deepEqual(seen.stopped, [{ inboundSeqs: [looped.seq, 8], error: 'opencode turn ended: cancelled' }]);
    // The notice is the first line of the next batch, and of that one only.
    runtime.submit([{ text: 'next', seq: 9 }]);
    runtime.submit([{ text: 'later', seq: 10 }]);
    assert.deepEqual(current().submitted.map((batch) => batch.map((item) => item.seq)), [[null, 9], [10]]);
    assert.match(current().submitted[0][0].text, /^\[daemon notice\] The daemon stopped your previous turn: it called stay_silent for event=evt-looped 3 times after that call had nothing left to change\. That input already has its decision; take no further action on it\. Go on with the other inputs of this turn\.$/);
    assert.deepEqual(seen.activities.map((row) => [row.kind, row.status, row.inboundSeq, row.metadata.action, row.metadata.endedAs]),
      [['agent.loop_stopped', 'CANCELLED', looped.seq, 'cancel', 'failed']]);
    assert.equal(current().interrupts, 0);
    assert.deepEqual(seen.resets, [], 'same session');
    // Later turn ends are reported as they are again.
    ended('failed', { inboundSeqs: [9], error: 'boom' });
    assert.deepEqual(seen.failed, [{ inboundSeqs: [9], error: 'boom' }]);
  });

  // The daemon notice after a loop break appears once, on the turn that follows (contract.mjs:
  // daemon notices are the Core's). No integration test covers it; keep it unless replaced.
  it('[contract] gives the notice to the turn the runtime opens from input it held through the cancel', async (t) => {
    const { runtime, ended, looped, backend: current } = loopRuntime(t);
    await runtime.start();
    runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 });
    // An input that came while the cancel settled waits in the runtime, which
    // starts its next turn from it right after the turn-end callback.
    current().state.queued = 1;
    ended('failed', { inboundSeqs: [looped.seq], error: 'cancelled' });
    assert.equal(current().submitted.length, 1);
    assert.match(current().submitted[0][0].text, /^\[daemon notice\] The daemon stopped your previous turn/);
    current().state.queued = 0;
    runtime.submit([{ text: 'later', seq: 10 }]);
    assert.deepEqual(current().submitted[1], [{ text: 'later', seq: 10 }]);
  });

  // The loop breaker's reset takes the same path as /new (a second instance, then the switch) and
  // carries the notice once. No integration test covers it; keep it unless replaced by an equivalent.
  it('[contract] moves to a new session that keeps the history when the cancel does not end the turn in time', async (t) => {
    const { runtime, store, seen, looped, backend: current } = loopRuntime(t, { loopCancelGraceMs: 20 });
    await runtime.start();
    const looping = current();
    const epoch = store.getCognitionState().epoch;
    assert.deepEqual(runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 }), { action: 'cancel' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await runtime.transitionBarrier;
    assert.equal(looping.interrupts, 1);
    assert.deepEqual(seen.stopped, [{ inboundSeqs: [7] }]);
    assert.deepEqual(seen.abandoned, []);
    assert.deepEqual(seen.resets, [{ catchUp: true }]);
    assert.equal(runtime.threadId, 'codex-session-1');
    assert.equal(store.getCognitionState().epoch, epoch);
    assert.match(runtime.notice, /You are now in a new session; what came before is in the history above\./);
    assert.deepEqual(seen.activities.map((row) => [row.status, row.metadata.cancelTimedOut]), [['NEW_SESSION', true]]);
  });

  // The loop breaker's reset takes the same path as /new (a second instance, then the switch) and
  // carries the notice once. No integration test covers it; keep it unless replaced by an equivalent.
  it('[contract] moves to a new session at once when the transport cannot cancel in place', async (t) => {
    // A repeated timer leaves no decision: the notice does not call the input done.
    const { runtime, seen, looped, backend: current } = loopRuntime(t, { cancels: false, decided: false });
    await runtime.start();
    const looping = current();
    assert.deepEqual(runtime.breakLoop({ tool: 'create_timer', decisionSeq: looped.seq, count: 3 }), { action: 'new-session' });
    await runtime.transitionBarrier;
    assert.equal(looping.cancelCalls, 1);
    assert.equal(looping.interrupts, 1);
    assert.deepEqual(seen.resets, [{ catchUp: true }]);
    assert.deepEqual(seen.stopped, [{ inboundSeqs: [7] }]);
    assert.match(runtime.notice, /it called create_timer for event=evt-looped 3 times after that call had nothing left to change\. Do not repeat that call\. You are now in a new session/);
  });

  it('moves a session stopped again within the window to a new one, and cancels in place again after that', async (t) => {
    let now = 1_000_000;
    const { runtime, seen, ended, looped, backend: current } = loopRuntime(t, { clock: () => now });
    await runtime.start();
    const stop = () => runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 });
    assert.equal(stop().action, 'cancel');
    ended('succeeded', { inboundSeqs: [looped.seq] });
    // Ten minutes later the same session is cancelled in place once more.
    now += 10 * 60_000;
    current().turnInProgress = true;
    assert.equal(stop().action, 'cancel');
    ended('succeeded', { inboundSeqs: [looped.seq] });
    // Within the window: a new session.
    now += 60_000;
    current().turnInProgress = true;
    assert.equal(stop().action, 'new-session');
    await runtime.transitionBarrier;
    assert.equal(runtime.threadId, 'codex-session-1');
    // That new session has no stop of its own yet.
    now += 1_000;
    current().turnInProgress = true;
    assert.equal(stop().action, 'cancel');
    assert.equal(current().cancelCalls, 1);
    assert.deepEqual(seen.activities.map((row) => row.metadata.action), ['cancel', 'cancel', 'new-session']);
  });

  it('reports the end of a stop that the transport ended without telling, so the repeat counts reset', async (t) => {
    // A reminder-only turn (lines without seq) interrupted on the way to a new
    // session, and a cancelled turn that ends without any callback.
    const replaced = loopRuntime(t, { cancels: false, reportsAbandon: false });
    await replaced.runtime.start();
    const looping = replaced.backend();
    assert.equal(replaced.runtime.breakLoop({ tool: 'stay_silent', decisionSeq: replaced.looped.seq, count: 3 }).action, 'new-session');
    await replaced.runtime.transitionBarrier;
    assert.equal(looping.interrupts, 1);
    assert.deepEqual(replaced.seen.stopped, [{ inboundSeqs: [] }]);
    assert.equal(replaced.runtime.loopBreak, null);

    const quiet = loopRuntime(t, { loopCancelGraceMs: 20 });
    await quiet.runtime.start();
    assert.equal(quiet.runtime.breakLoop({ tool: 'stay_silent', decisionSeq: quiet.looped.seq, count: 3 }).action, 'cancel');
    quiet.backend().turnInProgress = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(quiet.seen.stopped, [{ inboundSeqs: [] }]);
    assert.deepEqual(quiet.seen.resets, [], 'nothing left to replace');
  });

  it('forgets earlier stops once the session is replaced, whatever id the transport reuses', async (t) => {
    // /new hands back a session under the very same id.
    const { runtime, seen, ended, looped, backend: current } = loopRuntime(t, { sessionId: () => 'codex-session' });
    await runtime.start();
    const stop = () => runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 });
    assert.equal(stop().action, 'cancel');
    ended('succeeded', { inboundSeqs: [looped.seq] });
    await runtime.transition({ kind: 'new-session' });
    assert.equal(runtime.threadId, 'codex-session');
    current().turnInProgress = true;
    assert.equal(stop().action, 'cancel');
    ended('succeeded', { inboundSeqs: [looped.seq] });
    assert.deepEqual(seen.activities.map((row) => row.metadata.action), ['cancel', 'cancel']);
  });

  it('skips with no live turn, and leaves a stop that /new already ended alone', async (t) => {
    const { runtime, seen, looped, backend: current } = loopRuntime(t, { loopCancelGraceMs: 20 });
    await runtime.start();
    const looping = current();
    looping.turnInProgress = false;
    assert.deepEqual(runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 }),
      { action: 'skipped', reason: 'no-turn' });
    looping.turnInProgress = true;
    assert.equal(runtime.breakLoop({ tool: 'stay_silent', decisionSeq: looped.seq, count: 3 }).action, 'cancel');
    await runtime.transition({ kind: 'new-session' });
    // The /new interrupt ended the stopped turn; its grace timer finds nothing to do.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await runtime.transitionBarrier;
    assert.equal(looping.interrupts, 1);
    assert.deepEqual(seen.stopped, [{ inboundSeqs: [7] }]);
    assert.deepEqual(seen.resets, [{ catchUp: false }]);
    assert.equal(runtime.loopBreak, null);
  });
});

// A /runtime switch decides which input goes where and when the notice is given (contract.mjs:
// the Core's job, not the runtime's). No integration test covers it; these unit tests are its
// only fence, so do not delete or rewrite them without an equivalent.
describe('[contract] a /runtime switch hands on what it cut off', () => {
  // Codex with a live turn on [11, 12], and a line (13), a daemon line and a
  // task report that no turn has started, switching to a Claude stand-in that
  // records what it is handed. The interrupt reports the turn as failed, as
  // some transports do for a cancelled prompt. `resumeInterrupted` plays the
  // decision ledger.
  function switchRuntime(t, { targetFails = false } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-cut-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const seen = { failed: [], abandoned: [], resumed: [] };
    const backends = {};
    const runtime = new AgentRuntime({}, store, quietLogger, {
      onTurnFailed: (info) => seen.failed.push(info),
      onTurnAbandoned: (info) => seen.abandoned.push(info),
      resumeInterrupted: (cut) => {
        seen.resumed.push(cut);
        return {
          items: cut.inboundSeqs.map((seq) => ({ text: `line ${seq}`, seq })),
          notice: `[daemon notice] switched from ${cut.from} to ${cut.to}`,
        };
      },
      codexFactory: (options) => {
        const instance = fakeRuntime('codex', options);
        backends.codex = instance;
        instance.turnInProgress = true;
        instance.interruptTurn = async () => {
          if (!instance.turnInProgress) return;
          instance.turnInProgress = false;
          options.onTurnFailed({ inboundSeqs: [12, 11], error: 'cancelled' });
          options.onTurnAbandoned(unstartedInfo([
            { text: 'queued line', seq: 13 },
            { text: '[daemon inbox] waiting=1', seq: null },
            { text: '[task report]', seq: null, receiptId: 'task-report:4' },
          ]));
        };
        return instance;
      },
      claudeFactory: (options) => {
        const instance = fakeRuntime('claude', options);
        backends.claude = instance;
        instance.model = options.model;
        if (targetFails) instance.start = async () => { throw new Error('claude would not start'); };
        return instance;
      },
    });
    t.after(async () => {
      await runtime.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    store.setSetting('claude_model', 'sonnet');
    return { runtime, seen, backends };
  }

  it('gives the target the interrupted turn and what had not started, in order, behind a notice', async (t) => {
    const { runtime, seen, backends } = switchRuntime(t);
    await runtime.start();
    const result = await runtime.transition({ kind: 'select-runtime', runtime: 'claude', resumeInterrupted: true });
    assert.equal(result.resumedInputs, 3);
    assert.deepEqual(seen.resumed, [{ inboundSeqs: [11, 12, 13], from: 'codex', to: 'claude', failed: false }]);
    // The notice leads the handed-on inputs, and nothing after them.
    runtime.submit([{ text: 'line 14', seq: 14 }]);
    assert.deepEqual(backends.claude.submitted, [[
      { text: '[daemon notice] switched from codex to claude', seq: null },
      { text: 'line 11', seq: 11 }, { text: 'line 12', seq: 12 }, { text: 'line 13', seq: 13 },
    ], [{ text: '[daemon inbox] waiting=1', seq: null }], [{ text: 'line 14', seq: 14 }]]);
    // The cut turn ends as abandoned although the transport said failed, and
    // the unstarted task report goes back to its task: no failure notice.
    assert.deepEqual(seen.abandoned, [{ inboundSeqs: [12, 11], error: 'cancelled' }, { inboundSeqs: [], receiptIds: ['task-report:4'] }]);
    assert.deepEqual(seen.failed, []);
    assert.equal(runtime.cut, null);
  });

  it('hands the same work back to the old runtime, with its own notice, when the target cannot start', async (t) => {
    const { runtime, seen, backends } = switchRuntime(t, { targetFails: true });
    await runtime.start();
    await assert.rejects(
      runtime.transition({ kind: 'select-runtime', runtime: 'claude', resumeInterrupted: true }),
      (error) => /claude would not start/.test(error.message) && error.resumedInputs === 3,
    );
    assert.equal(runtime.runtime, 'codex');
    assert.equal(runtime.backend, backends.codex);
    assert.deepEqual(seen.resumed, [{ inboundSeqs: [11, 12, 13], from: 'codex', to: 'claude', failed: true }]);
    assert.deepEqual(backends.codex.submitted, [[
      { text: '[daemon notice] switched from codex to claude', seq: null },
      { text: 'line 11', seq: 11 }, { text: 'line 12', seq: 12 }, { text: 'line 13', seq: 13 },
    ], [{ text: '[daemon inbox] waiting=1', seq: null }]]);
    assert.deepEqual(seen.failed, []);
    assert.equal(runtime.cut, null);
  });

  it('without a hand-on (a fallback switch) still gives the target what no turn had started', async (t) => {
    const { runtime, seen, backends } = switchRuntime(t);
    await runtime.start();
    await runtime.transition({ kind: 'select-runtime', runtime: 'claude', persistPreference: false });
    assert.deepEqual(seen.resumed, []);
    assert.deepEqual(seen.failed, [{ inboundSeqs: [12, 11], error: 'cancelled' }]);
    assert.deepEqual(backends.claude.submitted, [[
      { text: 'queued line', seq: 13 },
      { text: '[daemon inbox] waiting=1', seq: null },
      { text: '[task report]', seq: null, receiptId: 'task-report:4' },
    ]]);
  });

  // The decision ledger for real: inputs of three conversations, some in the
  // cut turn (one steered in, one already decided), some not started.
  function ledgerSwitch(t, { target = 'claude', targetFails = false, recall = null } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-runtime-ledger-'));
    const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const harness = new Harness({ config: {}, store, logger: quietLogger, recall, recordActivity() {},
      runtime: { snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }), submit: () => ({ accepted: false }) } });
    const policy = new DecisionPolicy({ store, harness, logger: quietLogger, recordActivity() {} });
    const ingest = (fields) => store.ingest(chatEvent(fields)).inbound;
    const rows = {
      opened: ingest({ messageId: 'om-a1', chatId: 'oc-a' }),
      steered: ingest({ messageId: 'om-b1', chatId: 'oc-b', chatType: 'group', threadId: 'omt-1' }),
      decided: ingest({ messageId: 'om-b2', chatId: 'oc-b', chatType: 'group', threadId: 'omt-2' }),
      unstarted: ingest({ messageId: 'om-c1', chatId: 'oc-c' }),
      unstartedDecided: ingest({ messageId: 'om-a2', chatId: 'oc-d' }),
    };
    for (const row of [rows.decided, rows.unstartedDecided]) {
      store.recordDecision({ row: store.db.prepare('SELECT * FROM connector_events WHERE seq = ?').get(row.seq), outcome: 'silent' });
    }
    const backends = {};
    const seen = { failed: [], abandoned: [] };
    const runtime = new AgentRuntime({ connectors: ['lark'] }, store, quietLogger, {
      onTurnFailed: (info) => seen.failed.push(info),
      onTurnAbandoned: (info) => seen.abandoned.push(info),
      resumeInterrupted: (cut) => policy.resumeInterrupted(cut),
      codexFactory: (options) => {
        const instance = fakeRuntime('codex', options);
        backends.codex = instance;
        instance.turnInProgress = true;
        instance.interruptTurn = async () => {
          if (!instance.turnInProgress) return;
          instance.turnInProgress = false;
          options.onTurnAbandoned({ inboundSeqs: [rows.steered.seq, rows.decided.seq, rows.opened.seq] });
          options.onTurnAbandoned(unstartedInfo([
            { text: 'not started', seq: rows.unstarted.seq },
            { text: 'not started, answered meanwhile', seq: rows.unstartedDecided.seq },
          ]));
        };
        return instance;
      },
      [`${target}Factory`]: (options) => {
        const instance = fakeRuntime(target, options);
        backends[target] = instance;
        instance.model = options.model;
        if (targetFails) instance.start = async () => { throw new Error('target would not start'); };
        return instance;
      },
    });
    t.after(async () => {
      await runtime.stop();
      harness.stop();
      store.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const scopeOf = (seq) => store.inboundBySeq(seq).scopeKey;
    return { runtime, store, rows, backends, seen, scopeOf };
  }
  const seqsOf = (batches) => batches.map((batch) => batch.map((item) => item.seq));

  for (const targetFails of [false, true]) {
    it(`restores preferences on the first handoff batch after a ${targetFails ? 'failed' : 'successful'} switch`, async (t) => {
      const recall = new OVRecall({ logger: quietLogger, autoRecall: true, skillRecall: true });
      const requests = [];
      const read = recall.forEventResult.bind(recall);
      recall.forEventResult = async (event, scope) => {
        requests.push([event.seq, scope.search, scope.skills]);
        return read(event, scope);
      };
      recall.preferences = async ({ owner }) => ({ files: 1, text: owner ? 'standing' : 'personal' });
      const { runtime, rows, backends } = ledgerSwitch(t, { targetFails, recall });
      await runtime.start();
      const switching = runtime.transition({ kind: 'select-runtime', runtime: 'claude', resumeInterrupted: true });
      if (targetFails) await assert.rejects(switching, /target would not start/);
      else await switching;
      const [batch] = (targetFails ? backends.codex : backends.claude).submitted;
      assert.deepEqual(requests, [rows.opened, rows.steered, rows.unstarted].map(({ seq }) => [seq, false, false]));
      const { text } = composeTurnInput(batch);
      assert.equal(text.match(/who="owner"/g).length, 1);
      assert.equal(text.match(/who="sender"/g).length, 1);
      assert.equal(text.match(/same sender as message_id=om-a1/g).length, 2);
      assert.doesNotMatch(text, /daemon recall|openviking_skills|daemon context/);
    });
  }

  it('resumes every undecided input of every conversation once on the target, and no decided one', async (t) => {
    const { runtime, rows, backends, seen } = ledgerSwitch(t);
    await runtime.start();
    const result = await runtime.transition({ kind: 'select-runtime', runtime: 'claude', resumeInterrupted: true });
    assert.equal(result.resumedInputs, 3);
    assert.deepEqual(seqsOf(backends.claude.submitted), [[null, rows.opened.seq, rows.steered.seq, rows.unstarted.seq]]);
    const [notice, ...lines] = backends.claude.submitted[0];
    assert.match(notice.text, /^\[daemon notice\] \/runtime switched from codex to you/);
    assert.deepEqual(lines.map((item) => /message_id=(om-\w+)/.exec(item.text)[1]), ['om-a1', 'om-b1', 'om-c1']);
    assert.deepEqual(backends.codex.submitted, []);
    assert.deepEqual(seen.failed, []);
  });

  it('resumes the same inputs on the old runtime when the target cannot start', async (t) => {
    const { runtime, rows, backends } = ledgerSwitch(t, { targetFails: true });
    await runtime.start();
    await assert.rejects(
      runtime.transition({ kind: 'select-runtime', runtime: 'claude', resumeInterrupted: true }),
      (error) => /target would not start/.test(error.message) && error.resumedInputs === 3,
    );
    assert.equal(runtime.backend, backends.codex);
    assert.deepEqual(seqsOf(backends.codex.submitted), [[null, rows.opened.seq, rows.steered.seq, rows.unstarted.seq]]);
    assert.match(backends.codex.submitted[0][0].text, /^\[daemon notice\] A \/runtime switch to claude failed, so you stay on codex\./);
    assert.deepEqual(backends.claude.submitted, []);
  });
});
