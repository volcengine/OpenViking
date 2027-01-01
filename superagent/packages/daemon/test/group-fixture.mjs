// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupPolicy } from '../src/group-policy.mjs';
import { Store } from '../src/store.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const logger = { debug() {}, warn() {}, info() {}, error() {}, child() { return this; } };
const group = 'oc_internal0123456';
const scope = { connectorInstance: 'lark', tenantKey: 'tenant', chatId: group };
const saved = { permissionsEnabled: true, internalAccess: 'delegate', whitelist: [scope] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-test-'));
  const dataDir = path.join(root, 'data', 'primary');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { dataDir, instanceId: 'primary', agentName: '旧名称', soulUri: 'viking://~/memories/soul.md',
    soulText: '旧正文', workerSlots: 3, workerReservedSlots: 1, workspace: root, tempDir: dataDir,
    channel: 'lark', maxReplyChars: 2000, scheduler: 'workers' };
  const store = new Store(path.join(root, 'temp.sqlite3'), logger);
  store.initializeCognition('codex', 'runtime');
  const connectors = fakeConnectors({ owners: { lark: { id: 'ou_owner0123456', target: { user_id: 'ou_owner0123456' } } } });
  const actions = new ActionService({ config, logger, connectors, store });
  const host = { config, store, connectors, actions, logger };
  const ctl = new GroupPolicy(host);
  ctl.prime();
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const save = async (change = {}) => {
    const result = await ctl.handle({ ...saved, action: 'permissions', expected: ctl.view().permissionsRevision, ...change });
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const inbound = (id, opts = {}) => store.ingest(chatEvent({ chatId: group, chatType: 'group', external: false,
    messageId: 'om_case01234567' + id, ...opts })).inbound;
  const call = (name, input) => actions.call(name, input, { authority: 'runtime' });
  return { host, ctl, save, inbound, call };
}

export { fixture, group, scope, saved };
