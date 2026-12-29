// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createRequire } from 'node:module';
import { language, list, t } from './i18n.mjs';

const require = createRequire(import.meta.url);
const { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION } = require('../../../deployment-config.cjs');

export { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION };

// What setup asks the owner of a Feishu/Lark instance to agree to
// (agents[].privacyConsent). A new instance asks once, for what its role needs
// (askSetupConsent); each capability can be switched later, one by one
// (askPrivacyConsent). `initialRoles`: the roles a capability starts ticked
// for (an AI colleague reads the owner's chats, which is how it gets to know
// them; a Q&A bot serves other people). `owner` marks the ones that use the
// owner's own login, which a bot-only instance does not have. `short` names
// what is read, for a sentence.
const CAPABILITIES = () => [
  { value: 'ownerDocs', owner: true, initial: true, label: t('以你的身份读文档', 'Read documents as you'), short: t('文档', 'documents'),
    hint: t('你能看到的云文档、知识库和多维表格', 'the documents, wiki pages and Bases you can see') },
  { value: 'ownerCalendar', owner: true, initial: true, label: t('以你的身份看日历和通讯录', 'Calendar and contacts as you'), short: t('日历', 'calendar'),
    hint: t('日程、忙闲和通讯录', 'events, free/busy and contact details') },
  { value: 'ownerMessages', owner: true, initial: false, initialRoles: ['colleague'], label: t('以你的身份读聊天记录', 'Read chat history as you'), short: t('聊天', 'chats'),
    hint: t('包括机器人不在的群；关掉就只读它所在的会话', 'also in groups the bot is not in; off, only the chats it is in') },
  { value: 'linkAutoGrant', owner: false, initial: false, label: t('发文档链接时给群开权限', 'Share documents with a group on posting a link'),
    hint: t('发链接时给整个群开阅读权限；关掉就由看不了的人自己申请', 'posting a link gives the whole group read access; off, people ask for it themselves') },
];

// Everything the bot may read, where it goes, and how to switch it off, is on
// one page of the docs: the terminal says it in a sentence and links there.
export const consentUrl = () => `https://docs.openviking.ai/${language()}/superagent/channels#lark-access`;

// `role`: the instance's role (setup's ROLE_CHOICES), or null when the soul is kept.
export function consentChoices({ botOnly = false, role = null } = {}) {
  return CAPABILITIES().map((choice) => ({
    ...choice,
    initial: choice.initial || Boolean(role && choice.initialRoles?.includes(role)),
    ...(botOnly && choice.owner ? { disabled: true, hint: t('仅机器人权限下没有你的身份', 'a bot-only instance has no access as you') } : {}),
  }));
}

export function defaultCapabilities({ botOnly = false, role = null } = {}) {
  return consentChoices({ botOnly, role }).filter((choice) => choice.initial && !choice.disabled).map(({ value }) => value);
}

// Whether the recorded consent is missing or for an older disclaimer.
export function consentOutdated(consent) {
  return !consent || consent.version !== PRIVACY_CONSENT_VERSION;
}

export function consentShown(consent, { botOnly = false } = {}) {
  if (!consent) return t('未确认', 'not confirmed');
  const labels = consentChoices({ botOnly }).filter(({ value, disabled }) => !disabled && consent.capabilities.includes(value))
    .map(({ label }) => label);
  const chosen = labels.length ? list(labels) : t('都不开', 'none');
  return consentOutdated(consent) ? t(`${chosen}（说明已更新，需要重新确认）`, `${chosen} (the notice changed; confirm again)`) : chosen;
}

const consentOf = (capabilities, now) => ({ version: PRIVACY_CONSENT_VERSION, acceptedAt: now().toISOString(),
  capabilities: PRIVACY_CAPABILITIES.filter((value) => capabilities.includes(value)) });

// A new instance's consent: that the bot will act as the owner, what it reads
// and where that goes, in two lines, and one answer. `meetingNotes`: whether it will also store
// the notes of the owner's meetings. ← (GoBack) is how to say no, and is left to
// the caller. Resolves with the consent to save.
export async function askSetupConsent(prompter, { role = null, meetingNotes = false, now = () => new Date() } = {}) {
  const capabilities = defaultCapabilities({ role });
  const reads = list([...consentChoices({ role }).filter(({ value, short }) => short && capabilities.includes(value)).map(({ short }) => short),
    ...(meetingNotes ? [t('会议纪要', 'meeting notes')] : [])]);
  prompter.info(t('接下来打开两个飞书页面：建机器人，再授权它用你的身份读写飞书',
    'Two pages open next: one creates the bot, the other lets it read and write Feishu/Lark as you'));
  prompter.info(t(`它会读你的${reads}，发给模型，并存进你的 OpenViking`, `It reads your ${reads}; they go to the model and into your OpenViking`));
  await prompter.select(t('可以开始吗', 'Ready to start'), [
    { label: t('同意，打开飞书', 'Agree and open Feishu/Lark'), value: true },
  ], { label: t('飞书授权', 'Feishu/Lark access'), footer: t(`完整说明 ${consentUrl()}`, `Details: ${consentUrl()}`) });
  return consentOf(capabilities, now);
}

// The choice of each capability, for an instance that exists. Confirming the
// list is the agreement. ← (GoBack) leaves it to the caller, as every question
// does.
export async function askPrivacyConsent(prompter, { current = null, botOnly = false, role = null, now = () => new Date() } = {}) {
  const choices = consentChoices({ botOnly, role });
  const chosen = current?.capabilities ?? defaultCapabilities({ botOnly, role });
  prompter.info(t(`读到的内容会发给模型，并存进你的 OpenViking。完整说明 ${consentUrl()}`,
    `What it reads is sent to the model and stored in your OpenViking. Details: ${consentUrl()}`));
  const initial = choices.map((choice, index) => (chosen.includes(choice.value) && !choice.disabled ? index : -1)).filter((index) => index >= 0);
  return consentOf(await prompter.multiselect(t('同意机器人做哪些事', 'What the bot may do'), choices,
    { initial, min: 0, label: t('隐私授权', 'Privacy consent') }), now);
}
