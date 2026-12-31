// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { LANGUAGES, language, setLanguage, t } from './i18n.mjs';

// Whether the owner of a Feishu/Lark instance lets it act as them, which is all
// that is kept of the answer (agents[].larkMessageAccess). `owner`: it reads and
// changes what they can. `bot`: it has the bot's own access and no login of
// theirs. Asked once for a new app, before either of its pages opens, and again
// when the owner opens it in setup. A single permission is added or taken off
// in the developer console, which is what the owner is told once they have
// answered (consentLater).

// Which permissions are asked for, and what each group of them is for, is a page
// of the docs: the terminal says what decides the answer, and links there.
export const consentUrl = () => `https://docs.openviking.ai/${language()}/superagent/lark-permissions`;

// The two answers. `typed`: only the owner's login tells whose an app is whose
// App ID was typed in.
export function consentChoices({ typed = false } = {}) {
  return [
    { value: 'agree', access: 'owner', label: t('同意', 'Agree') },
    { value: 'decline', access: 'bot', label: t('不同意', 'Do not agree'),
      ...(typed ? { disabled: true, hint: t('填 App ID 接入时不能选，要靠你的授权认出主人', 'not with a typed App ID, which only your login ties to you') }
        : { hint: t('只有机器人权限，不能以你的身份读取信息', 'Only bot permissions. It cannot read information as you.') }) },
  ];
}

export function consentNotice() {
  return {
    title: t('同意个人授权后，SuperAgent 会以你的身份使用飞书：', 'If you grant personal access, SuperAgent will use Feishu/Lark on your behalf.'),
    rows: [
      [t('能看', 'Can view'), t('你能看到的聊天、邮件、文档、日历、通讯录、任务和会议纪要（限已授权范围）',
        'Chats, mail, documents, calendars, contacts, tasks and meeting notes you can access, within the permissions granted.')],
      [t('能改', 'Can change'), t('帮你修改或删除文档、日程、任务，添加或移除群成员，操作记在你名下。',
        'Edit or delete documents, events and tasks, and add or remove group members. These actions are recorded under your name.')],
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
export function consentPage() {
  const spoken = language();
  const choices = (options) => consentChoices(options).map(({ value, access, label, hint, disabled = false }) => (
    { value, access, label, ...(hint ? { hint } : {}), disabled, later: consentLater(access) }));
  try {
    return Object.fromEntries(Object.keys(LANGUAGES).map((name) => {
      setLanguage(name);
      return [name, { ...consentNotice(), url: consentUrl(), choices: choices(), typedChoices: choices({ typed: true }) }];
    }));
  } finally {
    setLanguage(spoken);
  }
}

// The access an answer comes to. Null for one that is not on offer.
export const consentTo = (value, about) => consentChoices(about).find((choice) => choice.value === value && !choice.disabled)?.access ?? null;

// The notice, then the question. No row starts out chosen the first time, so
// Enter alone agrees to nothing; `answer` is the access an instance has already.
// ← (GoBack) is left to the caller. Resolves with the access.
export async function askConsent(prompter, { answer = null, typed = false } = {}) {
  const { title, rows } = consentNotice();
  prompter.notice(title, rows);
  const choices = consentChoices({ typed });
  const at = choices.findIndex(({ access, disabled }) => access === answer && !disabled);
  return consentTo(await prompter.select(t('同意它用你的身份读写飞书吗', 'Let it read and write Feishu/Lark as you?'), choices, {
    initial: at < 0 ? null : at, label: t('隐私授权', 'Privacy consent'),
    footer: t(`权限说明 ${consentUrl()}`, `Permissions ${consentUrl()}`),
  }), { typed });
}

export const consentShown = (access) => (access === 'bot' ? t('不同意', 'not agreed') : t('同意', 'agreed'));
