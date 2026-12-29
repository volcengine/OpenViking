// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setLanguage } from '../src/i18n.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { GoBack, Prompter } from '../src/prompt.mjs';
import {
  PRIVACY_CONSENT_VERSION, askPrivacyConsent, askSetupConsent, consentOutdated, consentShown, defaultCapabilities,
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

test('a new instance agrees once: what is read, where it goes, and a single button', async () => {
  setLanguage('zh');
  const colleague = keyed('\r');
  const consent = await askSetupConsent(colleague.prompter, { role: 'colleague', meetingNotes: true, now: NOW });
  assert.deepEqual(consent, { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-02T08:00:00.000Z',
    capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] });
  const text = colleague.written();
  assert.match(text, /打开两个飞书页面：建机器人，再授权它用你的身份读写飞书\n/);
  assert.match(text, /它会读你的文档、日历、聊天、会议纪要，发给模型，并存进你的 OpenViking\n/);
  assert.match(text, /可以开始吗 {2}回车确认 · ← 返回\s+◼ 同意，打开飞书\s+完整说明 https:\/\/docs\.openviking\.ai\/zh\/superagent\/channels#lark-access/);
  assert.doesNotMatch(text, /↑↓/, 'one row has nowhere to move to');

  // A Q&A assistant serves other people: it does not read the owner's chats, and says so.
  setLanguage('en');
  const qa = asked(['']);
  assert.deepEqual((await askSetupConsent(qa.prompter, { role: 'qa', now: NOW })).capabilities, ['ownerDocs', 'ownerCalendar']);
  assert.match(qa.written(), /It reads your documents, calendar; they go to the model/);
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

  const bot = asked(['']);
  assert.deepEqual((await askPrivacyConsent(bot.prompter, { botOnly: true, now: NOW })).capabilities, []);
  assert.match(bot.written(), /1\) 以你的身份读文档\s+仅机器人权限下没有你的身份（不可选）/);
});

test('reading chats as the owner starts on for an AI colleague only', () => {
  assert.deepEqual(defaultCapabilities(), ['ownerDocs', 'ownerCalendar']);
  assert.deepEqual(defaultCapabilities({ role: 'colleague' }), ['ownerDocs', 'ownerCalendar', 'ownerMessages']);
  assert.deepEqual(defaultCapabilities({ role: 'qa' }), ['ownerDocs', 'ownerCalendar']);
  assert.deepEqual(defaultCapabilities({ botOnly: true, role: 'colleague' }), []);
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
