// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { parseCommand } from '../src/commands.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';

const snapshot = { runtime: 'pi', model: 'model-a', effort: 'high', work: { working: false, connected: true, queued: 2 } };
const daemon = {
  agentRuntime: { snapshot: async () => snapshot },
  connectors: { isOwner: () => true },
  tasks: null, workerSettings: null,
  runtimesAvailableHere: () => null,
  recordSystemActivity() {},
};
const run = (line, chatType) => PersonalAgentDaemon.prototype.runCommand.call(daemon,
  parseCommand(line), { chatType, chatId: 'oc_group', senderType: 'user' }, null, line);

it('sends the same status card and text in a group and a direct chat', async () => {
  const group = await run('/status', 'group');
  const direct = await run('/status', 'p2p');
  assert.deepEqual(group, direct);
  assert.equal(group.card.schema, '2.0');
  assert.equal(group.card.header.title.content, '空闲');
  assert.match(JSON.stringify(group.card), /model-a/);
});

it('removes /workers from both command menus', async () => {
  for (const chatType of ['group', 'p2p']) {
    assert.equal(parseCommand('/workers').name, null);
    assert.equal((await run('/workers', chatType)).ok, false);
    assert.doesNotMatch((await run('/help', chatType)).text, /\/workers/);
  }
});

it('shows capacity and the effective worker fallback only to the direct-chat owner', async () => {
  const values = new Map();
  const settings = new WorkerSettings({
    store: { getSetting: (key) => values.get(key), setSetting: (key, value) => values.set(key, value) },
    router: () => ({ runtime: 'pi', model: 'model-a', effort: 'high' }),
  });
  settings.setFallback('traex');
  settings.setModel('traex', '备用模型');
  settings.markUnavailable('pi', 'quota exhausted');
  const tasks = { overview: () => ({ live: [{ status: 'queued' }], slots: { used: 2, of: 3, reserved: 1, reservedOf: 1 } }) };
  const query = (chatType, owner, arg = '') => PersonalAgentDaemon.prototype.runCommand.call({ ...daemon,
    tasks, workerSettings: settings, connectors: { isOwner: () => owner } },
  parseCommand(`/worker ${arg}`), { chatType, chatId: 'oc_worker', senderType: 'user' }, null, '/worker');
  const result = await query('p2p', true);
  assert.equal(result.card.header.template, 'orange');
  // Facts are grey chips: a column per fact, a grey label above a bold value.
  const rows = result.card.body.elements.filter(({ tag }) => tag === 'column_set')
    .flatMap(({ columns }) => columns.map((column) => column.elements[0].content))
    .map((content) => content.match(/^<font color='grey'>(.*)<\/font>\n\*\*(.*)\*\*$/s))
    .map(([, label, value]) => ({ label, value }));
  assert.ok(rows.some(({ label, value }) => label === 'Runtime' && value === 'traex'));
  assert.ok(rows.some(({ label, value }) => label === '模型' && value === '备用模型'));
  assert.ok(rows.some(({ label, value }) => label === '槽位' && value === '2/3'));
  for (const refused of [await query('group', true), await query('p2p', false), await query('p2p', true, 'stop')]) {
    assert.equal(refused.ok, false);
    assert.doesNotMatch(refused.text, /备用模型|2\/3/);
  }
  const unscheduled = await run('/worker', 'p2p');
  assert.equal(unscheduled.ok, true);
  assert.equal(unscheduled.text, '这个实例没开后台任务，没有 Worker。');
  assert.equal(unscheduled.card, undefined);
  assert.doesNotMatch(JSON.stringify((await run('/h', 'group')).card), /\/worker|\/primary|会话 ID/);
});
