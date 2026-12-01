// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { parseCommand } from '../src/commands.mjs';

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
  assert.equal(group.card.header.title.content, '状态');
  assert.match(JSON.stringify(group.card), /model-a/);
});

it('removes /workers from both command menus', async () => {
  for (const chatType of ['group', 'p2p']) {
    assert.equal(parseCommand('/workers').name, null);
    assert.equal((await run('/workers', chatType)).ok, false);
    assert.doesNotMatch((await run('/help', chatType)).text, /\/workers/);
  }
});
