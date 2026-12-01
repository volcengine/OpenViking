// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { normalizeOmpVersion, OMP_LAUNCHER, OMP_VERSION, OmpAgent } from '../src/omp.mjs';
import { PiAgent } from '../src/pi.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';

const baseConfig = {
  scheduler: 'inbox', connectors: [], workspace: '/workspace', projectDir: '/release',
  dataDir: '/data', sendTimeoutMs: 5_000,
};

describe('OMP runtime metadata', () => {
  it('ships its launcher and bridge inside the release', async () => {
    const { OMP_BRIDGE } = await import('../src/omp.mjs');
    for (const file of [OMP_LAUNCHER, OMP_BRIDGE]) {
      assert.equal(fs.existsSync(file), true, file);
    }
    assert.equal(OMP_VERSION, '19.1.1');
  });

  it('normalizes the version printed by the real OMP binary', () => {
    assert.equal(normalizeOmpVersion('omp/19.1.1\n'), OMP_VERSION);
    assert.equal(normalizeOmpVersion('19.1.1\n'), OMP_VERSION);
    assert.equal(normalizeOmpVersion('omp/19.2.0\n'), '19.2.0');
  });

  it('accepts the real version output in preflight and rejects another release', async () => {
    const store = { getCognitionState: () => null, getSetting: () => null };
    const agent = new OmpAgent(baseConfig, store, null);
    agent._probe = async (args) => args[0] === '--version'
      ? { stdout: 'omp/19.1.1\n' }
      : { stdout: ['--mode', '--append-system-prompt', '--thinking', '--session-dir', '--model', '--extension', 'rpc'].join('\n') };
    await agent._preflight();
    agent._probe = async () => ({ stdout: 'omp/19.2.0\n' });
    await assert.rejects(agent._preflight(), /19\.1\.1.*19\.2\.0/);
  });

  it('assembles policy under the OMP runtime id', () => {
    const store = { getCognitionState: () => null, getSetting: () => null };
    const agent = new OmpAgent(baseConfig, store, null);
    assert.equal(agent.runtime, 'omp');
    assert.equal(agent.systemPrompt, assembleConversationPolicy(baseConfig, { runtime: 'omp' }));
    assert.match(agent.systemPrompt, /stopped after 5 minutes/);
  });

  it('keeps model and effort settings separate from Pi and persists them under OMP', () => {
    const settings = { pi_model: 'pi/model', pi_effort: 'low', omp_model: 'stepfun/step-5', omp_effort: 'high' };
    const store = {
      getCognitionState: () => null,
      getSetting: (key) => settings[key] ?? null,
      setSetting: (key, value) => { settings[key] = value; },
    };
    const agent = new OmpAgent({ ...baseConfig, piModel: 'pi/model', piEffort: 'low', ompModel: '', ompEffort: 'medium' }, store, null);
    assert.equal(agent.model, 'stepfun/step-5');
    assert.equal(agent.effort, 'high');
    agent.setModel('stepfun/step-3.7-flash');
    agent.setEffort('max');
    assert.deepEqual(settings, {
      pi_model: 'pi/model', pi_effort: 'low',
      omp_model: 'stepfun/step-3.7-flash', omp_effort: 'max',
    });
  });

  it('refreshes model_changed without a model field and persists OMP live state', async () => {
    const settings = { pi_model: 'pi/original', pi_effort: 'low', omp_model: 'stepfun/step-3.7-flash', omp_effort: 'high' };
    const persisted = [];
    const store = {
      getCognitionState: () => null,
      getSetting: (key) => settings[key] ?? null,
      setSetting: (key, value) => { settings[key] = value; },
      setRuntimeSettings: (runtime, next) => {
        persisted.push({ runtime, ...next });
        settings[`${runtime}_model`] = next.model;
        if (next.effort !== undefined) settings[`${runtime}_effort`] = next.effort;
      },
    };
    const agent = new OmpAgent(baseConfig, store, null);
    agent.setModel('stepfun/step-3.7-flash');
    agent.setEffort('high');
    agent.connected = true;
    const calls = [];
    agent._rpc = async (request) => {
      calls.push(request);
      return { data: { model: { provider: 'stepfun', id: 'step-5' }, thinkingLevel: 'max' } };
    };
    agent._handleLine(JSON.stringify({ type: 'model_changed' }));
    await agent._stateRefresh;
    assert.deepEqual(calls, [{ type: 'get_state' }]);
    assert.equal(agent.model, 'stepfun/step-5');
    assert.equal(agent.effort, 'max');
    assert.equal(agent.appliedModel, 'stepfun/step-5');
    assert.equal(agent.appliedEffort, 'max');
    assert.deepEqual(persisted, [{ runtime: 'omp', model: 'stepfun/step-5', effort: 'max' }]);
    assert.deepEqual(settings, {
      pi_model: 'pi/original', pi_effort: 'low',
      omp_model: 'stepfun/step-5', omp_effort: 'max',
    });
  });

  it('persists a changed valid OMP thinking level once', () => {
    const settings = { pi_model: 'pi/original', pi_effort: 'low', omp_model: 'stepfun/step-3.7-flash', omp_effort: 'high' };
    const persisted = [];
    const store = {
      getCognitionState: () => null,
      getSetting: (key) => settings[key] ?? null,
      setSetting: (key, value) => { settings[key] = value; },
      setRuntimeSettings: (runtime, next) => {
        persisted.push({ runtime, ...next });
        settings[`${runtime}_model`] = next.model;
        if (next.effort !== undefined) settings[`${runtime}_effort`] = next.effort;
      },
    };
    const agent = new OmpAgent(baseConfig, store, null);
    agent.appliedModel = agent.model;
    agent._handleLine(JSON.stringify({ type: 'thinking_level_changed', thinkingLevel: 'xhigh' }));
    agent._handleLine(JSON.stringify({ type: 'thinking_level_changed', thinkingLevel: 'xhigh' }));
    agent._handleLine(JSON.stringify({ type: 'thinking_level_changed', thinkingLevel: 'invalid' }));
    assert.equal(agent.effort, 'xhigh');
    assert.equal(agent.appliedEffort, 'xhigh');
    assert.deepEqual(persisted, [{ runtime: 'omp', model: agent.model, effort: 'xhigh' }]);
    assert.deepEqual(settings, {
      pi_model: 'pi/original', pi_effort: 'low',
      omp_model: 'stepfun/step-3.7-flash', omp_effort: 'xhigh',
    });
  });

  it('does not refresh or persist Pi model_changed frames', async () => {
    const persisted = [];
    const store = {
      getCognitionState: () => null,
      getSetting: () => null,
      setRuntimeSettings: (runtime, next) => persisted.push({ runtime, ...next }),
    };
    const agent = new PiAgent(baseConfig, store, null, { model: 'openai/gpt-4o' });
    agent.model = 'anthropic/claude-sonnet';
    agent.connected = true;
    agent.appliedModel = 'openai/gpt-4o';
    agent.appliedEffort = agent.effort;
    const calls = [];
    agent._rpc = async (request) => { calls.push(request); return {}; };
    agent._refreshOmpState = () => { throw new Error('OMP refresh invoked for Pi'); };
    agent._handleLine(JSON.stringify({ type: 'model_changed' }));
    agent._applySettings();
    await agent.settingsUpdate;
    assert.deepEqual(calls, [
      { type: 'set_model', provider: 'anthropic', modelId: 'claude-sonnet' },
      { type: 'set_thinking_level', level: 'medium' },
    ]);
    assert.deepEqual(persisted, []);
    assert.equal(agent.appliedModel, 'anthropic/claude-sonnet');
    assert.equal(agent.effort, 'medium');
    assert.equal(agent.appliedEffort, 'medium');
  });

  it('contains a failed OMP state refresh and recovers on the next frame', async () => {
    const settings = { omp_model: 'stepfun/step-3.7-flash', omp_effort: 'high' };
    const persisted = [];
    const warnings = [];
    const store = {
      getCognitionState: () => null,
      getSetting: (key) => settings[key] ?? null,
      setSetting: (key, value) => { settings[key] = value; },
      setRuntimeSettings: (runtime, next) => {
        persisted.push({ runtime, ...next });
        if (next.model !== undefined) settings[`${runtime}_model`] = next.model;
        if (next.effort !== undefined) settings[`${runtime}_effort`] = next.effort;
      },
    };
    const agent = new OmpAgent(baseConfig, store, {
      warn: (event, detail) => warnings.push({ event, ...detail }),
    });
    agent.connected = true;
    agent.appliedModel = agent.model;
    agent.appliedEffort = agent.effort;
    const before = { model: agent.model, effort: agent.effort, appliedModel: agent.appliedModel, appliedEffort: agent.appliedEffort };
    agent._rpc = async () => { throw new Error('get_state unavailable'); };
    agent._handleLine(JSON.stringify({ type: 'model_changed' }));
    await agent._stateRefresh;
    assert.deepEqual({ model: agent.model, effort: agent.effort, appliedModel: agent.appliedModel, appliedEffort: agent.appliedEffort }, before);
    assert.deepEqual(settings, { omp_model: 'stepfun/step-3.7-flash', omp_effort: 'high' });
    assert.deepEqual(persisted, []);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, 'omp_state_sync_failed');
    assert.match(warnings[0].error, /get_state unavailable/);
    agent._rpc = async () => ({ data: { model: { provider: 'stepfun', id: 'step-5' }, thinkingLevel: 'low' } });
    agent._handleLine(JSON.stringify({ type: 'model_changed' }));
    await agent._stateRefresh;
    assert.equal(agent.model, 'stepfun/step-5');
    assert.equal(agent.effort, 'low');
    assert.deepEqual(persisted, [{ runtime: 'omp', model: 'stepfun/step-5', effort: 'low' }]);
  });

  it('uses each OMP model\'s declared efforts instead of Pi\'s full effort set', async () => {
    const store = { getCognitionState: () => null, getSetting: () => null };
    const agent = new OmpAgent(baseConfig, store, null);
    agent.connected = true;
    agent.model = 'stepfun/step-5';
    const requests = [];
    agent._rpc = async (request) => {
      requests.push(request);
      return { data: { models: [
        { provider: 'stepfun', id: 'step-5', reasoning: true, thinking: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
        { provider: 'acme', id: 'limited', reasoning: true, thinking: { efforts: ['minimal', 'high'] } },
        { provider: 'acme', id: 'legacy', reasoning: true },
        { provider: 'acme', id: 'plain', reasoning: false },
      ] } };
    };
    assert.deepEqual(await agent.listModels(), [
      { id: 'stepfun/step-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'acme/limited', efforts: ['minimal', 'high'] },
      { id: 'acme/legacy', efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'acme/plain', efforts: ['off'] },
    ]);
    assert.deepEqual(requests.map(({ type }) => type), ['get_available_models']);
  });

  it('keeps declared effort subsets when model discovery finishes after the first query', async () => {
    const store = { getCognitionState: () => null, getSetting: () => null };
    const agent = new OmpAgent(baseConfig, store, null);
    agent.connected = true;
    agent.model = 'stepfun/step-5';
    const models = [
      { provider: 'acme', id: 'limited', reasoning: true, thinking: { efforts: ['minimal', 'high'] } },
      { provider: 'acme', id: 'legacy', reasoning: true },
      { provider: 'acme', id: 'plain', reasoning: false },
    ];
    const requests = [];
    agent._rpc = async (request) => {
      requests.push(request);
      if (request.type === 'get_state') return { data: { model: { provider: 'stepfun', id: 'step-5' }, thinkingLevel: 'high' } };
      return { data: { models: requests.filter(({ type }) => type === 'get_available_models').length === 1 ? [] : models } };
    };
    assert.deepEqual(await agent.listModels(), [
      { id: 'acme/limited', efforts: ['minimal', 'high'] },
      { id: 'acme/legacy', efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'acme/plain', efforts: ['off'] },
    ]);
    assert.deepEqual(requests.map(({ type }) => type), ['get_available_models', 'get_state', 'get_available_models']);
  });

  it('records activity under OMP identity and keeps Pi on its own prefix', () => {
    const events = [];
    const store = { getCognitionState: () => null, getSetting: () => null, recordActivity: (event) => events.push(event) };
    const omp = new OmpAgent(baseConfig, store, null);
    omp.sessionId = 'omp-session';
    omp._recordActivity('agent.note', { summary: 'omp note' });
    const pi = new PiAgent(baseConfig, store, null);
    pi.sessionId = 'pi-session';
    pi._recordActivity('agent.note', { summary: 'pi note' });
    assert.equal(events[0].eventKey, 'omp:omp-session:agent.note:1');
    assert.equal(events[0].metadata, undefined);
    assert.equal(events[1].eventKey, 'pi:pi-session:agent.note:1');
  });

  it('uses OMP model and effort defaults rather than Pi defaults', () => {
    const store = { getCognitionState: () => null, getSetting: () => null };
    const agent = new OmpAgent({
      ...baseConfig,
      piModel: 'pi/model', piEffort: 'low',
      ompModel: 'stepfun/step-5', ompEffort: 'high',
    }, store, null);
    assert.equal(agent.model, 'stepfun/step-5');
    assert.equal(agent.effort, 'high');
  });
});
