// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dshPluginCommand } from '../src/dsh-plugin.mjs';
import { settingsFile, readSelection, saveSelection, revision, statusFile } from '../../daemon/src/dsh-host/plugin-settings.mjs';

test('CLI edits independent roles and legacy task snapshots, without secrets or false activation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'dsh'));
  fs.writeFileSync(path.join(dir, 'dsh', 'worker-mcp.json'), JSON.stringify({ mcpServers: { extra: { command: 'example', env: { SECRET: 'secret-value' } } } }));
  const call = async (...args) => { let value; await dshPluginCommand([...args, '--data-dir', dir], { out: x => { value = x; } }); return value; };
  const catalog = await call('list', 'router');
  assert.equal(catalog.find(x => x.id === 'mcp:extra').enabled, false);
  assert.ok(!JSON.stringify(catalog).includes('secret-value'));
  let worker = await call('show', 'worker');
  assert.deepEqual(worker.selected, ['mcp:extra']);
  assert.deepEqual((await call('show', 'router')).selected, []);
  const saved = await call('set', 'worker', 'agent-teams', '--revision', worker.revision);
  assert.equal(saved.saved, true); assert.equal(saved.lastLoad, null); assert.match(saved.activation, /pending/);
  await assert.rejects(call('set', 'router', 'badge', '--revision', worker.revision), /changed/);
  let task = await call('show', 't123');
  assert.deepEqual(task.selected, ['agent-teams']);
  await call('set', 't123', 'worktree', '--revision', task.revision);
  worker = await call('show', 'worker');
  await call('set', 'worker', '--revision', worker.revision);
  assert.deepEqual((await call('show', 't123')).selected, ['worktree']);
  const router = await call('show', 'router');
  await assert.rejects(call('set', 'router', 'unknown', '--revision', router.revision), /Unknown/);
  await call('set', 'router', 'badge', 'mcp:extra', '--revision', router.revision);
  assert.deepEqual((await call('show', 'router')).selected, ['badge', 'mcp:extra']);
  assert.deepEqual((await call('show', 'worker')).selected, []);
  fs.mkdirSync(path.dirname(statusFile(dir, 'router')), { recursive: true });
  fs.writeFileSync(statusFile(dir, 'router'), JSON.stringify({ state: 'failed', plugins: {}, at: 1 }));
  assert.equal((await call('show', 'router')).lastLoad.state, 'failed');
  fs.writeFileSync(`${settingsFile(dir)}.lock`, '');
  await assert.rejects(call('set', 'router', '--revision', (await call('show', 'router')).revision), /EEXIST/);
  assert.deepEqual((await call('show', 'router')).selected, ['badge', 'mcp:extra']);
  await assert.rejects(call('show', '../other'), /Usage/);
  await assert.rejects(call('set', 'router', '--wrong', 'value'), /Expected/);
  await assert.rejects(call('set', 'router'), /revision/);
  fs.writeFileSync(settingsFile(dir), '{"version":1,"scopes":{"router":{"badge":"false"}}}');
  assert.throws(() => readSelection(settingsFile(dir)), /Cannot read/);
});
