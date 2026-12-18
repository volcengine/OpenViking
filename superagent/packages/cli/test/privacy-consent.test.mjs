// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setLanguage } from '../src/i18n.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { GoBack, Prompter } from '../src/prompt.mjs';
import {
  PRIVACY_CONSENT_VERSION, askPrivacyConsent, consentOutdated, consentShown, defaultCapabilities,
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

test('the consent shows each risk, starts from the conservative defaults, and needs a typed agreement', async () => {
  setLanguage('zh');
  // Enter keeps the defaults; Enter and "y" are not an agreement.
  const { prompter, written } = asked(['', '', 'y', '同意']);
  const consent = await askPrivacyConsent(prompter, { now: NOW });
  assert.deepEqual(consent, { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-02T08:00:00.000Z', capabilities: ['ownerDocs', 'ownerCalendar'] });
  const text = written();
  assert.match(text, /OpenViking 记忆/, 'what is stored is said even though it is not a choice');
  assert.match(text, /会议纪要/);
  assert.match(text, /1\) 以你的身份读文档/);
  assert.match(text, /3\) 以你的身份读聊天记录\s+能搜索和读取你所在的所有单聊、群聊/);
  assert.match(text, /4\) 发文档链接时给群开权限\s+在群里发文档链接时，顺带给整个群开通阅读权限/);
  assert.equal(text.match(/要输入「同意」才能继续/g)?.length, 2, 'an empty answer and "y" are both refused');
});

// A terminal answered key by key: [text to wait for, ...keys], each wait after the last match.
function keyed() {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const prompter = new Prompter({ input, output, env: {} });
  prompter.navigable = true;
  const drive = async (steps) => {
    let from = 0;
    for (const [text, ...keys] of steps) {
      const deadline = Date.now() + 5000;
      while (written.indexOf(text, from) < 0) {
        if (Date.now() >= deadline) throw new Error(`not shown: ${text}: ${stripAnsi(written.slice(-1500))}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      from = written.indexOf(text, from) + text.length;
      for (const key of keys) {
        input.write(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
  };
  return { prompter, drive };
}

test('← on the agreement goes back to the choices with what was ticked; ← on the choices leaves the consent', async () => {
  setLanguage('zh');
  const LEFT = '\x1b[D';
  const back = keyed();
  // Untick the first default (documents), confirm; ← on the agreement; the
  // choices come back as they were left, and are confirmed and agreed to.
  const driving = back.drive([
    ['允许机器人做哪些事', ' ', '\r'],
    ['输入「同意」', LEFT],
    ['允许机器人做哪些事', '\r'],
    ['输入「同意」', '同', '意', '\r'],
  ]);
  const consent = await askPrivacyConsent(back.prompter, { now: NOW });
  await driving;
  assert.deepEqual(consent.capabilities, ['ownerCalendar']);

  const leave = keyed();
  const leaving = leave.drive([['允许机器人做哪些事', LEFT]]);
  await assert.rejects(askPrivacyConsent(leave.prompter, { now: NOW }), GoBack);
  await leaving;
});

test('the owner can switch everything on, or everything off', async () => {
  setLanguage('en');
  const all = asked(['1,2,3,4', 'agree']);
  assert.deepEqual((await askPrivacyConsent(all.prompter, { now: NOW })).capabilities,
    ['ownerMessages', 'ownerDocs', 'ownerCalendar', 'linkAutoGrant'], 'saved in a stable order');
  const none = asked(['0', 'I agree']);
  assert.deepEqual((await askPrivacyConsent(none.prompter, { now: NOW })).capabilities, []);
  setLanguage('zh');
});

test('asked again, the consent starts from what was allowed; a bot-only bot is offered only what needs no login', async () => {
  setLanguage('zh');
  const again = asked(['', '同意']);
  const current = { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-01-01T00:00:00.000Z', capabilities: ['ownerMessages', 'linkAutoGrant'] };
  assert.deepEqual((await askPrivacyConsent(again.prompter, { current, now: NOW })).capabilities, ['ownerMessages', 'linkAutoGrant']);

  const bot = asked(['', '同意']);
  assert.deepEqual(defaultCapabilities({ botOnly: true }), []);
  assert.deepEqual((await askPrivacyConsent(bot.prompter, { botOnly: true, now: NOW })).capabilities, []);
  const text = bot.written();
  // What a bot-only app cannot read as the owner is said in one line, and the
  // list holds only what can actually be picked.
  assert.match(text, /仅机器人权限下没有你的身份，以你的身份读文档、看日历和通讯录、读聊天记录这里不列出来/);
  assert.match(text, /1\) 发文档链接时给群开权限\s+在群里发文档链接时/);
  assert.doesNotMatch(text, /以你的身份读文档\s+仅机器人权限/);
  assert.doesNotMatch(text, /\d\) 以你的身份/);
});

test('an app with the owner\'s identity still lists and offers every capability', async () => {
  setLanguage('zh');
  const full = asked(['', '同意']);
  assert.deepEqual((await askPrivacyConsent(full.prompter, { now: NOW })).capabilities, ['ownerDocs', 'ownerCalendar']);
  const text = full.written();
  assert.match(text, /1\) 以你的身份读文档/);
  assert.match(text, /4\) 发文档链接时给群开权限/);
  assert.doesNotMatch(text, /这里不列出来/);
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
