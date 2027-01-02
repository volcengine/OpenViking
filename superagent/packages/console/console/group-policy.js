// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { t } from './i18n.js';

const button = (text, onclick, attrs = {}) => h('button', { type: 'button', class: 'btn small', onclick, ...attrs }, text);
const hint = (text) => h('p', { class: 'muted' }, text);
const input = (value, attrs = {}) => h('input', { value, ...attrs });

function editorDialog(title, content, footer, apply) {
  const cancel = button(t("取消"), () => dialog.close());
  const dialog = h('dialog', { class: 'group-policy-picker gov-dialog', 'aria-label': title },
    h('header', {}, h('h2', {}, title), button(t("关闭"), () => dialog.close())),
    content, h('footer', {}, footer, cancel, apply));
  return dialog;
}

// Keep selected scopes even when the bot directory is partial or unavailable.
const groupKey = g => JSON.stringify([g.connectorInstance, g.tenantKey, g.chatId]);
const groupId = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{3,125}$/.test(id);
const validScope = g => groupId(g?.chatId) && typeof g.connectorInstance === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(g.connectorInstance)
  && typeof g.tenantKey === 'string' && g.tenantKey.length > 0 && g.tenantKey.length <= 1024
  && g.tenantKey !== '-' && g.tenantKey === g.tenantKey.trim() && !/[\x00-\x1f\x7f]/.test(g.tenantKey);
const directoryGroup = item => groupId(item?.id)
  && (!item.type || item.type === 'group') && (!item.source || item.source === 'lark');

export function groupChoices(items, selected, scopes = []) {
  const directory = new Map();
  for (const item of items) if (directoryGroup(item) && !directory.has(item.id)) directory.set(item.id, item);
  const rows = new Map();
  const byId = Map.groupBy(scopes.filter(validScope), group => group.chatId);
  for (const [id, item] of directory) {
    const name = String(item.name ?? '').trim();
    const matches = byId.get(id) ?? [];
    if (!matches.length) rows.set(id, { id, name, group: { chatId: id }, external: item.external === true, unknown: true });
    for (const { connectorInstance, tenantKey, external } of matches) {
      const group = { connectorInstance, tenantKey, chatId: id };
      rows.set(groupKey(group), { id, name, group, external: external === true || item.external === true, unknown: typeof external !== 'boolean' });
    }
  }
  for (const group of selected) {
    if (!validScope(group)) continue;
    const key = groupKey(group);
    const id = group.chatId;
    if (!rows.has(key)) rows.set(key, { id, group, missing: true, name: '' });
  }
  const names = new Set(), duplicate = new Set();
  for (const { name } of rows.values()) {
    if (names.has(name)) duplicate.add(name);
    names.add(name);
  }
  return [...rows.values()].map(row => ({ ...row, disambiguate: !row.name || duplicate.has(row.name) }));
}

function groupPicker(data, client, changed, modal) {
  if (!Array.isArray(data.whitelist)) {
    return { control: hint(t("飞书内部白名单（{0} 个群）", data.whitelistCount ?? '—')), values: () => ({}) };
  }
  let groups = data.whitelist.slice();
  const label = h('span');
  const setCount = () => {
    label.textContent = t("选择白名单群（{0}）", groups.length);
  };
  setCount();
  const control = button(label, open, { class: 'btn small gov-pick', 'aria-haspopup': 'dialog' });
  function open() {
    const chosen = new Map(groups.map(g => [groupKey(g), g]));
    const search = input('', { type: 'search', autofocus: true, placeholder: t("搜索群名"), 'aria-label': t("搜索群名"), oninput: draw });
    const refresh = button(t("刷新"), load);
    const picked = input('', { type: 'checkbox', onchange: draw });
    const count = h('span', { class: 'gov-picked', 'aria-live': 'polite' });
    const note = h('p', { class: 'muted', role: 'status' });
    const list = h('div', { class: 'gov-group-list' });
    const apply = button(t("确定"), () => {
      if (isDifferent()) {
        groups = [...chosen.values()];
        setCount();
        changed();
      }
      dialog.close();
    }, { class: 'btn primary' });
    const isDifferent = () => chosen.size !== groups.length || groups.some(g => !chosen.has(groupKey(g)));
    const dialog = editorDialog(t("飞书内部白名单"), h('div', { class: 'gov-directory' },
      hint(t("按连接器、租户和群 ID 授权。仅可选择已确认的内部群。")),
      h('div', { class: 'gov-search mini-search' }, search, refresh),
      h('label', { class: 'gov-only' }, picked, t("只看已选")), note, list,
    ), count, apply);
    let items = [], scopes = [];
    let state = 'loading';
    let partial = false;
    function updateCount() {
      count.textContent = t("已选 {0} 个群", chosen.size);
      apply.disabled = !isDifferent();
    }
    function draw() {
      updateCount();
      const rows = groupChoices(items, [...groups, ...chosen.values()], scopes);
      const query = search.value.trim().toLocaleLowerCase();
      const visible = rows.filter(row => (!picked.checked || chosen.has(groupKey(row.group))) &&
        (!query || row.name.toLocaleLowerCase().includes(query) || groupKey(row.group).toLowerCase().includes(query)));
      const tips = {
        loading: t("正在读取飞书群聊…"),
        failed: t("群列表读取失败，已选群仍保留。请重试。"),
        forbidden: t("机器人没有读取群列表的权限。已选群仍保留。"),
        unknown: t("当前实例未连接飞书。已选群仍保留。"),
      };
      note.textContent = state !== 'ok' ? tips[state] || tips.failed
        : partial ? t("当前只显示部分已加入的群，未显示的已选群将保留。")
        : !items.length ? t("机器人尚未加入飞书群。将机器人添加到群后，请稍等一分钟再刷新。")
        : !visible.length ? t("没有符合条件的群聊。") : '';
      list.replaceChildren();
      for (const row of visible) {
        const key = groupKey(row.group);
        const unavailable = row.external || row.unknown || row.missing;
        const check = input('', { type: 'checkbox', checked: chosen.has(key), disabled: unavailable && !chosen.has(key) });
        check.addEventListener('change', () => {
          const index = document.activeElement === check
            ? Array.from(list.querySelectorAll('input:enabled')).indexOf(check) : -1;
          if (check.checked) {
            chosen.set(key, row.group);
          } else chosen.delete(key);
          draw();
          // The selected-only filter can remove this row. Keep focus in the directory.
          if (index >= 0) {
            const controls = list.querySelectorAll('input:enabled');
            const target = controls[Math.min(index, controls.length - 1)] ?? picked;
            target.focus();
          }
        });
        const title = row.name || (row.missing ? t("未在当前群列表中找到") : t("未命名群聊"));
        const detail = row.external ? t("外部群不可委派")
          : row.unknown ? t("尚未确认内部群，请在收到群消息后刷新") : '';
        list.append(h('label', { class: 'gov-group-row' }, check,
          h('span', {}, title, row.group.tenantKey && h('small', {}, t("连接器 {0} · 租户 {1}", row.group.connectorInstance, row.group.tenantKey)),
            detail && h('small', {}, detail)),
          row.disambiguate && h('small', { class: 'num', title: row.id }, '…' + row.id.slice(-8))));
      }
    }
    async function load() {
      refresh.disabled = true;
      state = 'loading';
      items = [];
      scopes = [];
      draw();
      try {
        const { chats } = await client.lark();
        if (!dialog.open || !dialog.isConnected) return;
        if (!Array.isArray(chats?.items)) throw new Error('unavailable');
        state = chats.state;
        items = state === 'ok' ? chats.items.filter(directoryGroup) : [];
        partial = Boolean(chats.hasMore);
        for (let i = 0; i < items.length; i += 300) {
          const chatIds = items.slice(i, i + 300).map(item => item.id);
          const result = await client.saveGroupPolicy({ action: 'group_scopes', chatIds });
          if (!dialog.open || !dialog.isConnected) return;
          if (!Array.isArray(result.groups)) throw new Error('unavailable');
          scopes.push(...result.groups);
        }
      } catch {
        state = 'failed';
        items = [];
      }
      if (dialog.open) { refresh.disabled = false; draw(); }
    }
    modal(dialog, isDifferent);
    void load();
  }
  return { control, values: () => ({ whitelist: groups.slice() }) };
}

// The directory and pending requests belong to this instance and this page only.
export function groupPolicyPanel(client) {
  const badge = h('span', { class: 'chip', 'data-status': 'permissions' });
  const notice = h('p', { class: 'muted', role: 'status' });
  const fields = h('fieldset', { disabled: true });
  const reload = button(t("重新读取"), () => {
    if (!dirty || confirm(t("重新读取将丢弃未保存的群权限修改，继续吗？"))) void refresh();
  });
  const save = button(t("保存权限"), () => {
    if (save.disabled || !dirty) return;
    void refresh({ action: 'permissions', expected: saved.permissionsRevision, ...values() });
  }, { class: 'btn primary small', 'data-save': 'permissions', disabled: true });
  const panel = h('details', { class: 'panel fold group-policy gov-permissions' },
    h('summary', {}, t("飞书群权限"), badge),
    h('div', { class: 'panel-body' },
      hint(t("适用于本实例的所有飞书群，不影响私聊。")), fields,
      h('div', { class: 'group-actions' }, reload, save), notice));
  let saved, values, dirty = false, locked = true, opened = false;
  let dialog, pickerChanged, closed = false;
  const hash = location.hash;
  panel.addEventListener('toggle', () => {
    if (panel.open && !opened) {
      opened = true;
      void refresh();
    }
  });
  function modal(node, changed) {
    dialog = node;
    pickerChanged = changed;
    node.addEventListener('close', () => {
      dialog = pickerChanged = null;
      node.remove();
    }, { once: true });
    panel.append(node);
    node.showModal();
  }
  function pending() {
    return dirty || pickerChanged?.();
  }
  function warn(e) {
    if (pending()) {
      e.preventDefault();
      e.returnValue = '';
    }
  }
  function leave() {
    if (panel.isConnected && pending() && !confirm(t("放弃未保存的群权限修改？"))) return false;
    closed = true;
    window.removeEventListener('beforeunload', warn);
    dialog?.close();
    return true;
  }
  function render(data) {
    const enabled = input('', { type: 'checkbox', role: 'switch', checked: data.permissionsEnabled });
    const choice = (id, title) => h('label', {}, input(id,
      { type: 'radio', name: 'internalAccess', checked: data.internalAccess === id }), title);
    const access = h('div', { class: 'gov-access', role: 'radiogroup', 'aria-label': t("内部白名单群") },
      choice('delegate', t("允许委派任务")), choice('observe_only', t("仅旁听")));
    const groups = groupPicker(data, client, changed, modal);
    const policy = h('div', { class: 'group-rules' },
      h('div', { class: 'group-line' }, groups.control, access),
      h('div', { class: 'group-line' }, t("未选中的内部群和成员属性未知的群"), h('span', {}, t("仅旁听"))),
      h('div', { class: 'group-line' }, t("含外部成员群"), h('span', {}, t("自动脱敏，禁止委派"))));
    const disabled = hint(t("关闭时沿用原有群权限，保留白名单。"));
    fields.replaceChildren(h('label', {}, enabled, t("启用飞书群权限")), policy, disabled);
    values = () => ({
      permissionsEnabled: enabled.checked, internalAccess: access.querySelector(':checked').value,
      ...groups.values(),
    });
    const original = JSON.stringify(values());
    function changed() {
      policy.hidden = !enabled.checked;
      disabled.hidden = enabled.checked;
      dirty = original !== JSON.stringify(values());
      badge.textContent = dirty ? t("未保存") : enabled.checked ? t("已生效") : t("未启用");
      badge.className = 'chip' + (dirty ? ' warn' : enabled.checked ? ' ok' : '');
      save.disabled = locked || !dirty;
      notice.textContent = '';
    }
    fields.onchange = changed;
    changed();
  }
  async function refresh(body) {
    if (closed || reload.disabled) return;
    fields.disabled = save.disabled = reload.disabled = true;
    notice.textContent = body ? t("保存中…") : t("读取中…");
    try {
      const next = await (body ? client.saveGroupPolicy(body) : client.groupPolicy());
      if (closed || !panel.isConnected) return;
      const state = next.sections?.permissions;
      if (state === 'invalid') {
        locked = true;
        badge.className = 'chip bad';
        badge.textContent = t("配置无效");
        notice.textContent = t("群权限配置异常，已暂停飞书群处理。请修复配置并重新读取。");
        return;
      }
      if (typeof next.permissionsRevision !== 'string' || !next.permissionsRevision || typeof next.permissionsEnabled !== 'boolean'
          || state !== (next.permissionsEnabled ? 'applied' : 'disabled')
          || !['delegate', 'observe_only'].includes(next.internalAccess)
          || !Array.isArray(next.whitelist)
          || !next.whitelist.every(g => validScope(g) && Object.keys(g).length === 3)
          || new Set(next.whitelist.map(groupKey)).size !== next.whitelist.length) throw new Error();
      saved = next;
      locked = next.writable === false;
      render(next);
      if (locked) notice.textContent = t("群权限为只读。");
      else if (body) notice.textContent = t("权限已保存");
    } catch (error) {
      if (closed || !panel.isConnected) return;
      if (!body) locked = true;
      if (error.status === 409 && error.code !== 'busy') {
        locked = true;
        notice.textContent = t("群权限已在其他窗口修改。请核对后重新读取。");
      } else if (error.status === 403 || error.status === 401) {
        locked = true;
        notice.textContent = t("无权管理群权限，请使用管理台 API key 登录。");
      } else {
        notice.textContent = body ? t("未能确认保存结果，请重新读取。") : t("无法读取群权限，请重试。");
      }
    } finally {
      fields.disabled = locked;
      save.disabled = locked || !dirty;
      reload.disabled = false;
    }
  }
  window.addEventListener('beforeunload', warn);
  return { panel, hash, leave };
}
