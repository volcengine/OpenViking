// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { rolePreset, ROUTER_TOOLS, WORKER_TOOLS } from '../src/dsh-host/presets.mjs';

test('both shared-host roles expose native file writing and editing without broadening other tools', () => {
  for (const [role, tools] of [['router', ROUTER_TOOLS], ['worker', WORKER_TOOLS]]) {
    const preset = rolePreset(role);
    const fs = preset.plugins.find(plugin => plugin.id === 'tool-fs');
    assert.deepEqual(fs.config, { write: true, edit: true });
    for (const tool of ['read', 'write', 'edit']) assert.ok(tools.includes(tool), `${role}: ${tool}`);
    assert.equal(new Set(tools).size, tools.length);
    assert.equal(tools.includes('subagent'), role === 'worker');
    assert.equal(tools.includes('web_search'), role === 'worker');
    assert.equal(preset.plugins.some(plugin => plugin.id === 'tool-subagent'), role === 'worker');
  }
});
