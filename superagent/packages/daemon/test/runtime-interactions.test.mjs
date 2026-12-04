// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { PiAgent } from '../src/pi.mjs';
import { PI_MCP_STATUS } from '../src/pi-runtime.mjs';

function fixture(Runtime) {
  const writes = [];
  const logs = [];
  const activities = [];
  const agent = Object.create(Runtime.prototype);
  Object.assign(agent, {
    pending: new Map(), pendingRpc: new Map(), logPrefix: 'test', activitySeq: 0,
    logger: { warn: (event, fields) => logs.push({ event, ...fields }) },
    store: { recordActivity: (row) => activities.push(row) },
    child: { stdin: { writable: true, write: (line) => writes.push(JSON.parse(line)) } },
  });
  return { agent, writes, logs, activities, feed: (message) => agent._handleLine(JSON.stringify(message)) };
}

test('Pi cancels every dialog without waiting for acknowledgement and leaves notifications alone', () => {
  const { agent, writes, logs, activities, feed } = fixture(PiAgent);
  for (const method of ['confirm', 'select', 'input', 'editor']) {
    feed({ type: 'extension_ui_request', id: `dialog-${method}`, method, title: 'secret prompt' });
    assert.deepEqual(writes.at(-1), { id: `dialog-${method}`, type: 'extension_ui_response', cancelled: true });
  }
  assert.equal(agent.pendingRpc.size, 0);
  let ready = false;
  agent.onMcpStartup = (value) => { ready = value; };
  feed({ type: 'extension_ui_request', method: 'notify', message: `${PI_MCP_STATUS}:ready` });
  feed({ type: 'extension_ui_request', method: 'setStatus', id: 'status' });
  assert.equal(ready, true);
  assert.equal(writes.length, 4);
  assert.equal(logs.length, 4);
  assert.equal(activities.length, 4);
  assert.ok(activities.every(({ kind }) => kind === 'agent.interaction_declined'));
  assert.doesNotMatch(JSON.stringify([logs, activities]), /secret prompt/);
});
