// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setLanguage } from '../src/i18n.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { Prompter } from '../src/prompt.mjs';
import { askConsent, consentLater, consentPage, consentTo } from '../src/privacy-consent.mjs';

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
  assert.match(text, /以你的身份使用飞书/);
  assert.match(text, /聊天、邮件、文档、日历、通讯录、任务和会议纪要.*限已授权范围/);
  assert.match(text, /修改或删除文档、日程、任务.*添加或移除群成员.*记在你名下/);
  assert.match(text, /不同意.*只有机器人权限.*不能以你的身份读取信息/);
  assert.match(text, /还没选/);
  assert.match(text, /权限说明 https:\/\/docs\.openviking\.ai\/zh\/superagent\/lark-permissions/);

  const silent = asked(['', '2']);
  assert.equal(await askConsent(silent.prompter), 'bot');
  assert.match(silent.written(), /还没选/);
});

test('an app typed in cannot do without the owner agreeing', async () => {
  setLanguage('zh');
  // Whose an app is whose App ID was typed in, only the owner's login tells.
  const typed = asked(['2', '1']);
  assert.equal(await askConsent(typed.prompter, { typed: true }), 'owner');
  assert.match(typed.written(), /不同意.*App ID.*不可选[\s\S]*编号无效/);
  assert.equal(consentTo('decline', { typed: true }), null);
  for (const value of [undefined, null, 'all', 'bot']) assert.equal(consentTo(value), null);
});

test('the page of the console has all of it in each language', () => {
  setLanguage('zh');
  const { zh, en } = consentPage();
  assert.equal(en.url, 'https://docs.openviking.ai/en/superagent/lark-permissions');
  for (const { choices, typedChoices, rows, title } of [zh, en]) {
    assert.match(title, /以你的身份|on your behalf/);
    assert.equal(rows.length, 2);
    for (const { later } of choices) assert.match(later, /开放平台修改权限|Edit permissions.*developer console/);
    assert.match(choices[1].later, /setup/);
    assert.deepEqual(choices.map(({ value, access, disabled }) => [value, access, disabled]), [['agree', 'owner', false], ['decline', 'bot', false]]);
    assert.deepEqual(typedChoices.map(({ disabled }) => disabled), [false, true]);
  }
  assert.doesNotMatch(JSON.stringify(en), /[一-鿿]|undefined/);
  assert.equal(consentLater('owner'), zh.choices[0].later, 'and leaves the language as it was');
});
