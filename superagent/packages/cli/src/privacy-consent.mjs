// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createRequire } from 'node:module';
import { list, t } from './i18n.mjs';
import { GoBack } from './prompt.mjs';

const require = createRequire(import.meta.url);
const { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION } = require('../../../deployment-config.cjs');

export { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION };

// What setup asks the owner of a Feishu/Lark instance to agree to
// (agents[].privacyConsent). Each capability says what it exposes; the
// defaults are the conservative ones. `owner` marks the ones that use the
// owner's own login, which a bot-only instance does not have.
const CAPABILITIES = () => [
  { value: 'ownerDocs', owner: true, initial: true, label: t('以你的身份读文档', 'Read documents as you'),
    hint: t('能搜索和读取你能看到的所有云文档、知识库、多维表格；读到的内容可能被引用到回复里',
      'can search and read every document, wiki page and Base you can see; what it reads may be quoted in replies') },
  { value: 'ownerCalendar', owner: true, initial: true, label: t('以你的身份看日历和通讯录', 'Calendar and contacts as you'),
    hint: t('能读你的日程、忙闲和通讯录信息', 'can read your events, free/busy and contact details') },
  { value: 'ownerMessages', owner: true, initial: false, label: t('以你的身份读聊天记录', 'Read chat history as you'),
    hint: t('能搜索和读取你所在的所有单聊、群聊（包括机器人不在的群）；关掉时只读机器人所在的会话',
      'can search and read all your direct and group chats, including ones the bot is not in; off, it reads only chats the bot is in') },
  { value: 'linkAutoGrant', owner: false, initial: false, label: t('发文档链接时给群开权限', 'Share documents with a group on posting a link'),
    hint: t('在群里发文档链接时，顺带给整个群开通阅读权限；关掉时只发链接，看不了的人自己申请',
      'posting a document link in a group also gives the whole group read access; off, only the link is sent and others request access') },
];

// The risks that come with any Feishu/Lark instance and are not a choice.
const DISCLOSURES = () => [
  t('对话、它读到的内容和它做的总结会存进 OpenViking 记忆，之后的对话里会被检索和引用',
    'conversations, what it reads and its summaries are stored in OpenViking memory, and found and quoted in later conversations'),
  t('「会议纪要入库」打开时，你参加的会议的智能纪要和文字记录也会存进去（在「其他设置」里开关）',
    'with Meeting notes on, the AI notes and transcripts of your meetings are stored too (switched under Other settings)'),
  t('群里的人能看到机器人的回复：用你的身份读到的内容，只应回给提问的人',
    'everyone in a group sees the bot\'s replies: what is read as you should only go back to the person who asked'),
];

const AGREE = /^(同意|agree|i agree)$/i;

export function consentChoices({ botOnly = false } = {}) {
  return CAPABILITIES().map((choice) => ({
    ...choice,
    ...(botOnly && choice.owner ? { disabled: true, hint: t('仅机器人权限下没有你的身份', 'a bot-only instance has no access as you') } : {}),
  }));
}

export function defaultCapabilities({ botOnly = false } = {}) {
  return consentChoices({ botOnly }).filter((choice) => choice.initial && !choice.disabled).map(({ value }) => value);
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

// The disclaimer, the multi-select, and a typed agreement. Resolves with the
// consent to save. ← on the agreement goes back to the choices as they were
// ticked; ← on the choices (GoBack) leaves it to the caller, as every question does.
export async function askPrivacyConsent(prompter, { current = null, botOnly = false, now = () => new Date() } = {}) {
  const choices = consentChoices({ botOnly });
  // A bot-only app has no identity of the owner's, so those capabilities can
  // never be ticked: one line says what they would have been rather than a
  // list of rows that answer no key. The question then only offers what can be
  // picked, which for a bot-only app is the link grant alone.
  const offered = choices.filter((choice) => !choice.disabled);
  prompter.warn(t('使用前请了解：机器人会以下面勾选的方式使用你的飞书数据。',
    'Before you go on: the bot uses your Feishu/Lark data in the ways ticked below.'));
  for (const line of DISCLOSURES()) prompter.info(line);
  if (offered.length < choices.length) {
    prompter.info(t('仅机器人权限下没有你的身份，以你的身份读文档、看日历和通讯录、读聊天记录这里不列出来',
      'A bot-only app has no access as you, so reading documents, calendar and contacts, or chat history as you is not offered here'));
  }
  let chosen = current?.capabilities ?? defaultCapabilities({ botOnly });
  const mark = prompter.mark();
  for (;;) {
    const initial = offered.map((choice, index) => (chosen.includes(choice.value) ? index : -1)).filter((index) => index >= 0);
    const capabilities = offered.length
      ? await prompter.multiselect(t('允许机器人做哪些事？', 'What may the bot do?'), offered,
        { initial, min: 0, label: t('隐私授权', 'Privacy consent') })
      : [];
    try {
      await prompter.text(t('确认上面的选择，输入「同意」', 'To confirm these choices, type "agree"'), {
        label: t('确认', 'Confirmation'),
        validate: (value) => (AGREE.test(value.trim()) ? null : t('要输入「同意」才能继续；← 返回重选', 'Type "agree" to go on; ← goes back')),
      });
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
      chosen = capabilities;
      prompter.rewind(mark);
      continue;
    }
    return { version: PRIVACY_CONSENT_VERSION, acceptedAt: now().toISOString(), capabilities: PRIVACY_CAPABILITIES.filter((value) => capabilities.includes(value)) };
  }
}
