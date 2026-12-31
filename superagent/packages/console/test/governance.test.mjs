// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { editRules, judgeRuntime, personaSavePlan, replyDraft, watchApplication } from '../console/governance.js';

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

const form = { displayName: 'A', role: 'role', styleTags: ['clear'] };

test('paste adds each nonblank line in order, or replaces just the selected rule', () => {
  const original = Object.freeze(Array.from({ length: 15 }, (_, i) => 'rule ' + (i + 1)));
  const batch = ' first \r\n\t\r\n second \r  third\nfirst\n';
  const lines = ['first', 'second', 'third', 'first'];
  assert.deepEqual(editRules(original, 15, batch, form).rules, [...original, ...lines]);
  assert.deepEqual(editRules(original, 4, batch, form).rules, [...original.slice(0, 4), ...lines, ...original.slice(5)]);
  assert.deepEqual(editRules(original, 0, ' - keep numbering ', form).rules, ['- keep numbering', ...original.slice(1)]);
});

test('the per-rule length limit never truncates a paste or accepts a partial batch', () => {
  const full = 'a'.repeat(4096);
  assert.deepEqual(editRules([], 0, full + '\n' + full, form).rules, [full, full]);
  for (const text of [' \n\t', 'one\n\0two', 'one\n\n' + full + 'x', '😀'.repeat(2049)]) {
    const result = editRules(['original'], 0, text, form);
    assert.ok(result.error);
    assert.equal(result.rules, undefined);
  }
});

test('reply drafts show plain text, omit empty groups and keep the other drafts across edits', () => {
  const draft = replyDraft();
  assert.deepEqual(draft.values, ['', '', '']);
  assert.equal(draft.format(draft.values), '');
  draft.values[2] = 'Share verified results.';
  draft.values[0] = '简短回复。\n有疑问先问。';
  const initial = '### 私聊\n- 简短回复。\n- 有疑问先问。\n\n### 通用原则\n- Share verified results.';
  assert.equal(draft.format(draft.values), initial);
  assert.deepEqual(replyDraft(initial).values, draft.values);
  draft.values[1] = 'Only when addressed.';
  const all = replyDraft(draft.format(draft.values));
  assert.deepEqual(all.values, draft.values);
  all.values[1] = '';
  assert.equal(all.format(all.values), initial);
  all.values.fill('');
  assert.equal(all.format(all.values), '');
});

test('untouched guidelines round-trip exactly and custom sections stay in the source editor', () => {
  const original = '### Group chats\nAsk first.  \n\n### 私聊\n- 一条\n- 二条';
  const draft = replyDraft(original);
  assert.deepEqual(draft.values, ['一条\n二条', 'Ask first.  ', '']);
  assert.equal(draft.format(draft.values), original);
  draft.values[0] = '三条';
  assert.equal(draft.format(draft.values), '### Group chats\nAsk first.  \n\n### 私聊\n- 三条');
  const plain = replyDraft('Keep / this.\n\nAnother paragraph.');
  assert.deepEqual(plain.values, ['', '', 'Keep / this.\n\nAnother paragraph.']);
  assert.equal(plain.format(plain.values), plain.values[2]);
  assert.equal(plain.format(['Ask first.', '', plain.values[2]]),
    '### 私聊\n- Ask first.\n\n### 通用原则\nKeep / this.\n\nAnother paragraph.');
  for (const value of ['### 私聊\nA\n\n### 私聊\nB', '### 群聊\nA\n### 私聊\nB',
    '### Other\nA', 'Intro\n\n### 私聊\nB', '### 私聊\n- A\n  - nested', '### 私聊\n- ']) {
    assert.equal(replyDraft(value), null);
  }
});

test('plain text cannot inject a heading and the total byte limit includes all groups', () => {
  const draft = replyDraft();
  draft.values[0] = '## Title\n\n### 群聊\nPlain text';
  draft.values[1] = '短句';
  assert.deepEqual(replyDraft(draft.format(draft.values)).values, draft.values);
  draft.values[2] = '界'.repeat(16384);
  assert.ok(editRules([], 0, 'One', { ...form, replyGuidance: draft.format(draft.values) }).error);
});

test('check the complete form in UTF-8 including headings and existing rules at the 48 KiB boundary', () => {
  const rules = Array(4).fill('界'.repeat(4000));
  const doc = '# A\n\n## 角色定位\nrole\n\n## 表达风格\nclear\n\n## 常驻行为约束 (Standing Rules)\n'
    + rules.map(line => '- ' + line + '\n').join('') + '- \n';
  const last = 'a'.repeat(48 * 1024 - Buffer.byteLength(doc));
  assert.deepEqual(editRules(rules, 4, last, form).rules, [...rules, last]);
  assert.ok(editRules(rules, 4, last + 'x', form).error);
  const replyGuidance = '### 私聊\n直接答复。\n\n### Group chats\nAsk first.';
  const shorter = last.slice(Buffer.byteLength('\n\n## 回复与沟通策略\n\n' + replyGuidance));
  assert.deepEqual(editRules(rules, 4, shorter, { ...form, replyGuidance }).rules, [...rules, shorter]);
  assert.ok(editRules(rules, 4, shorter + 'x', { ...form, replyGuidance }).error);
});

const initial = { revision: 'r1', sections: { persona: 'pending' }, applied: false, status: 'pending' };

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
  const applied = { ...initial, sections: { persona: 'applied' }, status: 'applied', applied: true };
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
  assert.equal(judgeRuntime({ router }), undefined);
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

test('incomplete status is unconfirmed and a source change alone is not an edit', async () => {
  const applied = { revision: 'r1', sections: { persona: 'applied' }, status: 'applied' };
  for (const partial of [{}, { revision: 'r1' }, { revision: 'r1', sections: {} }]) {
    assert.deepEqual(await observe(() => partial), [[null, undefined]]);
  }
  const otherSource = { ...applied, source: 'openviking' };
  assert.deepEqual(await observe(() => otherSource), [[otherSource, '']]);
});
