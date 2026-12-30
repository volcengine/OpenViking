// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { judgeRuntime, personaSavePlan, watchApplication } from '../console/governance.js';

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
  const change = { action: 'limits', expected: 'r1', routerToolLimit: 12 };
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

test('continuous rule list is contained within the persona pane and does not paginate or clamp text', async () => {
  const read = (file) => readFile(new URL('../console/' + file, import.meta.url), 'utf8');
  const [ui, styles] = await Promise.all([read('governance.js'), read('console.css')]);
  assert.match(ui, /list\.replaceChildren\(\.\.\.rules\.map/);
  assert.doesNotMatch(ui, /rulePageSize|gov-pages/);
  assert.match(styles, /\.gov-rules \{[^}]+overflow-y: auto/);
  assert.doesNotMatch(styles, /\.gov-rule-text \{[^}]+line-clamp/);
});

test('independent judges use the advertised runtimes and never infer support from the Router', () => {
  const router = { runtime: 'codex', available: true };
  assert.equal(judgeRuntime({ router, runtimes: ['pi'] }), 'pi');
  assert.equal(judgeRuntime({ router, runtimes: [] }), undefined);
  assert.equal(judgeRuntime({ router, runtimes: ['pi', 'codex'] }), 'codex');
  assert.equal(judgeRuntime({ router, current: { source: 'copilot' }, runtimes: ['copilot', 'codex'] }), 'copilot');
  assert.equal(judgeRuntime({ router }), 'codex');
});

test('only status checks opt into the small governance view', async () => {
  const urls = [];
  const client = createConsoleClient({ fetch: async url => {
    urls.push(url);
    return Response.json(initial);
  } }).instance('test 1');
  await client.governance();
  await client.governance({ statusOnly: true });
  await client.governance({ statusOnly: false });
  const path = '/api/instances/test%201/governance';
  assert.deepEqual(urls, [path, path + '?view=status', path]);
});

test('a persistent pending section stops after six status reads, even on a full legacy response', async () => {
  const reads = [];
  const saved = { revision: 'r1', sections: { persona: 'pending' } };
  const updates = [];
  await new Promise(resolve => {
    watchApplication({ governance(options) {
      reads.push(options);
      return { ...saved, soulMarkdown: 'legacy', applied: false };
    } }, saved, (_, reason) => {
      updates.push(reason);
      if (reason || reads.length > 6) resolve();
    }, 0);
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(reads, Array(6).fill({ statusOnly: true }));
  assert.deepEqual(updates, ['', '', '', '', '', 'timeout']);
});

test('missing status is unconfirmed, and a saved permission revision is compared only when returned', async () => {
  const saved = { revision: 'r1', permissionsRevision: 'a', sections: { persona: 'pending' } };
  const applied = { revision: 'r1', sections: { persona: 'applied' } };
  const result = state => new Promise(resolve => {
    watchApplication({ governance: async () => state }, saved, (data, reason) => resolve([data, reason]), 0);
  });
  assert.deepEqual(await result({}), [null, undefined]);
  assert.deepEqual(await result({ revision: 'r1' }), [null, undefined]);
  assert.deepEqual(await result(applied), [applied, '']);
  const other = { ...applied, permissionsRevision: 'b' };
  assert.deepEqual(await result(other), [other, 'conflict']);
});
