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
      label: t('同意', 'Agree') },
    { value: 'decline', access: 'bot', capabilities: [],
      label: t('不同意', 'Do not agree'),
      ...(typed ? { disabled: true, hint: t('填 App ID 接入时不能选，要靠你的授权认出主人', 'not with a typed App ID, which only your login ties to you') }
        : { hint: t('只有机器人权限，不能以你的身份读取信息', 'Only bot permissions. It cannot read information as you.') }) },
  ];
}

export function consentNotice({ role = null } = {}) {
  const messages = role !== 'qa';
  return {
    title: t('同意个人授权后，SuperAgent 会以你的身份使用飞书：', 'If you grant personal access, SuperAgent will use Feishu/Lark on your behalf.'),
    rows: [
      [t('能看', 'Can view'), t(`你能看到的${messages ? '聊天、邮件、' : ''}文档、日历、通讯录、任务和会议纪要（限已授权范围）`,
        `${messages ? 'Chats, mail, documents' : 'Documents'}, calendars, contacts, tasks and meeting notes you can access, within the permissions granted.`)],
      [t('能改', 'Can change'), t(`帮你修改或删除文档、日程、任务${messages ? '，添加或移除群成员' : ''}，操作记在你名下。`,
        `Edit or delete documents, events and tasks${messages ? ', and add or remove group members' : ''}. These actions are recorded under your name.`)],
    ],
  };
}

// Said once they have answered: neither answer is final.
export function consentLater(access) {
  return access === 'bot'
    ? t('可在飞书开放平台修改权限，重新授权请运行 setup',
      'Edit permissions in the developer console. Run setup to grant access later.')
    : t('可在飞书开放平台修改权限', 'Edit permissions in the Feishu/Lark developer console.');
}

// The notice and the answers in each language, for a page that can change its
// language while it shows them (the console).
export function consentPage(about = {}) {
  const spoken = language();
  const choices = (options) => consentChoices(options).map(({ value, access, label, hint, disabled = false }) => (
    { value, access, label, ...(hint ? { hint } : {}), disabled, later: consentLater(access) }));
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
export async function askConsent(prompter, { answer = null, now, ...about } = {}) {
  const { title, rows } = consentNotice(about);
  prompter.notice(title, rows);
  const choices = consentChoices(about);
  const at = choices.findIndex(({ value, disabled }) => value === answer && !disabled);
  return consentTo(await prompter.select(t('同意它用你的身份读写飞书吗', 'Let it read and write Feishu/Lark as you?'), choices, {
    initial: at < 0 ? null : at, label: t('隐私授权', 'Privacy consent'),
    footer: t(`权限说明 ${consentUrl()}`, `Permissions ${consentUrl()}`),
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
