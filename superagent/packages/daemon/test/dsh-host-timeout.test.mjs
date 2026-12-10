// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DshHost } from '../src/dsh-host/manager.mjs';
import { mcpToolTimeoutMs } from '../src/dsh-host/timeout.mjs';

test('the MCP tool budget is the one the other runtimes give the same server', () => {
  // Codex and Pi: max(10, ceil(sendTimeoutMs/1000) + 5) seconds.
  assert.equal(mcpToolTimeoutMs(30_000), 35_000);
  assert.equal(mcpToolTimeoutMs(12_000), 17_000);
  // OpenCode's floor.
  assert.equal(mcpToolTimeoutMs(1_000), 10_000);
  // The daemon's default, when the host plugin was given nothing.
  assert.equal(mcpToolTimeoutMs(undefined), 35_000);
});

test('the host plugin is told the daemon budget', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-host-budget-'));
  const host = new DshHost({ dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [], sendTimeoutMs: 12_000 }, {
    spawnHost() {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      return child;
    },
  });
  await host.prepare();
  t.after(async () => { await host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  host.startHost();
  // The patch carries no authority, only the plugin's own configuration.
  const patch = JSON.parse(fs.readFileSync(path.join(dir, 'dsh', 'host', 'patch.json'), 'utf8'));
  const insert = patch.flatMap(entry => entry.insert ?? []);
  const plugin = insert.find(entry => entry.id === 'ovsa-host');
  assert.equal(plugin.config.sendTimeoutMs, 12_000);
  assert.equal(plugin.config.bindingDir, path.join(dir, 'dsh', 'host', 'sessions'));
});
