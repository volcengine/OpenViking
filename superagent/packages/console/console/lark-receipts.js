// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { t } from './i18n.js';

export function receiptPanel(client) {
  const panel = h('section', { class: 'panel panel-gap lark-receipts', 'aria-label': t("自动表情回执") });
  const status = h('span', { role: 'status', class: 'muted' });
  const fields = [
    ['enabled', t("自动表情回执"), t("接手需要等待的请求时，在原消息上添加 OnIt。关闭后不再自动确认，助手仍可按人设主动确认。")],
    ['p2p', t("私聊"), t("在飞书单聊中确认收到请求。")],
    ['group', t("群聊"), t("仅回应允许介入的群消息，原有群聊权限和旁听规则仍然生效。")],
    ['autoRemove', t("完成后移除表情"), t("关闭后，已添加的回执会保留在原消息上。")],
    ['textFallback', t("失败时用文字确认"), t("仅在飞书明确拒绝表情权限且允许回复时发送一次。发送结果不确定时不补发。")],
  ];
  const controls = new Map();
  let saved, writable, busy = true;
  function refresh() {
    for (const [key, control] of controls) {
      control.checked = saved[key];
      control.disabled = !writable || busy || (key !== 'enabled' && !saved.enabled);
    }
  }
  async function load(notice = '') {
    try {
      const data = await client.larkReceipts();
      saved = data.settings;
      writable = data.writable;
      busy = false;
      refresh();
      status.textContent = writable ? notice || t("更改自动保存，对新消息生效") : t("只读");
    } catch {
      busy = true;
      for (const control of controls.values()) control.disabled = true;
      status.replaceChildren(t("读取设置失败"), ' ', h('button', { class: 'btn small', onclick: () => load() }, t("重试")));
    }
  }
  async function change(key, checked) {
    if (busy || !writable) return;
    busy = true;
    for (const control of controls.values()) control.disabled = true;
    status.textContent = t("保存中…");
    try {
      const data = await client.saveLarkReceipts({ expected: saved, settings: { ...saved, [key]: checked } });
      saved = data.settings;
      busy = false;
      refresh();
      status.textContent = t("已保存，对新消息生效");
    } catch (error) {
      await load(error.status === 409 ? t("设置已在其他页面修改，已重新载入") : t("保存未确认，已重新读取当前设置"));
    }
  }
  const rows = fields.map(([key, title, hint]) => {
    const input = h('input', { type: 'checkbox', role: 'switch', 'aria-label': title, disabled: true,
      onchange: event => change(key, event.target.checked) });
    controls.set(key, input);
    return h('label', {}, h('span', {}, h('strong', {}, title), h('small', {}, hint)), input);
  });
  panel.append(rows[0], h('div', { class: 'receipt-options' }, rows.slice(1)), status);
  void load();
  return panel;
}
