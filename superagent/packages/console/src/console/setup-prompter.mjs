// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// `ovsa setup` for the console's page. The CLI's setup runs as it is; what its
// menus are for a page is worked out here, so the terminal is not touched:
// - setup starts on the instance picked on the page (`target`, `{ change: id }`
//   or `{ remove: id }`), and going back from there ends it;
// - a list of settings is told as rows (`menu`): the value `now`, what it is
//   `about`, whether it is `on` or `changed`, its `group`, and the `role` of the
//   ones that leave the list (save, discard, done).

import { t } from '../../../cli/src/i18n.mjs';
import { PromptAborted } from '../../../cli/src/prompt.mjs';
import { WebPrompter } from '../../../cli/src/web-prompter.mjs';

const ROLES = { save: 'save', quit: 'discard', done: 'done' };

// The settings by the names the CLI gives them; one it adds later shows without a group.
const groups = () => [
  [t('基本', 'Basics'), [t('机器人名字', 'Bot name'), t('工作目录', 'Workspace')]],
  ['Agent', [t('Agent 运行时', 'Agent runtime'), t('DSH 配置与技能', 'DSH configuration & skills')]],
  [t('消息渠道', 'Channels'), [t('接入的 IM', 'Connected IMs'), t('飞书应用', 'Feishu/Lark app'), t('主渠道', 'Primary channel'), t('邮箱', 'Mailboxes')]],
  [t('记忆与行为', 'Memory & behavior'), ['OpenViking', t('其他设置', 'Other settings')]],
];

function settingRow({ label, hint, value }) {
  const name = label.trim();
  if (ROLES[value]) return { label: name, role: ROLES[value], ...(value === 'save' && name !== t('保存', 'Save') ? { changed: true } : {}) };
  const mark = t('（已改）', ' (changed)');
  const changed = hint.endsWith(mark);
  const group = groups().find(([, names]) => names.includes(name))?.[0];
  return { label: name, now: changed ? hint.slice(0, -mark.length) : hint, ...(group ? { group } : {}), ...(changed ? { changed } : {}) };
}

// A row of 其他设置: `value · what it does`; the numbered ones are on or off.
function switchRow({ label, hint, value }) {
  if (ROLES[value]) return { label: label.trim(), role: ROLES[value] };
  const at = hint.lastIndexOf(' · ');
  const now = hint.slice(0, at);
  return { label: label.trim(), about: hint.slice(at + 3), ...(Number.isInteger(value) ? { on: now === t('开', 'on') } : { now }) };
}

export class SetupPrompter extends WebPrompter {
  constructor({ target = null, ...options } = {}) {
    super(options);
    this.target = target;
    this.entered = !target;
    this.extra = null;
  }

  // The CLI's title line, which the page has as its own.
  write(text) { if (this.entered) super.write(text); }

  // What was opened from a list is where the owner went, not what they answered.
  entry(kind, ...rest) {
    return kind === 'answer' && this.pending?.question.menu ? null : super.entry(kind, ...rest);
  }

  ask(question, read) {
    if (!this.entered) return Promise.reject(new Error(t('这个实例已经不在了，刷新后再试', 'This instance is gone; refresh and try again')));
    const extra = this.extra;
    this.extra = null;
    return super.ask({ ...question, ...extra }, read);
  }

  async confirm(question, initial) {
    if (!this.target?.remove) return super.confirm(question, initial);
    this.extra = { danger: true, yes: t('删除实例', 'Remove instance') };
    const yes = await super.confirm(question, initial);
    // What it was asked with has been read: only how it went stays.
    this.rewind(0);
    return yes;
  }

  async select(question, choices, options = {}) {
    const has = (value) => choices.some((choice) => choice.value === value);
    if (this.target) {
      const picked = choices.find(({ value }) => value?.id === (this.target.change ?? this.target.remove));
      // 要做什么, the CLI's first menu: answered by the page; asked again, it was gone back to.
      if (has('remove') && options.back === false) {
        if (this.entered) throw new PromptAborted();
        this.entered = Boolean(picked);
        if (picked) return this.target.remove ? 'remove' : picked.value;
      } else if (this.target.remove && picked) return picked.value;
    }
    const row = has('save') && has('quit') ? settingRow : has('done') && options.label === t('其他设置', 'Other settings') ? switchRow : null;
    if (row) this.extra = { menu: true, choices: choices.map(row) };
    return super.select(question, choices, options);
  }
}
