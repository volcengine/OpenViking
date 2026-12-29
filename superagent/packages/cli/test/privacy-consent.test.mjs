// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setLanguage } from '../src/i18n.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { GoBack, Prompter } from '../src/prompt.mjs';
import {
  PRIVACY_CONSENT_VERSION, askPrivacyConsent, askSetupConsent, consentNotice, consentOutdated, consentRanges, consentShown, consentTo,
} from '../src/privacy-consent.mjs';

const NOW = () => new Date('2026-12-02T08:00:00.000Z');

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
const given = (capabilities) => ({ version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-02T08:00:00.000Z', capabilities });

test('a new app warns first, then asks how much to allow; Enter alone agrees to nothing', async () => {
  setLanguage('zh');
  const owner = keyed('\r', DOWN, '\r');
  assert.deepEqual(await askSetupConsent(owner.prompter, { role: 'colleague', runtime: 'Claude Code', meetings: true, now: NOW }),
    { access: 'owner', consent: given(['ownerMessages', 'ownerDocs', 'ownerCalendar']) });
  const text = owner.written();
  assert.match(text, /▲ 授权前看清楚：它会用你的身份读写飞书\n/);
  assert.match(text, /│ 能看 {2}你能看到的聊天、邮件、文档、日历、通讯录、任务和会议纪要\n/);
  assert.match(text, /│ 能改 {2}文档、日程、任务、群成员，也能删，都算你做的。不能用你的名义发消息\n/);
  assert.match(text, /│ 去向 {2}读到的内容会发给 Claude Code 背后的模型，要点和会议纪要存进你的 OpenViking\n/);
  // No row starts out chosen, and the first Enter only says so.
  assert.match(text, /给它多大权限 {2}↑↓ 移动 · 回车确认 · ← 返回\s+◻ 同意，全部给它[^\n]*\n\s+◻ 同意，聊天和邮箱除外[^\n]*\n\s+◻ 不同意，只用机器人自己的身份/);
  assert.match(text, /▲ 还没选：先用 ↑↓ 移到要选的那一行，再按回车/);
  assert.match(text, /完整说明 https:\/\/docs\.openviking\.ai\/zh\/superagent\/channels#lark-access/);

  // The other two ranges, and a script that says nothing.
  assert.deepEqual(await askSetupConsent(asked(['2']).prompter, { now: NOW }), { access: 'owner', consent: given(['ownerDocs', 'ownerCalendar']) });
  assert.deepEqual(await askSetupConsent(asked(['3']).prompter, { now: NOW }), { access: 'bot', consent: given([]) });
  const silent = asked(['', '2']);
  assert.equal((await askSetupConsent(silent.prompter, { now: NOW })).consent.capabilities.length, 2);
  assert.match(silent.written(), /还没选：输入一个编号/);
});

test('a range is on offer only where it makes sense, and only what is on offer can be agreed to', () => {
  setLanguage('zh');
  const offered = (about) => consentRanges(about).map(({ value }) => value);
  assert.deepEqual(offered(), ['all', 'noMessages', 'bot']);
  // A Q&A assistant serves other people: the owner's chats and mail are left out, and so is what the notice says of them.
  assert.deepEqual(offered({ role: 'qa' }), ['noMessages', 'bot']);
  const said = (about) => consentNotice(about).rows.map((row) => row.join(' ')).join('\n');
  assert.doesNotMatch(said({ role: 'qa' }), /聊天|邮件|群成员/);
  assert.match(said(), /会发给模型，要点存进/, 'an agent not known yet is not named, nor meeting notes that are not stored');
  // Whose an app is whose App ID was typed in, only the owner's login tells.
  assert.deepEqual(offered({ typed: true }), ['all', 'noMessages']);
  assert.equal(consentTo('all', { role: 'qa' }), null);
  assert.equal(consentTo('bot', { typed: true }), null);
  assert.equal(consentTo(undefined), null);
  setLanguage('en');
  assert.doesNotMatch(`${said()}${consentRanges().map(({ label, hint }) => label + hint).join('')}`, /[一-鿿]|undefined/);
  setLanguage('zh');
});

test('← is how to say no, and comes back to whoever asked', async () => {
  setLanguage('zh');
  const LEFT = '\x1b[D';
  await assert.rejects(askSetupConsent(keyed(LEFT).prompter, { now: NOW }), GoBack);
  await assert.rejects(askPrivacyConsent(keyed(LEFT).prompter, { now: NOW }), GoBack);
});

test('each capability can be switched later; confirming the list is the agreement', async () => {
  setLanguage('en');
  const all = asked(['1,2,3,4']);
  assert.deepEqual((await askPrivacyConsent(all.prompter, { now: NOW })).capabilities,
    ['ownerMessages', 'ownerDocs', 'ownerCalendar', 'linkAutoGrant'], 'saved in a stable order');
  assert.deepEqual((await askPrivacyConsent(asked(['0']).prompter, { now: NOW })).capabilities, []);
  setLanguage('zh');
  const again = asked(['']);
  const current = { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-01-01T00:00:00.000Z', capabilities: ['ownerMessages', 'linkAutoGrant'] };
  assert.deepEqual((await askPrivacyConsent(again.prompter, { current, now: NOW })).capabilities, ['ownerMessages', 'linkAutoGrant']);
  assert.match(again.written(), /完整说明 https:\/\/docs\.openviking\.ai\/zh\/superagent\/channels#lark-access/);
  assert.match(again.written(), /你能看到的聊天、邮件、文档/, 'all that is on the list is in the notice above it');

  // Nothing is ticked that was not agreed to before.
  const first = asked(['']);
  assert.deepEqual((await askPrivacyConsent(first.prompter, { now: NOW })).capabilities, []);
  assert.match(first.written(), /⚠ 授权前看清楚：它会用你的身份读写飞书\n/);

  const bot = asked(['']);
  assert.deepEqual((await askPrivacyConsent(bot.prompter, { botOnly: true, now: NOW })).capabilities, []);
  assert.match(bot.written(), /1\) 以你的身份读文档\s+仅机器人权限下没有你的身份（不可选）/);
  assert.doesNotMatch(bot.written(), /授权前看清楚/, 'a bot-only bot does not act as the owner');
});

test('consent to an older notice, or none, is outdated and says so', () => {
  setLanguage('zh');
  assert.equal(consentOutdated(null), true);
  assert.equal(consentOutdated({ version: PRIVACY_CONSENT_VERSION - 1, capabilities: [] }), true);
  assert.equal(consentOutdated({ version: PRIVACY_CONSENT_VERSION, capabilities: [] }), false);
  assert.equal(consentShown(null), '未确认');
  assert.equal(consentShown({ version: PRIVACY_CONSENT_VERSION, capabilities: [] }), '都不开');
  assert.match(consentShown({ version: 0, capabilities: ['linkAutoGrant'] }), /发文档链接时给群开权限（说明已更新，需要重新确认）/);
});
