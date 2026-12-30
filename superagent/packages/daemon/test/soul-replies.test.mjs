// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rolePresetText } from '../src/conversation-policy.mjs';
import { ListenFile } from '../src/listen-config.mjs';
import { formSoul, Governance } from '../src/governance.mjs';
import { readReplySoul, sentences, syncReplySoul, withoutReplySection } from '../src/soul-replies.mjs';

const persona = {
  displayName: 'Example', role: 'Review documents', styleTags: ['Short'],
  standingRules: Array.from({ length: 15 }, (_, i) => 'Rule ' + (i + 1)),
};
const read = file => fs.readFileSync(file, 'utf8');
const flags = bits => ({ preferReactionAck: !!(bits & 1), preferOnIt: !!(bits & 2), avoidRoutineAck: !!(bits & 4) });
const choices = bits => ({ direct: flags(bits), group: flags(bits >> 3) });
const original = formSoul(persona);
const active = syncReplySoul(original, choices(63));

function fixture(t, text = original) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-policy-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'SOUL.md');
  fs.writeFileSync(file, text);
  const config = { dataDir, instanceId: 'example', agentName: persona.displayName, soulUri: file, soulText: text };
  const host = { config, logger: { warn() {} }, reloadSoulWhenIdle: () => ctl.load(config),
    listenFile: new ListenFile({ file: path.join(dataDir, 'listen.json') }) };
  const ctl = new Governance(host);
  const save = body => ctl.handle({ expected: ctl.view().revision, ...body });
  const set = (bits, language) => save({ action: 'replyPreferences', replyPreferences: choices(bits), language });
  return { ctl, config, host, save, set, file };
}

for (const language of ['zh-CN', 'en-US']) {
  test('all six settings round-trip through the active document, form and restart in ' + language, async t => {
    const { ctl, config, file, host, save, set } = fixture(t);
    const stale = ctl.view().revision;
    const heading = language === 'zh-CN' ? '## 回复与沟通策略' : '## Reply and communication preferences';
    for (let bits = 0; bits < 64; bits++) {
      assert.equal((await set(bits, bits === 0 ? language : undefined)).status, 200);
      await ctl.pending;
      const { body } = await ctl.handle();
      assert.equal(body.sections.replyPreferences, 'applied');
      assert.deepEqual(body.replyPreferences, choices(bits));
      assert(!Object.hasOwn(body, 'preferReactionAck'));
      assert.equal(config.soulText, read(file));
      assert.ok(config.soulText.includes(heading));
      assert.equal(withoutReplySection(config.soulText), original);
      assert.deepEqual(readReplySoul(config.soulText).replyPreferences, choices(bits));
    }
    assert.deepEqual(fs.readdirSync(config.dataDir), ['SOUL.md']);
    assert.equal((await save({ expected: stale, action: 'replyPreferences', replyPreferences: choices(0) })).status, 409);
    const soulMarkdown = syncReplySoul(config.soulText, choices(21));
    const result = await save({ action: 'persona', mode: 'markdown', displayName: persona.displayName, soulMarkdown });
    assert.equal(result.status, 200);
    await ctl.pending;
    assert.deepEqual(ctl.view().replyPreferences, choices(21));
    assert.equal((await save({ action: 'persona', mode: 'form', ...persona, role: 'Updated' })).status, 200);
    await ctl.pending;
    const fresh = new Governance({ ...host, config: { ...config, soulText: read(file) } });
    assert.deepEqual(fresh.view().replyPreferences, choices(21));
    assert.equal(fresh.view().soulMarkdown, soulMarkdown.replace(persona.role, 'Updated'));
    assert.deepEqual(fresh.view().standingRules, persona.standingRules);
    assert.equal((await save({ action: 'behavior', proactivity: 'proactive', hideIntermediateToolNoise: true })).status, 200);
    assert.deepEqual(ctl.view().replyPreferences, choices(21));
  });
}

test('read external edits without activating them and preserve custom fields and principles', async t => {
  const { ctl, config, file, set, save } = fixture(t, active);
  const text = active.replace(sentences.preferOnIt[0], 'Use my own wording.').replace('### 通用原则', '### 通用原则\n- Custom.');
  fs.writeFileSync(file, text);
  assert.equal((await set(0)).status, 409);
  const { body } = await ctl.handle();
  assert.equal(body.sections.persona, 'external');
  assert.equal(config.soulText, active);
  assert.deepEqual(body.replyPolicy, { mode: 'custom', customFields: ['direct.preferOnIt'], writable: true });
  assert.deepEqual(await set(0), { status: 409, body: { error: 'reply_policy_custom' } });
  assert.equal((await save({ action: 'persona', mode: 'form', ...persona })).status, 409);
  assert.equal(read(file), text);
  assert.equal((await set(47)).status, 200);
  await ctl.pending;
  assert.equal(config.soulText, text.replace(sentences.preferOnIt[0], sentences.preferOnIt[1]));
  assert.equal(read(file), config.soulText);
});

test('preserve line endings and ignore ambiguous or hidden fields', () => {
  const crlf = active.replaceAll('\n', '\r\n');
  assert.equal(syncReplySoul(syncReplySoul(crlf, choices(0)), choices(63)), crlf);
  for (const [open, close] of [['~~~', '~~~'], ['<!--', '-->']]) {
    const hidden = active.replace('### 私聊', open + '\n### 私聊').replace('### 群聊', '### Example\n' + close + '\n### 群聊');
    for (const text of [hidden, active + '\n' + active]) {
      assert.equal(readReplySoul(text).replyPolicy.writable, false);
      assert.throws(() => syncReplySoul(text, choices(0)), /reply_policy_custom/);
    }
    const sample = open + '\nExample\n' + active + '\n' + close + '\n';
    assert.equal(syncReplySoul(sample + active, choices(0)), sample + syncReplySoul(active, choices(0)));
  }
});

test('reject incomplete or extra settings without touching the document', async t => {
  const { save, file } = fixture(t);
  for (const change of [{}, { direct: flags(1) }, { ...choices(0), extra: true },
    { ...choices(1), group: { ...flags(1), preferOnIt: 1 } }]) {
    assert.equal((await save({ action: 'replyPreferences', replyPreferences: change })).status, 400);
    assert.equal(read(file), original);
  }
});

test('do not overwrite a concurrent edit while staging the reply section', async t => {
  const { file, set } = fixture(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    write(path, ...args);
    if (path.startsWith(file + '.') && path.endsWith('.tmp')) write(file, 'external');
  });
  assert.equal((await set(0)).status, 409);
  assert.equal(read(file), 'external');
});

test('a seeded Soul gets one policy even when English instructions contain Chinese examples', async t => {
  const seed = rolePresetText('colleague');
  const start = seed.indexOf('### Acknowledging new work');
  const end = seed.indexOf('### Showing work in progress');
  assert(start > 0 && end > start);
  const untouched = seed.slice(0, start) + seed.slice(end);
  for (const language of [undefined, 'zh-CN']) {
    const { ctl, config, file, set } = fixture(t, seed);
    assert.equal((await ctl.handle()).body.replyPolicy.mode, 'missing');
    assert.equal(read(file), seed);
    assert.equal((await set(0, language)).status, 200);
    await ctl.pending;
    const heading = language ? '## 回复与沟通策略' : '## Reply and communication preferences';
    assert.ok(config.soulText.startsWith(untouched));
    assert.ok(config.soulText.includes(heading));
    assert.doesNotMatch(config.soulText, /### Acknowledging new work/);
    assert.deepEqual(ctl.view().replyPreferences, choices(0));
    assert.equal((await set(63)).status, 200);
    await ctl.pending;
    assert.equal(config.soulText.split(heading).length, 2);
    assert.deepEqual(ctl.view().replyPreferences, choices(63));
  }
});

test('protect edited acknowledgement instructions and older desktop policies', async t => {
  const seed = rolePresetText('colleague');
  for (const text of [seed.replace('### Acknowledging new work', '### Acknowledging new work\n\nMy rule.'),
    '## 群聊与降噪策略\n- 我的规则\n', '## Group & Noise Policy\n- My rule\n']) {
    const { ctl, file, set } = fixture(t, text);
    assert.equal(ctl.view().replyPolicy.writable, false);
    assert.equal((await set(0)).status, 409);
    assert.equal(read(file), text);
  }
});

test('external reply edits are not queued until explicitly loaded', async t => {
  const { ctl, file, config, host, save } = fixture(t, active);
  const edited = syncReplySoul(active, choices(0));
  fs.writeFileSync(file, edited);
  const { body } = await ctl.handle();
  assert.equal(body.sections.persona, 'external');
  assert.equal(body.sections.replyPreferences, 'external');
  assert.equal(config.soulText, active);
  const gate = Promise.withResolvers();
  host.reloadSoulWhenIdle = async () => { await gate.promise; await ctl.load(config); };
  const response = await save({ action: 'persona', mode: 'markdown', displayName: persona.displayName, soulMarkdown: edited });
  assert.equal(response.body.sections.replyPreferences, 'pending');
  gate.resolve();
  await ctl.pending;
  assert.equal(ctl.view().sections.replyPreferences, 'applied');
  assert.equal(config.soulText, edited);
});

test('repair a duplicate from a previous save without rewriting QA identity, examples or other rules', () => {
  const seed = rolePresetText('qa');
  const body = seed.slice(0, seed.indexOf('### Acknowledging new work'))
    + seed.slice(seed.indexOf('### Showing work in progress'));
  const duplicate = (seed + '\n' + syncReplySoul('', choices(63), undefined, 'zh-CN')).replaceAll('\n', '\r\n');
  const partial = duplicate.replace(sentences.preferOnIt[0], 'Custom.');
  assert.equal(readReplySoul(partial).replyPolicy.writable, false);
  assert.throws(() => syncReplySoul(partial, choices(0)), /reply_policy_custom/);
  const fixed = syncReplySoul(duplicate, choices(0));
  assert.equal(fixed, (body + '\n' + syncReplySoul('', choices(0), undefined, 'zh-CN')).replaceAll('\n', '\r\n'));
  assert.deepEqual(readReplySoul(fixed).replyPreferences, choices(0));
});

test('do not reinterpret incompatible headings or guesses about the meaning of free text', () => {
  for (const heading of ['### Reply and communication preferences', '# 回复与沟通策略', '##回复与沟通策略']) {
    const changed = active.replace('## 回复与沟通策略', heading);
    assert.equal(readReplySoul(changed).replyPolicy.writable, false);
    assert.throws(() => syncReplySoul(changed, choices(0)), /reply_policy_custom/);
  }
  const custom = '## Instructions\nNever use a reaction for acknowledgement. Avoid OnIt.\n';
  assert.equal(readReplySoul(custom).replyPolicy.mode, 'missing');
  assert.ok(syncReplySoul(custom, choices(21)).startsWith(custom));
});
