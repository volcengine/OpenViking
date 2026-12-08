// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginCards, PLUGIN_CARD } from '../src/plugin-card.mjs';
import { settingsFile, readSelection, workerPluginCatalog } from '../src/dsh-host/plugin-settings.mjs';
import { parseCommand, executeCommand } from '../src/commands.mjs';
const event = { source: 'lark', chatType: 'p2p', chatId: 'chat', senderType: 'user', senderId: 'owner' };
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-card-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const controller = new PluginCards({ config: { dataDir }, settings: { preferred: () => 'dsh' },
    tasks: { get: id => id === 't1' ? { runtime: 'dsh' } : null }, connectors: { isOwner: ev => ev.senderId === 'owner' }, inventory: async () => [{ module: 'host-only', enabled: true, phase: 'active' }] });
  return { controller, dataDir, file: settingsFile(dataDir) };
}
async function open(controller, arg = '') {
  const result = await controller.open({ arg }, event);
  const form = result.card.body.elements.find(x => x.tag === 'form');
  const value = form.elements.find(x => x.name === 'confirm').behaviors[0].value;
  const fields = Object.fromEntries(form.elements.filter(x => x.tag === 'select_static').map(x => [x.name, x.initial_option]));
  return { result, value, fields };
}
const submit = (controller, value, form, extra = {}) => controller.apply({ ...event, ...extra, data: { interaction: { value, form } } });
test('plugin card stages all choices, confirms once, and keeps task overrides separate', async t => {
  const { controller, file, dataDir } = fixture(t);
  const first = await open(controller);
  assert.equal(fs.existsSync(file), false);
  const catalog = workerPluginCatalog(dataDir);
  first.fields[`plugin_${catalog.findIndex(x => x.id === 'agent-teams')}`] = 'true';
  assert.match(JSON.stringify(submit(controller, first.value, first.fields)), /已保存/);
  assert.equal(readSelection(file).scopes.defaults['agent-teams'], true);
  assert.match(JSON.stringify(submit(controller, first.value, first.fields)), /过期/);
  const second = await open(controller, 't1');
  second.fields[`plugin_${catalog.findIndex(x => x.id === 'ralph')}`] = 'true';
  submit(controller, second.value, second.fields);
  assert.equal(readSelection(file).scopes.t1['ralph'], true);
  assert.equal(readSelection(file).scopes.defaults['ralph'], false);
});
test('reject unauthorized, forwarded, incomplete, stale submissions', async t => {
  const { controller, file, dataDir } = fixture(t);
  assert.equal((await controller.open({}, { ...event, senderId: 'other' })).ok, false);
  const a = await open(controller), b = await open(controller);
  assert.equal(submit(controller, a.value, a.fields, { senderId: 'other' }), null);
  assert.match(JSON.stringify(submit(controller, a.value, a.fields, { chatId: 'other' })), /过期/);
  submit(controller, a.value, a.fields);
  assert.match(JSON.stringify(submit(controller, b.value, b.fields)), /设置已变化/);
  const c = await open(controller);
  assert.match(JSON.stringify(submit(controller, c.value, {})), /不完整/);
  const e = await open(controller);
  assert.match(JSON.stringify(submit(controller, { ...e.value, [PLUGIN_CARD]: 'cancel' }, e.fields)), /取消/);
});
test('/plugin routes to Core and group guard runs before handler', async () => {
  assert.deepEqual(parseCommand('/plugin t1'), { name: 'plugin', arg: 't1' });
  let calls = 0;
  const plugin = () => { calls++; return { ok: true }; };
  await executeCommand(parseCommand('/plugin'), null, { plugin, publicView: true });
  assert.equal(calls, 0);
  await executeCommand(parseCommand('/plugin'), null, { plugin });
  assert.equal(calls, 1);
});

test('expiry and runtime changes cannot apply a saved card', async t => {
  const { controller, file } = fixture(t);
  let now = 1000;
  controller.now = () => now;
  const first = await open(controller);
  now += 600001;
  assert.match(JSON.stringify(submit(controller, first.value, first.fields)), /过期/);
  assert.equal(fs.existsSync(file), false);
  const second = await open(controller);
  controller.settings.preferred = () => 'codex';
  assert.match(JSON.stringify(submit(controller, second.value, second.fields)), /Worker 设为 DSH/);
  assert.equal(fs.existsSync(file), false);
});
