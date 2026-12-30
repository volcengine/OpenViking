// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createRequire } from 'node:module';
import { LANGUAGES, language, list, setLanguage, t } from './i18n.mjs';

const require = createRequire(import.meta.url);
const { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION } = require('../../../deployment-config.cjs');

export { PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION };

// Whether the owner of a Feishu/Lark instance lets it act as them. Agreed, it
// reads and changes what they can; not agreed, it has the bot's own access and
// no login of theirs (agents[].larkMessageAccess `bot`). Asked once for a new
// app, before either of its pages opens, and again when the owner opens it in
// setup. A single permission is added or taken off in the developer console,
// which is what the owner is told once they have answered (consentLater).
//
// What is agreed to is kept by part (agents[].privacyConsent): a Q&A assistant
// goes without the owner's chats and mail, and setup used to ask about each.
const PARTS = () => [
  { value: 'ownerDocs', label: t('文档', 'documents') },
  { value: 'ownerCalendar', label: t('日历和通讯录', 'calendar and contacts') },
  { value: 'ownerMessages', label: t('聊天和邮箱', 'chats and mail') },
];

// Which permissions are asked for, and what each group of them is for, is a page
// of the docs: the terminal says what decides the answer, and links there.
export const consentUrl = () => `https://docs.openviking.ai/${language()}/superagent/lark-permissions`;

// The two answers. The app and the owner's login ask Feishu/Lark for what the
// answer needs and no more (larkScopes in setup.mjs). A Q&A assistant serves
// other people, so agreeing leaves the owner's chats and mail out. `typed`: only
// the owner's login tells whose an app is whose App ID was typed in.
export function consentChoices({ role = null, typed = false } = {}) {
  return [
    { value: 'agree', access: 'owner', capabilities: ['ownerDocs', 'ownerCalendar', ...(role === 'qa' ? [] : ['ownerMessages'])],
      label: t('同意', 'Agree'),
      hint: role === 'qa' ? t('除了聊天和邮箱，它能读你能访问的数据，也能替你改', 'it can read what you can, except chats and mail, and change it for you')
        : t('它能读你能访问的所有数据，也能替你改', 'it can read everything you can, and change it for you') },
    { value: 'decline', access: 'bot', capabilities: [],
      label: t('不同意', 'Do not agree'),
      ...(typed ? { disabled: true, hint: t('填 App ID 接入时不能选，要靠你的授权认出主人', 'not with a typed App ID, which only your login ties to you') }
        : { hint: t('它只能读机器人自己有权访问的数据', 'it can read only what the bot itself has access to') }) },
  ];
}

// What the owner should know before choosing: what it sees and changes, where
// that goes, and who else may hear of it. `runtime`: the agent it runs on, by
// name. `meetings`: whether it stores the owner's meeting notes, which it does
// whole.
export function consentNotice({ role = null, runtime = null, meetings = false } = {}) {
  const messages = role !== 'qa';
  return {
    title: t('同意后，它会用你的身份读写飞书', 'If you agree, it reads and writes Feishu/Lark as you'),
    rows: [
      [t('能看', 'Sees'), t(`你能看到的${messages ? '聊天、邮件、' : ''}文档、日历、通讯录、任务和会议纪要`,
        `the ${messages ? 'chats, mail, ' : ''}documents, calendar, contacts, tasks and meeting notes you can see`)],
      [t('能改', 'Changes'), t(`文档、日程、任务${messages ? '、群成员' : ''}，也能删，都算你做的。不能用你的名义发消息`,
        `documents, events, tasks${messages ? ' and group members' : ''}; it can delete too, and all of it counts as done by you. It cannot send messages as you`)],
      [t('去向', 'Goes to'), t(`读到的内容会发给${runtime ? ` ${runtime} 背后的` : ''}模型，要点${meetings ? '和会议纪要' : ''}存进你的 OpenViking`,
        `the model${runtime ? ` behind ${runtime}` : ''}; the gist ${meetings ? 'and your meeting notes are' : 'is'} kept in your OpenViking`)],
      [t('群里', 'In groups'), t('别人也能问它，回答里可能带出只有你看得到的内容', 'others can ask it too, and an answer may give away what only you can see')],
    ],
  };
}

// Said once they have answered: neither answer is final.
export function consentLater(access) {
  return access === 'bot'
    ? t('以后想改权限，在飞书开放平台上编辑就行；想改成同意，运行 ovsa setup',
      'You can edit its permissions later in the Feishu/Lark developer console; to agree after all, run ovsa setup')
    : t('以后想改权限，在飞书开放平台上编辑就行', 'You can edit its permissions later in the Feishu/Lark developer console');
}

// The notice and the answers in each language, for a page that can change its
// language while it shows them (the console).
export function consentPage(about = {}) {
  const spoken = language();
  const choices = (options) => consentChoices(options).map(({ value, access, label, hint, disabled = false }) => (
    { value, access, label, hint, disabled, later: consentLater(access) }));
  try {
    return Object.fromEntries(Object.keys(LANGUAGES).map((name) => {
      setLanguage(name);
      return [name, { ...consentNotice(about), url: consentUrl(), choices: choices(about), typedChoices: choices({ ...about, typed: true }) }];
    }));
  } finally {
    setLanguage(spoken);
  }
}

// What an answer comes to: whose identity the app gets
// (agents[].larkMessageAccess) and the consent to save. Null for one that is
// not on offer.
export function consentTo(value, { now = () => new Date(), ...about } = {}) {
  const choice = consentChoices(about).find((entry) => entry.value === value && !entry.disabled);
  return choice ? { access: choice.access, consent: { version: PRIVACY_CONSENT_VERSION, acceptedAt: now().toISOString(),
    capabilities: PRIVACY_CAPABILITIES.filter((capability) => choice.capabilities.includes(capability)) } } : null;
}

// The same without the owner's chats and mail, for one that turns out to be a
// Q&A assistant, or becomes one.
export const withoutMessages = (consent) => ({ ...consent, capabilities: consent.capabilities.filter((value) => value !== 'ownerMessages') });

// The answer an instance has, to start on when it is asked again. Null when it
// was never asked, and for one that agreed to a part only: neither answer is it.
export function consentAnswer(consent, { role = null, botOnly = false } = {}) {
  if (!consent) return null;
  const has = ({ capabilities }) => capabilities.every((value) => consent.capabilities.includes(value));
  if (botOnly || !PARTS().some(({ value }) => consent.capabilities.includes(value))) return 'decline';
  return has(consentChoices({ role })[0]) ? 'agree' : null;
}

// The notice, then the question. No row starts out chosen the first time, so
// Enter alone agrees to nothing; `answer` is the one an instance has already.
// ← (GoBack) is left to the caller. Resolves with { access, consent }
// (consentTo).
export async function askConsent(prompter, { runtime = null, meetings = false, answer = null, now, ...about } = {}) {
  const { title, rows } = consentNotice({ role: about.role, runtime, meetings });
  prompter.notice(title, rows);
  const choices = consentChoices(about);
  const at = choices.findIndex(({ value, disabled }) => value === answer && !disabled);
  return consentTo(await prompter.select(t('同意它用你的身份读写飞书吗', 'Let it read and write Feishu/Lark as you?'), choices, {
    initial: at < 0 ? null : at, label: t('隐私授权', 'Privacy consent'),
    footer: t(`每块权限用来做什么 ${consentUrl()}`, `What each permission is for: ${consentUrl()}`),
  }), { ...about, now });
}

// Whether the recorded consent is missing or for an older disclaimer.
export function consentOutdated(consent) {
  return !consent || consent.version !== PRIVACY_CONSENT_VERSION;
}

export function consentShown(consent, { botOnly = false } = {}) {
  if (!consent) return t('未确认', 'not confirmed');
  const without = PARTS().filter(({ value }) => !consent.capabilities.includes(value)).map(({ label }) => label);
  const shown = consentAnswer(consent, { botOnly }) === 'decline' ? t('不同意', 'not agreed')
    : without.length ? t(`同意，不含${list(without)}`, `agreed, except ${list(without)}`) : t('同意', 'agreed');
  return consentOutdated(consent) ? t(`${shown}（说明已更新，需要重新确认）`, `${shown} (the notice changed; confirm again)`) : shown;
}
