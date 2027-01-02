// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { groupChoices } from '../console/group-policy.js';

test('only joined Feishu groups are candidates and unavailable saved IDs survive a partial directory', () => {
  const saved = ['oc_old', 'oc_one'].map(chatId => ({ connectorInstance: 'lark', tenantKey: 'one', chatId }));
  const rows = groupChoices([
    { id: 'oc_one', name: 'Operations' },
    { id: 'oc_one', name: 'duplicate id' },
    { id: 'oc_two', name: 'Operations' },
    { id: 'oc_out', name: 'External', external: true },
    { id: 'oc_p2p', type: 'p2p' }, { id: 'oc_wechat', source: 'weixin' },
    { id: 'invalid' }, { id: ['oc_malformed'] }, null,
  ], saved, [{ ...saved[1], external: false }]);
  assert.deepEqual(rows.map(row => row.id), ['oc_one', 'oc_two', 'oc_out', 'oc_old']);
  assert.ok(rows[0].disambiguate && rows[1].disambiguate);
  assert.ok(rows[2].external);
  assert.ok(rows[3].missing);
  assert.deepEqual(groupChoices([], saved).map(row => row.id), saved.map(g => g.chatId));
  assert.deepEqual(groupChoices([], []), []);
});

test('the picker distinguishes identical IDs and names by connector and tenant, retaining missing triples and ignoring bare IDs', () => {
  const group = { connectorInstance: 'lark', tenantKey: 'a', chatId: 'oc_team' };
  const other = { ...group, tenantKey: 'b' };
  const missing = { ...group, connectorInstance: 'other' };
  const rows = groupChoices([{ id: group.chatId, name: 'Operations' }], [group.chatId, missing], [
    { ...group, external: false }, { ...other, external: true },
  ]);
  assert.deepEqual(rows.map(row => row.group), [group, other, missing]);
  assert.equal(rows[2].name, ''); // Never copy the display name across scopes.
  assert.equal(rows[0].external, false);
  assert.ok(rows[1].external && rows[2].missing);
  assert.ok(groupChoices([{ id: group.chatId }], [])[0].unknown);
});

test('unverified or malformed directory scopes cannot authorize a selection', () => {
  const item = { id: 'oc_team', name: 'Team' };
  const group = { connectorInstance: 'lark', tenantKey: 'tenant', chatId: item.id, external: false };
  for (const bad of [null, { ...group, tenantKey: '-' }, { ...group, tenantKey: ' ' },
    { ...group, external: 'false' }, { ...group, connectorInstance: '' }]) {
    assert.ok(groupChoices([item], [], [bad])[0].unknown);
  }
});

test('the group policy client uses instance-scoped reads, permissions and directory checks', async () => {
  const calls = [];
  const client = createConsoleClient({ fetch: async (url, init) => {
    calls.push([url, init.method ?? 'GET', init.body && JSON.parse(init.body)]);
    return Response.json({ sections: { permissions: 'disabled' }, permissionsRevision: 'p1' });
  } }).instance('sample 2');
  const { permissionsRevision } = await client.groupPolicy();
  const scopes = { action: 'group_scopes', chatIds: ['oc_test'] };
  const save = { action: 'permissions', expected: permissionsRevision, permissionsEnabled: true,
    internalAccess: 'delegate', whitelist: [{ connectorInstance: 'lark', tenantKey: 'one', chatId: 'oc_test' }] };
  await client.saveGroupPolicy(scopes);
  await client.saveGroupPolicy(save);
  const path = '/api/instances/sample%202/channels/lark/group-policy';
  assert.deepEqual(calls, [[path, 'GET', undefined], [path, 'POST', scopes], [path, 'POST', save]]);
});
