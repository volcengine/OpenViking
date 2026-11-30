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
    const settings = { pi_model: 'pi/model', pi_effort: 'low', omp_model: 'stepfun/step-5-preview', omp_effort: 'high' };
    const store = {
      getCognitionState: () => null,
      getSetting: (key) => settings[key] ?? null,
      setSetting: (key, value) => { settings[key] = value; },
    };
    const agent = new OmpAgent({ ...baseConfig, piModel: 'pi/model', piEffort: 'low', ompModel: '', ompEffort: 'medium' }, store, null);
    assert.equal(agent.model, 'stepfun/step-5-preview');
    assert.equal(agent.effort, 'high');
    agent.setModel('stepfun/step-3.7-flash');
    agent.setEffort('max');
    assert.deepEqual(settings, {
      pi_model: 'pi/model', pi_effort: 'low',
      omp_model: 'stepfun/step-3.7-flash', omp_effort: 'max',
    });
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
      ompModel: 'stepfun/step-5-preview', ompEffort: 'high',
    }, store, null);
    assert.equal(agent.model, 'stepfun/step-5-preview');
    assert.equal(agent.effort, 'high');
  });
});
