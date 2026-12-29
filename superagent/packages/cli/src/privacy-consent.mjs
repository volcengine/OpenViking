// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createRequire } from 'node:module';
import { LANGUAGES, language, list, setLanguage, t } from './i18n.mjs';

const require = createRequire(import.meta.url);
const { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION } = require('../../../deployment-config.cjs');

export { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION };

// What the owner of a Feishu/Lark instance agreed to (agents[].privacyConsent).
// Connecting an app asks how much of theirs it is given, once, before either of
// its pages opens (askSetupConsent). For the app an instance has, each
// capability is switched one by one (askPrivacyConsent). `owner` marks the ones
// that use the owner's own login, which a bot-only instance does not have.
const CAPABILITIES = () => [
  { value: 'ownerDocs', owner: true, label: t('以你的身份读文档', 'Read documents as you'),
    hint: t('你能看到的云文档、知识库和多维表格', 'the documents, wiki pages and Bases you can see') },
  { value: 'ownerCalendar', owner: true, label: t('以你的身份看日历和通讯录', 'Calendar and contacts as you'),
    hint: t('日程、忙闲和通讯录', 'events, free/busy and contact details') },
  { value: 'ownerMessages', owner: true, label: t('以你的身份读聊天和邮箱', 'Read chats and mail as you'),
    hint: t('包括私聊和机器人不在的群；关掉就只读它所在的会话，不碰邮箱', 'also private chats and groups the bot is not in; off, only the chats it is in, and no mail') },
  { value: 'linkAutoGrant', owner: false, label: t('发文档链接时给群开权限', 'Share documents with a group on posting a link'),
    hint: t('发链接时给整个群开阅读权限；关掉就由看不了的人自己申请', 'posting a link gives the whole group read access; off, people ask for it themselves') },
];

// Everything the bot may read and change, where it goes, and how to take it
// back, is on one page of the docs: the terminal says what decides the answer,
// and links there.
export const consentUrl = () => `https://docs.openviking.ai/${language()}/superagent/channels#lark-access`;

// How much of the owner's Feishu/Lark a new app may be given. The app and the
// owner's login ask Feishu/Lark for that much and no more (larkScopes in
// setup.mjs): what an app was once granted stays with it, so what is left out
// has to be left out from the start. A Q&A assistant serves other people, so
// the owner's chats and mail are not on offer. `typed`: only the owner's login
// tells whose an app is whose App ID was typed in.
export function consentRanges({ role = null, typed = false } = {}) {
  return [
    { value: 'all', access: 'owner', capabilities: ['ownerDocs', 'ownerCalendar', 'ownerMessages'],
      label: t('同意，全部给它', 'Agree, all of it'),
      hint: t('它能看出你在忙什么、谁在等你', 'it can tell what you are working on') },
    { value: 'noMessages', access: 'owner', capabilities: ['ownerDocs', 'ownerCalendar'],
      label: t('同意，聊天和邮箱除外', 'Agree, but not chats and mail'),
      hint: t('聊天只看它自己在的群和私聊，不碰邮箱', 'only the chats it is in, and no mail') },
    { value: 'bot', access: 'bot', capabilities: [],
      label: t('不同意，只用机器人自己的身份', 'Do not agree, bot identity only'),
      hint: t('只看它自己在的群和私聊，还有你分享给它的内容', 'only the chats it is in and what you share') },
  ].filter(({ value }) => !(value === 'all' && role === 'qa') && !(value === 'bot' && typed));
}

// What the owner should know before choosing: what it sees and changes, where
// that goes, who else may hear of it, and whether it can be taken back.
// `runtime`: the agent it runs on, by name. `meetings`: whether it stores the
// owner's meeting notes, which it does whole.
export function consentNotice({ role = null, runtime = null, meetings = false } = {}) {
  const messages = consentRanges({ role }).some(({ value }) => value === 'all');
  return {
    title: t('授权前看清楚：它会用你的身份读写飞书', 'Before you authorize: it reads and writes Feishu/Lark as you'),
    rows: [
      [t('能看', 'Sees'), t(`你能看到的${messages ? '聊天、邮件、' : ''}文档、日历、通讯录、任务和会议纪要`,
        `the ${messages ? 'chats, mail, ' : ''}documents, calendar, contacts, tasks and meeting notes you can see`)],
      [t('能改', 'Changes'), t(`文档、日程、任务${messages ? '、群成员' : ''}，也能删，都算你做的。不能用你的名义发消息`,
        `documents, events, tasks${messages ? ' and group members' : ''}; it can delete too, and all of it counts as done by you. It cannot send messages as you`)],
      [t('去向', 'Goes to'), t(`读到的内容会发给${runtime ? ` ${runtime} 背后的` : ''}模型，要点${meetings ? '和会议纪要' : ''}存进你的 OpenViking`,
        `the model${runtime ? ` behind ${runtime}` : ''}; the gist ${meetings ? 'and your meeting notes are' : 'is'} kept in your OpenViking`)],
      [t('群里', 'In groups'), t('别人也能问它，回答里可能带出只有你看得到的内容', 'others can ask it too, and an answer may give away what only you can see')],
      [t('以后', 'Later'), t('用 ovsa setup 随时能加能减，但给过的权限飞书会留着，拿不准就先少给',
        'ovsa setup adds and removes access, but Feishu/Lark keeps what was granted once: when in doubt, start with less')],
    ],
  };
}

// The notice and the ranges in each language, for a page that can change its
// language while it shows them (the console).
export function consentPage(about = {}) {
  const spoken = language();
  try {
    return Object.fromEntries(Object.keys(LANGUAGES).map((name) => {
      setLanguage(name);
      return [name, { ...consentNotice(about), url: consentUrl(), ranges: consentRanges(about).map(({ value, access, label, hint }) => ({ value, access, label, hint })) }];
    }));
  } finally {
    setLanguage(spoken);
  }
}

const consentOf = (capabilities, now) => ({ version: PRIVACY_CONSENT_VERSION, acceptedAt: now().toISOString(),
  capabilities: PRIVACY_CAPABILITIES.filter((value) => capabilities.includes(value)) });

// What choosing a range comes to: whose identity the app gets
// (agents[].larkMessageAccess) and the consent to save. Null for one that is
// not on offer.
export function consentTo(value, { now = () => new Date(), ...about } = {}) {
  const range = consentRanges(about).find((entry) => entry.value === value);
  return range ? { access: range.access, consent: consentOf(range.capabilities, now) } : null;
}

// The same without the owner's chats and mail, for one that turns out to be a
// Q&A assistant, or becomes one.
export const withoutMessages = (consent) => ({ ...consent, capabilities: consent.capabilities.filter((value) => value !== 'ownerMessages') });

// The consent to a new app: the notice, then how much it is given. No row
// starts out chosen, so Enter alone agrees to nothing. ← (GoBack) is left to
// the caller. Resolves with { access, consent } (consentTo).
export async function askSetupConsent(prompter, { runtime = null, meetings = false, now, ...about } = {}) {
  const { title, rows } = consentNotice({ role: about.role, runtime, meetings });
  prompter.notice(title, rows);
  return consentTo(await prompter.select(t('给它多大权限', 'How much to allow'), consentRanges(about), {
    initial: null, label: t('飞书授权', 'Feishu/Lark access'), footer: t(`完整说明 ${consentUrl()}`, `Details: ${consentUrl()}`),
  }), { ...about, now });
}

export function consentChoices({ botOnly = false } = {}) {
  return CAPABILITIES().map((choice) => (botOnly && choice.owner
    ? { ...choice, disabled: true, hint: t('仅机器人权限下没有你的身份', 'a bot-only instance has no access as you') } : choice));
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

// The choice of each capability, for the app an instance has. Confirming the
// list is the agreement, so nothing is ticked but what was agreed to before.
// All of them are on the list whatever its role, and in the notice above it.
// ← (GoBack) is left to the caller, as at every question.
export async function askPrivacyConsent(prompter, { current = null, botOnly = false, runtime = null, meetings = false, now = () => new Date() } = {}) {
  const choices = consentChoices({ botOnly });
  const chosen = current?.capabilities ?? [];
  if (!botOnly) {
    const { title, rows } = consentNotice({ runtime, meetings });
    prompter.notice(title, rows);
  }
  prompter.info(t(`完整说明 ${consentUrl()}`, `Details: ${consentUrl()}`));
  const initial = choices.map((choice, index) => (chosen.includes(choice.value) && !choice.disabled ? index : -1)).filter((index) => index >= 0);
  return consentOf(await prompter.multiselect(t('同意机器人做哪些事', 'What the bot may do'), choices,
    { initial, min: 0, label: t('隐私授权', 'Privacy consent') }), now);
}
