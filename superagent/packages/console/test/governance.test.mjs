// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { groupChoices, personaSavePlan, watchApplication } from '../console/governance.js';

test('persona editor is a settings tab with a memory shortcut on writable local sources', async () => {
  const read = (file) => readFile(new URL('../console/' + file, import.meta.url), 'utf8');
  const [html, shell] = await Promise.all([read('index.html'), read('console.js')]);
  const nav = html.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)[1];
  const instance = nav.split('data-nav-group="instance"')[1];
  const pages = [...instance.matchAll(/data-page="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(pages.includes('settings') && !pages.includes('governance'));
  assert.match(shell, /tab\('#\/settings\/persona', t\("人设与群聊"\)/);
  assert.match(shell, /href: '#\/settings\/persona' }, t\("编辑人设"\)/);
  assert.match(shell, /state\.path\[0\] === 'persona' && !sourceState\.id && apiKey\(\)/);
  assert.doesNotMatch(shell.match(/const REMOTE_PAGES = new Set\([^)]+\)/)[0], /governance/);
});

test('viewing the other persona tab preserves the saved format for unrelated edits', () => {
  for (const savedMode of ['form', 'markdown']) {
    for (const view of ['form', 'markdown']) {
      assert.deepEqual(personaSavePlan(savedMode, view, { formChanged: false, sourceChanged: false }),
        { mode: savedMode, discardForm: false, replaceSource: false });
    }
  }
});

test('real persona edits keep the overwrite and discard protections in both directions', () => {
  const form = { formChanged: true, sourceChanged: false };
  const raw = { formChanged: false, sourceChanged: true };
  const both = { formChanged: true, sourceChanged: true };
  assert.deepEqual(personaSavePlan('form', 'form', form), { mode: 'form', discardForm: false, replaceSource: false });
  assert.deepEqual(personaSavePlan('form', 'markdown', raw), { mode: 'markdown', discardForm: false, replaceSource: false });
  assert.equal(personaSavePlan('markdown', 'form', form).replaceSource, true);
  assert.equal(personaSavePlan('form', 'form', raw).replaceSource, true);
  assert.equal(personaSavePlan('form', 'markdown', form).discardForm, true);
  assert.equal(personaSavePlan('markdown', 'markdown', both).discardForm, true);
  assert.equal(personaSavePlan('form', 'form', both).replaceSource, true);
});

const initial = { revision: 'r1', applied: false, status: 'pending' };

test('instance governance reads and writes the same configuration with the original revision', async () => {
  const change = {
    expected: 'r1', mode: 'markdown', displayName: 'Example', soulMarkdown: '# Example\n',
    role: '', styleTags: [], standingRules: [], proactivity: 'proactive', preferReactionAck: false,
    hideIntermediateToolNoise: true, internalAccess: 'delegate', whitelist: ['oc_example'],
    workerSlots: 4, reservedSlots: 0, routerToolLimit: 12,
  };
  const calls = [];
  const client = createConsoleClient({ fetch: async (url, options) => {
    calls.push([url, options.method ?? 'GET', options.body && JSON.parse(options.body)]);
    if (calls.length === 3) return Response.json({ error: 'router_settings_changed' }, { status: 409 });
    return Response.json(initial);
  } }).instance('test 1');
  const path = '/api/instances/test%201/governance';
  assert.deepEqual(await client.governance(), initial);
  assert.deepEqual(await client.saveGovernance(change), initial);
  assert.deepEqual(calls, [[path, 'GET', undefined], [path, 'POST', change]]);
  await assert.rejects(client.saveGovernance(change), { status: 409, code: 'router_settings_changed' });
});

function observe(read) {
  const updates = [];
  return new Promise((resolve) => {
    watchApplication({ governance: read }, initial, (state, reason) => {
      updates.push([state, reason]);
      if (reason || !state || state.status !== 'pending') resolve(updates);
    }, 0);
  });
}

test('only acknowledges the saved revision and stops checking on conflicts or failed reads', async () => {
  const applied = { ...initial, status: 'applied', applied: true };
  const sequence = [initial, applied];
  assert.deepEqual(await observe(() => sequence.shift()), [[initial, ''], [applied, '']]);
  const other = { ...applied, revision: 'r2' };
  assert.deepEqual(await observe(() => other), [[other, 'conflict']]);
  assert.deepEqual(await observe(() => { throw new Error('offline'); }), [[null, undefined]]);
});

test('a pending save times out without claiming success', async () => {
  const updates = await observe(() => initial);
  assert.equal(updates.length, 6);
  assert.deepEqual(updates.at(-1), [initial, 'timeout']);
});

test('closing or reloading the editor invalidates in-flight status reads', async () => {
  const started = Promise.withResolvers();
  const request = Promise.withResolvers();
  const updates = [];
  const stop = watchApplication({ governance() { started.resolve(); return request.promise; } },
    initial, (value) => updates.push(value), 0);
  await started.promise;
  stop();
  request.resolve({ ...initial, applied: true, status: 'applied' });
  await request.promise;
  assert.deepEqual(updates, []);
});

test('only joined Feishu groups are candidates and unavailable saved IDs survive a partial directory', () => {
  const saved = new Set(['oc_old', 'oc_one']);
  const rows = groupChoices([
    { id: 'oc_one', name: 'Operations' },
    { id: 'oc_one', name: 'duplicate id' },
    { id: 'oc_two', name: 'Operations' },
    { id: 'oc_out', name: 'External', external: true },
    { id: 'oc_p2p', type: 'p2p' }, { id: 'oc_wechat', source: 'weixin' },
    { id: 'invalid' }, { id: ['oc_malformed'] }, null,
  ], saved);
  assert.deepEqual(rows.map(row => row.id), ['oc_one', 'oc_two', 'oc_out', 'oc_old']);
  assert.ok(rows[0].disambiguate && rows[1].disambiguate);
  assert.ok(rows[2].external);
  assert.ok(rows[3].missing);
  assert.deepEqual(groupChoices([], saved).map(row => row.id), [...saved]);
  assert.deepEqual(groupChoices([], []), []);
});

test('the picker distinguishes identical IDs and names by connector and tenant, retaining pending and missing entries', () => {
  const group = { connectorInstance: 'lark', tenantKey: 'a', chatId: 'oc_team' };
  const other = { ...group, tenantKey: 'b' };
  const missing = { ...group, connectorInstance: 'other' };
  const rows = groupChoices([{ id: group.chatId, name: 'Operations' }], [group.chatId, missing], [
    { ...group, external: false }, { ...other, external: true },
  ]);
  assert.deepEqual(rows.map(row => row.group), [group, other, group.chatId, missing]);
  assert.equal(rows[0].external, false);
  assert.ok(rows[1].external && rows[2].pending && rows[3].missing);
  assert.ok(groupChoices([{ id: group.chatId }], [])[0].unknown);
});

test('continuous rule list is contained within the persona pane and does not paginate or clamp text', async () => {
  const read = (file) => readFile(new URL('../console/' + file, import.meta.url), 'utf8');
  const [ui, styles] = await Promise.all([read('governance.js'), read('console.css')]);
  assert.match(ui, /list\.replaceChildren\(\.\.\.rules\.map/);
  assert.doesNotMatch(ui, /rulePageSize|gov-pages/);
  assert.match(styles, /\.gov-rules \{[^}]+overflow-y: auto/);
  assert.doesNotMatch(styles, /\.gov-rule-text \{[^}]+line-clamp/);
});
