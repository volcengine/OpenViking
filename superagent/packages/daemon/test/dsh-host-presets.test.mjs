// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { rolePreset, ROUTER_TOOLS, WORKER_TOOLS } from '../src/dsh-host/presets.mjs';

test('router disables native file writing and editing while worker retains them', () => {
  for (const [role, tools] of [['router', ROUTER_TOOLS], ['worker', WORKER_TOOLS]]) {
    const preset = rolePreset(role);
    const fs = preset.plugins.find(plugin => plugin.id === 'tool-fs');
    assert.deepEqual(fs.config, { write: role === 'worker', edit: role === 'worker' });
    assert.ok(tools.includes('read'));
    for (const tool of ['write', 'edit']) assert.equal(tools.includes(tool), role === 'worker', `${role}: ${tool}`);
    assert.equal(new Set(tools).size, tools.length);
    for (const tool of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'wait_agent'])
      assert.equal(tools.includes(tool), role === 'worker');
    assert.equal(preset.plugins.some(plugin => plugin.id === 'tool-agent-team'), role === 'worker');
    assert.equal(tools.includes('subagent'), role === 'worker');
    assert.equal(tools.includes('web_search'), role === 'worker');
    assert.equal(preset.plugins.some(plugin => plugin.id === 'tool-subagent'), role === 'worker');
  }
});
