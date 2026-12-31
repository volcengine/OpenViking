// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setLanguage } from '../src/i18n.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { GoBack, Prompter } from '../src/prompt.mjs';
import {
  askConsent, consentChoices, consentLater, consentNotice, consentPage, consentShown, consentTo,
} from '../src/privacy-consent.mjs';

function asked(lines) {
  const input = new PassThrough();
  input.end(lines.map((line) => `${line}\n`).join(''));
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  return { prompter: new Prompter({ input, output, env: {} }), written: () => written };
}

// A colour terminal whose keys arrive once the question is on screen.
function keyed(...keys) {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 100, rows: 40, getColorDepth: () => 24 });
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const prompter = new Prompter({ input, output, env: {} });
  prompter.navigable = true;
  setImmediate(() => { for (const key of keys) input.write(key); });
  return { prompter, written: () => stripAnsi(written) };
}

const DOWN = '\x1b[B';

test('the owner is told what agreeing comes to, then agrees or does not; Enter alone agrees to nothing', async () => {
  setLanguage('zh');
  const owner = keyed('\r', DOWN, '\r');
  assert.equal(await askConsent(owner.prompter), 'owner');
  const text = owner.written();
  assert.match(text, /▲ 同意个人授权后，SuperAgent 会以你的身份使用飞书：\n/);
  assert.match(text, /│ 能看 {2}你能看到的聊天、邮件、文档、日历、通讯录、任务和会议纪要（限已授权范围）\n/);
  assert.match(text, /│ 能改 {2}帮你修改或删除文档、日程、任务，添加或移除群成员，操作记在你名下。\n/);
  assert.doesNotMatch(text, /│ (去向|群里)/);
  // No row starts out chosen, and the first Enter only says so.
  assert.match(text, /同意它用你的身份读写飞书吗 {2}↑↓ 移动 · 回车确认 · ← 返回\s+◻ 同意\n\s+◻ 不同意 {2}只有机器人权限，不能以你的身份读取信息\n/);
  assert.match(text, /▲ 还没选：先用 ↑↓ 移到要选的那一行，再按回车/);
  assert.match(text, /权限说明 https:\/\/docs\.openviking\.ai\/zh\/superagent\/lark-permissions/);

  // The other answer, and a script that says nothing.
  assert.equal(await askConsent(asked(['2']).prompter), 'bot');
  const silent = asked(['', '2']);
  assert.equal(await askConsent(silent.prompter), 'bot');
  assert.match(silent.written(), /还没选：输入一个编号/);
});

test('an app typed in cannot do without the owner agreeing', async () => {
  setLanguage('zh');
  assert.deepEqual(consentNotice().rows.map(([label]) => label), ['能看', '能改']);
  assert.deepEqual([consentTo('agree'), consentTo('decline')], ['owner', 'bot']);
  assert.equal(consentChoices()[0].hint, undefined);
  // Whose an app is whose App ID was typed in, only the owner's login tells.
  const typed = asked(['2', '1']);
  assert.equal(await askConsent(typed.prompter, { typed: true }), 'owner');
  assert.match(typed.written(), /2\) 不同意 {2}填 App ID 接入时不能选，要靠你的授权认出主人（不可选）\n[\s\S]*编号无效/);
  assert.equal(consentTo('decline', { typed: true }), null);
  for (const value of [undefined, null, 'all', 'bot']) assert.equal(consentTo(value), null);
});

test('← is how to leave without an answer, and comes back to whoever asked', async () => {
  setLanguage('zh');
  await assert.rejects(askConsent(keyed('\x1b[D').prompter), GoBack);
});

test('asked again, it starts on the answer the instance has', async () => {
  setLanguage('zh');
  for (const access of ['owner', 'bot']) assert.equal(await askConsent(asked(['']).prompter, { answer: access }), access);
});

test('either answer says where its permissions are edited later', () => {
  setLanguage('zh');
  assert.equal(consentLater('owner'), '可在飞书开放平台修改权限');
  assert.equal(consentLater('bot'), '可在飞书开放平台修改权限，重新授权请运行 setup');
});

test('the page of the console has all of it in each language', () => {
  setLanguage('zh');
  const { zh, en } = consentPage();
  assert.equal(en.url, 'https://docs.openviking.ai/en/superagent/lark-permissions');
  for (const { choices, typedChoices, rows } of [zh, en]) {
    assert.equal(rows.length, 2);
    assert.equal(choices[0].hint, undefined);
    assert.equal(typedChoices[0].hint, undefined);
    assert.deepEqual(choices.map(({ value, access, disabled }) => [value, access, disabled]), [['agree', 'owner', false], ['decline', 'bot', false]]);
    assert.deepEqual(typedChoices.map(({ disabled }) => disabled), [false, true]);
  }
  assert.doesNotMatch(JSON.stringify(en), /[一-鿿]|undefined/);
  assert.equal(consentLater('owner'), zh.choices[0].later, 'and leaves the language as it was');
});

test('consent is shown as agreed or not', () => {
  setLanguage('zh');
  assert.deepEqual(['owner', 'bot'].map(consentShown), ['同意', '不同意']);
});
