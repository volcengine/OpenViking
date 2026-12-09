// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { rolePreset, ROUTER_TOOLS, WORKER_TOOLS } from '../src/dsh-host/presets.mjs';

test('router and worker retain native writing and editing with separate orchestration', () => {
  for (const [role, tools] of [['router', ROUTER_TOOLS], ['worker', WORKER_TOOLS]]) {
    const preset = rolePreset(role);
    const fs = preset.plugins.find(plugin => plugin.id === 'tool-fs');
    assert.deepEqual(fs.config, { write: true, edit: true });
    assert.ok(tools.includes('read'));
    for (const tool of ['write', 'edit']) assert.equal(tools.includes(tool), true, `${role}: ${tool}`);
    assert.equal(new Set(tools).size, tools.length);
    assert.equal(tools.includes('subagent'), role === 'worker');
    assert.equal(tools.includes('web_search'), role === 'worker');
    assert.equal(preset.plugins.some(plugin => plugin.id === 'tool-subagent'), role === 'worker');
  }
});


test('only constrained router composes the deadline executor; preset identity remains stable', () => {
  const shell = preset => preset.plugins.find(p => p.id === 'shell').config[0];
  const constrained = rolePreset('router');
  const unrestricted = rolePreset('router', {constrained:false});
  assert.equal(constrained.id, unrestricted.id);
  assert.match(shell(constrained).name, /router-shell.mjs$/);
  // A file URL keeps the Windows drive letter from reading as a URL scheme.
  assert.match(shell(constrained).name, /^file:\/\//);
  assert.equal(shell(constrained).config.maxTimeoutMs, 30000);
  assert.doesNotMatch(shell(unrestricted).name, /router-shell/);
  assert.doesNotMatch(shell(rolePreset('worker')).name, /router-shell/);
});
