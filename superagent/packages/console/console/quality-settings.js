// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { validEp, validKey } from './quality-ark.js';
import { browserStorage } from './storage.js';

// One tab, across the local console's instances and analysis views. Keep
// the model credential separate from the persistent console sign-in key.
export function arkSession(store = browserStorage(() => globalThis.sessionStorage)) {
  const field = (name,valid) => ({
    read() {
      const value = store.getItem(name);
      return valid(value) ? value : '';
    },
    write(value) {
      const clean = value.trim();
      if (valid(clean)) store.setItem(name,clean);
      else store.removeItem(name);
    },
  });
  const ep = field('superagent-console-ark-ep',validEp);
  const key = field('superagent-console-ark-key',validKey);
  return {ep,key,clear() { ep.write(''); key.write(''); }};
}
const session = arkSession();
export const clearArkSession = () => session.clear();

export function modelSettings({h,onchange,description}) {
  const input = (name,attrs) => h('input',{'aria-label':name,autocomplete:'off',spellcheck:'false',...attrs});
  const ep = input('EP ID',{type:'text',maxlength:96,placeholder:t("输入 ep- 开头的接入点 ID")});
  ep.value = session.ep.read();
  // A saved key is never copied back into the DOM, even in a password field.
  const secret = input('API Key',{type:'password',maxlength:512,autocomplete:'new-password'});
  const field = (text,el) => h('label',{class:'qa-run-field'},text,el);
  const fields = h('div',{class:'qa-settings-grid'},field('EP ID',ep),field('API Key',secret));
  const note = h('span',{class:'qa-run-error',role:'alert'});
  const endpoint = h('span',{class:'qa-ark-endpoint'});
  const saved = h('span',{class:'qa-ark-saved'},t("API Key 已设置"));
  const edit = h('button',{type:'button',class:'qa-reset',onclick:()=>expand(fields.hidden)});
  const clear = h('button',{type:'button',class:'qa-reset',onclick:reset},t("清除设置"));
  const hint = h('div',{class:'muted'},t("批量分析和任务历程共用。当前标签页刷新后保留，退出登录时清除。"));
  const panel = h('section',{class:'qa-model'},
    h('div',{class:'life-flex qa-ark-head'},h('b',{},t("火山方舟")),endpoint,saved,
      h('div',{class:'life-flex'},edit,clear)),
    fields,note,hint,description && h('div',{class:'muted'},description));
  const read = () => ep.value.trim();
  const valid = () => validEp(read());
  const hasKey = () => secret.value ? validKey(secret.value.trim()) : !!session.key.read();
  let credentialsChanged;
  function update() {
    const configured = hasKey();
    const ready = valid() && configured;
    secret.placeholder = configured ? t("已设置，输入可替换") : t("输入方舟 API Key");
    saved.hidden = !configured;
    endpoint.textContent = fields.hidden ? read() : '';
    clear.hidden = !read() && !configured && !secret.value;
    edit.hidden = !ready;
    edit.textContent = fields.hidden ? t("修改") : t("收起");
    edit.setAttribute('aria-expanded',String(!fields.hidden));
    hint.hidden = fields.hidden;
    note.textContent=ep.hasAttribute('aria-invalid') ? t("请填写 ep- 开头的火山方舟接入点 ID。") :
      secret.hasAttribute('aria-invalid') ? t("API Key 只能包含可见的英文字符、数字和符号，不能有空格。") : '';
  }
  function expand(open,focus=true) {
    fields.hidden = !open;
    update();
    if (open && focus) ep.focus();
  }
  function reset() {
    session.clear();
    secret.value = ep.value = '';
    ep.removeAttribute('aria-invalid');
    secret.removeAttribute('aria-invalid');
    expand(true);
    onchange?.();
    credentialsChanged?.();
  }
  ep.oninput = () => {
    ep.removeAttribute('aria-invalid');
    session.ep.write(read());
    update();
    onchange?.();
  };
  ep.onblur = () => {
    ep.value = read();
    if (read() && !valid()) ep.setAttribute('aria-invalid','true');
    update();
  };
  secret.oninput = () => {
    secret.removeAttribute('aria-invalid');
    session.key.write(secret.value);
    update();
    credentialsChanged?.();
  };
  secret.onblur = () => {
    if (secret.value && !validKey(secret.value.trim())) secret.setAttribute('aria-invalid','true');
    else if (secret.value.trim() === session.key.read()) secret.value = '';
    update();
  };
  expand(!valid() || !hasKey(),false);
  return {panel,read,valid,hasKey,
    warn() {
      ep.setAttribute('aria-invalid','true');
      expand(true);
    },
    focusEp:() => expand(true),
    onKeyChange(fn) { credentialsChanged = fn; },
    focus:() => { expand(true,false); secret.focus(); },
    confirmedKey() {
      // Autofill can change an input without an input event.
      if (secret.value) session.key.write(secret.value);
      secret.value = '';
      session.ep.write(read());
      return session.key.read();
    },
  };
}
