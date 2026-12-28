// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { t } from './i18n.js';

const button = (text, onclick, attrs = {}) => h('button', { type: 'button', class: 'btn small', onclick, ...attrs }, text);
const field = (title, control) => h('label', {}, title, control);
const hint = (text) => h('p', { class: 'muted' }, text);
const input = (value, attrs = {}) => h('input', { value, ...attrs });
const area = (value, rows, attrs = {}) => h('textarea', { rows, ...attrs }, value);
const split = (value, delimiter) => value.split(delimiter).map((s) => s.trim()).filter(Boolean);

// Status reads must never patch form controls. Ignore late replies after a save, reload or close.
export function watchApplication(client, initial, update, delay = 1500) {
  let timer;
  let stopped = false;
  let remaining = 6;
  async function check() {
    let data;
    try {
      data = await client.governance();
    } catch {
      if (!stopped) update(null);
      return;
    }
    if (stopped) return;
    if (data.revision !== initial.revision) {
      update(data, 'conflict');
      return;
    }
    const pending = data.sections ? data.sections.persona === 'pending' : !data.applied && data.status === 'pending';
    remaining -= 1;
    update(data, pending && !remaining ? 'timeout' : '');
    if (pending && remaining && !stopped) timer = setTimeout(check, delay);
  }
  timer = setTimeout(check, delay);
  return () => { stopped = true; clearTimeout(timer); };
}

const symbols = {
  lock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  save: 'M5 3h12l4 4v13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2zM8 3v6h8V3M7 21v-7h10v7',
  reload: 'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6',
  check: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7.5 12l3 3 6-6',
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  rules: 'M3 6l1.5 1.5L7 4.5M11 6h10M3 12l1.5 1.5L7 10.5M11 12h10M3 18l1.5 1.5L7 16.5M11 18h10',
  chat: 'M6 19l-3 2V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3zM7 9h10M7 13h6',
  quiet: 'M4 5l16 15M6 7a6 6 0 0 0 0 2c0 5-2 6-2 7h12M9 4a6 6 0 0 1 9 5c0 2 .3 3 1 5M10 20a3 3 0 0 0 4 0',
  shield: 'M12 2l8 3v6c0 5-4 9-8 11-4-2-8-6-8-11V5zM8.5 11.5l2.5 2.5 4.5-5',
  quota: 'M3 6h5M12 6h9M3 18h9M16 18h5M8 4h4v4H8zM12 16h4v4h-4z',
  add: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6L6 18',
  edit: 'M15 5l4 4M4 16l-1 5 5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0z',
  prev: 'M15 6l-6 6 6 6', next: 'M9 6l6 6-6 6',
  group: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 4a4 4 0 0 1 0 8M18 14a5 5 0 0 1 4 5v1',
};

function icon(key) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'btn-icon gov-icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', symbols[key]);
  svg.append(path);
  return svg;
}
const heading = (key, title, extra = null) => h('h2', {}, icon(key), title, extra);
const iconButton = (key, label, click) => button(icon(key), click, { 'aria-label': label, title: label, class: 'gov-icon-btn' });

// A native dialog keeps keyboard focus in the edit, with no changes to the main draft until Apply.
function editorDialog(title, content, footer, apply, canClose) {
  function requestClose(reason) {
    if (!canClose || canClose(reason)) dialog.close();
  }
  const dismiss = () => requestClose('dismiss');
  const dialog = h('dialog', { class: 'gov-dialog', 'aria-label': title },
    h('header', {}, h('h2', {}, title), iconButton('close', t("关闭"), dismiss)),
    content, h('footer', {}, footer, button(t("取消"), () => requestClose('cancel')), apply));
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  return dialog;
}

function ruleEditor(values, changed, modal) {
  const rules = values.slice();
  const count = h('span', { class: 'gov-count num' });
  const list = h('div', { class: 'gov-rules', role: 'region', tabindex: 0, 'aria-label': t("常驻行为约束") });
  const add = button([icon('add'), t("添加规则")], () => open(rules.length), { class: 'btn small gov-add' });
  function open(index) {
    const creating = index === rules.length;
    const text = area(rules[index] ?? '', 6, { required: true, maxlength: 4096, autofocus: true,
      'aria-label': t("常驻规则"), placeholder: t("输入一条常驻行为约束") });
    const original = text.value;
    const title = creating ? t("添加规则") : t("编辑第 {0} 条规则", index + 1);
    const remove = !creating && button(t("删除规则"), () => {
      if (!window.confirm(t("确定删除第 {0} 条规则吗？", index + 1))) return;
      rules.splice(index, 1);
      finish();
    }, { class: 'btn gov-remove' });
    const ok = button(t("确定"), () => {
      text.setCustomValidity(text.value.trim() ? '' : t("请填写规则内容。"));
      if (!text.reportValidity()) return;
      rules[index] = text.value.trim();
      finish();
    }, { class: 'btn primary' });
    const dialog = editorDialog(title, text, remove, ok, () =>
      text.value === original || window.confirm(t("放弃本次编辑吗？")));
    function finish() {
      dialog.close();
      draw();
      changed();
      const next = list.children[Math.min(index, rules.length - 1)] ?? add;
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest' });
    }
    modal(dialog, () => text.value !== original);
  }
  function draw() {
    const offset = list.scrollTop;
    count.textContent = rules.length;
    list.replaceChildren(...rules.map((rule, index) => button([
      h('span', { class: 'gov-index num' }, index + 1),
      h('span', { class: 'gov-rule-text' }, rule), icon('edit'),
    ], () => open(index), { class: 'gov-rule', 'aria-label': t("编辑第 {0} 条规则", index + 1) + ' ' + rule })));
    if (!rules.length) list.append(hint(t("暂无常驻规则")));
    list.scrollTop = offset;
  }
  draw();
  return {
    nodes: [h('div', { class: 'gov-line gov-rule-head' }, heading('rules', t("常驻行为约束"), count), add), list],
    values: () => rules.slice(),
  };
}

// Switching views only changes what is visible. A name or policy edit must
// not silently convert a custom SOUL.md into a form-generated document.
export function personaSavePlan(savedMode, view, { formChanged, sourceChanged }) {
  const mode = formChanged || sourceChanged ? view : savedMode;
  return {
    mode,
    discardForm: mode === 'markdown' && formChanged,
    replaceSource: mode === 'form' && (savedMode === 'markdown' || sourceChanged),
  };
}

function personaFields(data, changed, modal) {
  const name = input(data.displayName, { required: true, maxlength: 40 });
  const role = area(data.role, 4, { maxlength: 8192 });
  const tags = input(data.styleTags.join('，'), { title: t("用逗号分隔多个标签"), placeholder: t("用逗号分隔多个标签") });
  const markdown = area(data.soulMarkdown, 15, { spellcheck: 'false', class: 'mono' });
  // Preserve source bytes on policy-only edits, including CRLF normalized by the textarea.
  const originalText = markdown.value;
  const rules = ruleEditor(data.standingRules, changed, modal);
  const tagField = field(t("表达风格"), tags);
  const structured = h('div', { class: 'gov-stack' }, field(t("角色定位"), role), rules.nodes);
  const raw = h('div', { class: 'gov-source' }, field(t("SOUL.md 原文"), markdown));
  let view = data.mode;
  const formButton = button(t("结构化表单"), () => setMode('form'));
  const sourceButton = button('SOUL.md', () => setMode('markdown'));
  const note = hint('');
  const formValues = () => ({
    role: role.value.trim(),
    styleTags: tags.value === data.styleTags.join('，') ? data.styleTags : split(tags.value, /[,，\n]/),
    standingRules: rules.values(),
  });
  const initial = JSON.stringify(formValues());
  function plan() {
    return personaSavePlan(data.mode, view, {
      formChanged: JSON.stringify(formValues()) !== initial,
      sourceChanged: markdown.value !== originalText,
    });
  }
  function updateNote() {
    const { discardForm, replaceSource } = plan();
    note.hidden = !discardForm && !replaceSource;
    note.textContent = discardForm ? t("保存时使用 SOUL.md 原文，表单中的人设草稿不会合并。")
      : replaceSource ? t("保存时按表单生成 SOUL.md，原文中的自定义内容将被替换。") : '';
  }
  function setMode(next) {
    view = next;
    const source = view === 'markdown';
    tagField.hidden = structured.hidden = source;
    raw.hidden = !source;
    formButton.setAttribute('aria-pressed', String(!source));
    sourceButton.setAttribute('aria-pressed', String(source));
    updateNote();
  }
  setMode(view);
  return {
    panel: h('section', { class: 'gov-persona' },
      h('div', { class: 'gov-line' }, heading('person', t("人设")),
        h('div', { class: 'gov-modes' }, formButton, sourceButton)),
      h('div', { class: 'gov-identity' }, field(t("显示名称"), name), tagField), structured, raw, note),
    updateNote,
    confirmMode() {
      const { discardForm, replaceSource } = plan();
      if (discardForm) {
        return window.confirm(t("表单中的人设修改将被丢弃，仍要保存原文吗？"));
      }
      if (replaceSource) {
        return window.confirm(t("将用表单内容替换 SOUL.md 原文，继续吗？"));
      }
      return true;
    },
    values() {
      const { mode } = plan();
      return {
        mode, displayName: name.value.trim(), ...(mode === 'form' ? formValues() : {
          soulMarkdown: markdown.value === originalText ? data.soulMarkdown : markdown.value,
        }),
      };
    },
    draft: () => [name.value, role.value, tags.value, rules.values(), markdown.value],
  };
}

// Keep selected scopes even when the bot directory is partial or unavailable.
// A legacy ID is a pending selection, never a wildcard for matching scopes.
const groupKey = g => typeof g === 'string' ? g : JSON.stringify([g.connectorInstance, g.tenantKey, g.chatId]);
const directoryGroup = item => typeof item?.id === 'string' && /^oc_[a-zA-Z0-9_-]{3,125}$/.test(item.id)
  && (!item.type || item.type === 'group') && (!item.source || item.source === 'lark');

export function groupChoices(items, selected, scopes = []) {
  const directory = new Map();
  for (const item of items) if (directoryGroup(item) && !directory.has(item.id)) directory.set(item.id, item);
  const rows = new Map();
  for (const [id, item] of directory) {
    const name = String(item.name ?? '').trim();
    const matches = scopes.filter(g => g.chatId === id);
    if (!matches.length) rows.set(id, { id, name, group: id, external: item.external === true, unknown: true });
    for (const { connectorInstance, tenantKey, external } of matches) {
      const group = { connectorInstance, tenantKey, chatId: id };
      rows.set(groupKey(group), { id, name, group, external: external === true || item.external === true, unknown: external == null });
    }
  }
  for (const group of selected) {
    const key = groupKey(group);
    const id = group.chatId ?? group;
    if (!rows.has(key)) rows.set(key, { id, group, missing: true, name: directory.get(id)?.name ?? '' });
    if (typeof group === 'string') rows.get(key).pending = true;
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
    const pending = groups.filter(g => typeof g === 'string').length;
    label.textContent = pending ? t("选择白名单群（{0} 个待确认）", pending) : t("选择白名单群（{0}）", groups.length);
  };
  setCount();
  const control = button([icon('group'), label], open, { class: 'btn small gov-pick', 'aria-haspopup': 'dialog' });
  function open() {
    const chosen = new Map(groups.map(g => [groupKey(g), g]));
    const search = input('', { type: 'search', autofocus: true, placeholder: t("搜索群名"), 'aria-label': t("搜索群名"), oninput: draw });
    const refresh = button([icon('reload'), t("刷新")], load);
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
      hint(t("按连接器、租户和群 ID 授权。待确认的旧条目仅旁听，勾选对应内部群后会替换旧条目。")),
      h('div', { class: 'gov-search' }, search, refresh),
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
            chosen.delete(row.id);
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
        const detail = row.pending ? t("旧条目待确认，仅旁听") : row.external ? t("外部群不可委派")
          : row.unknown ? t("尚未确认内部群，请在收到群消息后刷新") : row.missing ? t("未在当前群列表中找到") : '';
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
        if (!dialog.open) return;
        if (!Array.isArray(chats?.items)) throw new Error('unavailable');
        state = chats.state;
        items = state === 'ok' ? chats.items.filter(directoryGroup) : [];
        partial = Boolean(chats.hasMore);
        if (items.length) {
          const result = await client.saveGovernance({ action: 'group_scopes', chatIds: items.map(item => item.id) });
          if (!Array.isArray(result.groups)) throw new Error('unavailable');
          scopes = result.groups;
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

function judgeDialog(data, client, modal, refresh, smartSelected, { runtimeIcon, runtimeLabel }) {
  const options = data.judgeSettings;
  const current = options.current;
  const modes = h('div', { class: 'gov-judge-modes', role: 'radiogroup', 'aria-label': t("判定方式") });
  const router = options.router;
  const availableRuntimes = options.runtimes ?? ['codex'];
  const savedMode = current?.source && current.source !== 'router' ? 'independent' : current?.source ?? (current ? 'api' : '');
  let mode = savedMode;
  let runtime = savedMode === 'independent' ? current.source
    : availableRuntimes.includes(router?.runtime) ? router.runtime : 'codex';
  const routerUnavailable = t("当前 Router 无法用于隔离判定，请选择可用的独立模型或自定义 API。");
  const labels = { router: t("跟随 Router"), independent: t("独立模型"), api: t("自定义 API") };
  const modeButtons = Object.entries(labels).map(([value, label]) => {
    const radio = input(value, { type: 'radio', name: 'judge-source', 'aria-label': label, checked: mode === value });
    modes.append(h('label', value === 'router' && !router?.available ? { title: routerUnavailable } : {}, radio, h('span', {}, label)));
    return radio;
  });
  const unavailable = value => value === 'router' && !router?.available;
  const stat = (label, value) => h('div', {}, h('small', {}, label), h('strong', {}, value));
  const followed = h('div', { class: 'gov-judge-summary', role: 'group', 'aria-label': t("当前 Router 设置") },
    stat('Runtime', [runtimeIcon(router?.runtime), runtimeLabel(router?.runtime)]),
    stat(t("模型"), router?.model || '—'), stat(t("推理强度"), router?.effort || t("模型默认")));
  const runtimeRow = h('div', { class: 'gov-judge-runtime' }, h('strong', {}, 'Runtime'));
  const runtimeGroup = h('div', { class: 'router-pill-group', role: 'group', 'aria-label': t("判定 Runtime") });
  runtimeRow.append(runtimeGroup);
  const runtimeButtons = availableRuntimes.map(id => {
    const control = button([runtimeIcon(id), runtimeLabel(id)], () => {
      if (id !== runtime && !pending) {
        runtime = id;
        void loadModels();
      }
    }, { class: 'router-pill', 'aria-label': runtimeLabel(id) });
    runtimeGroup.append(control);
    return [id, control];
  });
  const modelChoice = h('select', { required: true });
  const effort = h('select', {});
  const pair = h('div', { class: 'gov-judge-pair' }, field(t("判定模型"), modelChoice), field(t("推理强度"), effort));
  const independent = h('div', { class: 'gov-judge-fields' }, runtimeRow, pair);
  const selections = new Map();
  if (savedMode === 'independent') selections.set(runtime, { model: current.model, effort: current.effort ?? '' });
  const byRuntime = new Map([['codex', options.models ?? []]]);
  let catalog = [], loading = false, failed = false, sequence = 0;
  const fillEfforts = () => {
    const choice = catalog.find(entry => entry.id === modelChoice.value);
    const stored = selections.get(runtime);
    const selected = stored?.model === modelChoice.value ? stored.effort : '';
    effort.replaceChildren(h('option', { value: '' }, t("模型默认")),
      ...(choice?.efforts ?? []).map(level => h('option', { value: level, selected: level === selected }, level)));
    effort.disabled = !choice?.efforts?.length;
  };
  async function loadModels() {
    const id = runtime;
    const token = ++sequence;
    loading = !byRuntime.has(id);
    failed = false;
    catalog = [];
    update();
    if (loading) {
      try {
        const result = await client.saveGovernance({ action: 'judge_catalog', runtime: id });
        if (token !== sequence || !dialog.open) return;
        if (result.runtime !== id || !Array.isArray(result.models)) throw new Error('catalog');
        byRuntime.set(id, result.models);
      } catch {
        if (token !== sequence || !dialog.open) return;
        failed = true;
      }
    }
    loading = false;
    catalog = byRuntime.get(id) ?? [];
    const chosen = selections.get(id)?.model;
    modelChoice.replaceChildren(h('option', { value: '', disabled: true, selected: true }, t("选择已有模型")),
      ...catalog.map(entry => h('option', { value: entry.id }, entry.id)));
    if (catalog.some(entry => entry.id === chosen)) modelChoice.value = chosen;
    fillEfforts();
    update();
  }
  const detail = h('p', { class: 'gov-judge-detail', 'aria-live': 'polite' });
  const runtimeNotice = t("启用后将独立判定，不调用工具。判定会使用对应 Runtime 的模型额度。保存设置不会开启旁听。");
  const dataNotice = t("判定内容可能包括群消息、近期上下文、群名、称呼、人设摘要和进行中的任务标题。");
  const notice = h('p', { class: 'gov-judge-notice' });
  const provider = h('select', { required: true },
    h('option', { value: '', disabled: true, selected: savedMode !== 'api' }, t("选择判定接口")),
    options.providers.map(item => h('option', { value: item.api, selected: item.api === current?.api },
      ({ systemone: 'System One', decisions: 'OpenAI Decisions', chat: t("OpenAI 兼容 Chat") })[item.api])));
  const model = input(savedMode === 'api' ? current.model : '', { required: true, maxlength: 128, autocomplete: 'off', placeholder: t("填写模型或接入点 ID") });
  const url = input(current?.baseUrl ?? '', { type: 'url', required: true, maxlength: 2048, spellcheck: false, autocomplete: 'off' });
  const key = input('', { type: 'password', autocomplete: 'new-password', maxlength: 4096 });
  const threshold = input(current?.threshold ?? 0.5, { type: 'number', min: 0, max: 1, step: 'any', required: true });
  const thresholdField = field(t("唤醒阈值"), threshold);
  const thresholdHelp = hint(t("唤醒阈值越高，助手越少主动介入。取值大于 0 且不超过 1。"));
  const urlHelp = hint('');
  const keyHelp = hint('');
  const warning = h('div', { class: 'gov-judge-error', role: 'alert' });
  const apiFields = h('div', { class: 'gov-judge-fields' },
    h('div', { class: 'gov-judge-pair' }, field(t("判定接口"), provider), thresholdField), thresholdHelp,
    field(t("模型名称"), model), field(t("接口地址"), url), urlHelp,
    field(t("判定模型 API Key"), key), keyHelp);
  const panel = h('div', { class: 'gov-judge-body' },
    hint(t("群里没有明确 @ 助手时，判定模型会判断是否需要唤醒助手。唤醒后由助手决定是否回复。")),
    modes, detail, followed, independent, apiFields, notice, warning);
  const snapshot = () => JSON.stringify([mode, ...(mode === 'api'
    ? [provider.value, model.value, url.value, threshold.value]
    : mode === 'independent' ? [runtime, selections.get(runtime)?.model || '', selections.get(runtime)?.effort || ''] : [])]);
  const initial = snapshot();
  const edited = () => snapshot() !== initial || !!key.value;
  let pending = false;
  const save = button(t("保存判定模型"), () => submit(false), { class: 'btn primary', disabled: true });
  const remove = current && button(t("移除配置"), () => submit(true), { class: 'btn gov-remove' });
  const dialog = editorDialog(t("静默旁听判定模型"), panel, remove, save,
    reason => !pending && (reason === 'cancel' || !edited() || window.confirm(t("放弃本次编辑吗？"))));
  dialog.classList.add('gov-judge-dialog');
  function update() {
    for (const radio of modeButtons) radio.disabled = unavailable(radio.value);
    apiFields.hidden = mode !== 'api';
    followed.hidden = mode !== 'router';
    independent.hidden = mode !== 'independent';
    pair.hidden = loading || !catalog.length;
    runtimeButtons.forEach(([id, control]) => {
      control.className = 'router-pill' + (runtime === id ? ' active info' : '');
      control.setAttribute('aria-pressed', String(runtime === id));
    });
    effort.disabled = !catalog.find(entry => entry.id === modelChoice.value)?.efforts?.length;
    if (!mode) detail.textContent = '';
    else if (mode === 'independent') {
      detail.textContent = loading ? t("正在读取 {0} 的模型…", runtimeLabel(runtime))
        : failed ? t("无法读取 {0} 的模型，请检查登录或重试。", runtimeLabel(runtime))
        : !catalog.length ? t("{0} 当前没有可用模型，请先在该 Runtime 中配置模型或登录。", runtimeLabel(runtime))
        : t("固定使用所选 Runtime、模型和推理强度，不随 Router 切换。");
    } else if (mode === 'api') detail.textContent = t("使用单独的服务地址和密钥。");
    else detail.textContent = router?.available
      ? t("Runtime、模型和推理强度随 Router 自动更新。")
      : routerUnavailable;
    notice.textContent = mode === 'api'
      ? t("启用旁听后，所选服务会收到相关群消息及近期上下文，还可能收到群名、称呼、人设摘要和进行中的任务标题，可能产生费用。仅保存模型不会开启旁听或发起试用请求。")
      : mode ? runtimeNotice + ' ' + dataNotice : '';
    const backend = options.providers.find(p => p.api === provider.value);
    const keep = current && provider.value === current.api && url.value.trim().replace(/\/+$/, '') === current.baseUrl;
    threshold.disabled = thresholdHelp.hidden = thresholdField.hidden = provider.value === 'chat' || !backend;
    urlHelp.textContent = backend ? t("填写基础地址，不含末尾的 {0}。", backend.path) : '';
    key.required = !keep;
    key.placeholder = keep ? t("留空保留当前密钥") : t("输入该服务的 API Key");
    keyHelp.textContent = t("新密钥写入本机 secrets.env 的判定专用项，不会显示已保存的密钥。");
    save.disabled = pending || !edited() || !mode || unavailable(mode)
      || (mode === 'api' && !backend) || (mode === 'independent' && (loading || !catalog.length || !modelChoice.value));
    warning.textContent = '';
    threshold.setCustomValidity('');
    url.setCustomValidity('');
    model.setCustomValidity('');
    key.setCustomValidity('');
  }
  provider.addEventListener('change', () => {
    const backend = options.providers.find(p => p.api === provider.value);
    url.value = current?.api === provider.value ? current.baseUrl : backend?.baseUrl ?? '';
    model.value = current?.api === provider.value ? current.model : '';
    threshold.value = current?.api === provider.value ? current.threshold ?? 0.5 : 0.5;
    key.value = '';
    update();
  });
  url.addEventListener('input', () => { key.value = ''; });
  modes.addEventListener('change', event => {
    mode = event.target.value;
    key.value = '';
    sequence++;
    if (mode === 'independent') void loadModels();
    else update();
  });
  modelChoice.addEventListener('change', () => {
    selections.set(runtime, { model: modelChoice.value, effort: '' });
    fillEfforts();
    update();
  });
  effort.addEventListener('change', () => {
    selections.set(runtime, { model: modelChoice.value, effort: effort.value });
    update();
  });
  panel.addEventListener('input', update);
  dialog.addEventListener('close', () => { key.value = ''; }, { once: true });
  async function submit(removing) {
    if (pending) return;
    if (removing) {
      if (smartSelected()) {
        warning.textContent = t("请先切换到其他群聊策略并保存，再移除判定模型。");
        return;
      }
      if (!window.confirm(t("移除判定模型配置？本机保存的密钥会保留。"))) return;
    } else if (mode === 'api') {
      if (!model.value.trim()) model.setCustomValidity(t("请填写模型名称。"));
      if (!threshold.disabled && !(threshold.valueAsNumber > 0 && threshold.valueAsNumber <= 1)) {
        threshold.setCustomValidity(t("阈值必须大于 0 且不超过 1。"));
      }
      if (key.value && !/^[\x21-\x7e]+$/.test(key.value)) key.setCustomValidity(t("请检查密钥是否包含空格或换行。"));
      for (const field of [provider, model, url, threshold, key]) if (!field.reportValidity()) return;
    }
    const judge = removing ? null : mode === 'router' ? { source: 'router' }
      : mode === 'independent' ? { source: runtime, model: modelChoice.value, ...(effort.value ? { effort: effort.value } : {}) }
      : {
        api: provider.value, model: model.value.trim(), baseUrl: url.value.trim(),
        ...(!threshold.disabled ? { threshold: threshold.valueAsNumber } : {}),
        ...(key.value ? { apiKey: key.value } : {}),
      };
    pending = true;
    warning.textContent = '';
    save.textContent = t("正在保存…");
    for (const control of dialog.querySelectorAll('button, input, select')) control.disabled = true;
    try {
      const fresh = await client.saveGovernance({
        action: 'listen_judge', expected: data.revision, judgeRevision: options.revision, judge,
      });
      if (!dialog.open) return;
      if (!fresh.judgeSettings || fresh.judgeConfigured !== !removing
          || (!removing && (!fresh.judgeSettings.current || fresh.judgeSettings.current.source !== judge.source
            || fresh.judgeSettings.current.model !== judge.model || fresh.judgeSettings.current.effort !== judge.effort))) throw new Error('judge_unavailable');
      key.value = '';
      dialog.close();
      refresh(fresh);
    } catch (error) {
      pending = false;
      if (!dialog.open) return;
      for (const control of dialog.querySelectorAll('button, input, select')) control.disabled = false;
      save.textContent = t("保存判定模型");
      update();
      warning.textContent = ({
        judge_router_unavailable: t("当前 Router 无法用于隔离判定，请选择可用的独立模型或自定义 API。"),
        judge_model_unavailable: t("此模型或推理强度已不可用，请重新读取后选择。"),
        judge_busy: t("正在判定群消息，请稍后重试。"),
        judge_in_use: t("仍有群使用静默旁听，请先更改对应群的监听策略。"),
        judge_changed: t("配置已在其他窗口变更，请重新读取后再设置。"),
        judge_shared_key: t("专用密钥已被其他实例或环境使用，无法在此覆盖。"),
        judge_url: t("请使用 HTTPS 基础地址或本机地址，不带账号、查询参数和接口后缀。"),
        judge_key: t("请填写该接口的有效密钥。"),
        invalid_judge: t("请核对接口、模型名称及阈值。"),
      })[error.code] ?? t("未确认模型配置生效，请重新读取并检查实例状态。");
    }
  }
  update();
  modal(dialog, edited);
  if (mode === 'independent') void loadModels();
}


function policyFields(data, client, changed, modal, notify, runtimeUI) {
  function radio(name, value, title, description = '', unavailable = false) {
    const control = input(value, { type: 'radio', name, checked: data[name] === value, disabled: unavailable,
      'aria-label': title });
    return h('label', { class: 'gov-option' }, control,
      h('span', {}, h('strong', {}, title, value === 'silent_observer' && h('small', { hidden: !unavailable }, t("未配置判定模型"))),
        description && h('span', { class: 'gov-description' }, description)));
  }
  function toggle(active, title, description) {
    const control = input('', { type: 'checkbox', role: 'switch', checked: active, 'aria-label': title });
    return {
      control,
      row: h('label', { class: 'gov-switch' },
        h('span', {}, h('strong', {}, title), h('span', { class: 'gov-description' }, description)), control),
    };
  }
  const proactive = h('div', { class: 'gov-options', role: 'radiogroup', 'aria-label': t("群聊主动性策略") },
    radio('proactivity', 'mention_only', t("仅被 @ 时回复"), t("仅在被明确 @ 或私聊时回复，其余群消息静默归档，零打扰。")),
    radio('proactivity', 'silent_observer', t("静默旁听 · 按需介入（推荐）"),
      t("默认静默旁听群聊，只在能直接解决阻塞或明确需要协助时介入（推荐）。"), !data.judgeConfigured),
    radio('proactivity', 'proactive', t("积极协作者"), t("在关键讨论、待办遗漏或风险出现时主动补充简洁建议。")));
  const silent = proactive.querySelector('input[value="silent_observer"]');
  const judgeButton = button('', () => {
    judgeDialog(data, client, modal, fresh => {
      syncJudge(fresh);
      notify(fresh.judgeConfigured ? t("判定模型配置已生效，群聊策略未更改。") : t("判定模型配置已移除。"), fresh);
    }, () => silent.checked, runtimeUI);
  }, { class: 'btn small gov-judge', 'aria-haspopup': 'dialog' });
  const judgeCurrent = h('div', { class: 'gov-judge-current', hidden: true });
  function syncJudge(fresh) {
    data.judgeConfigured = fresh.judgeConfigured;
    data.judgeSettings = fresh.judgeSettings;
    silent.disabled = !data.judgeConfigured;
    proactive.querySelector('small').hidden = data.judgeConfigured;
    judgeButton.disabled = !data.judgeSettings;
    judgeButton.textContent = data.judgeConfigured ? t("管理判定模型") : t("配置判定模型");
    const { current, router } = data.judgeSettings ?? {};
    const follows = current?.source === 'router';
    const model = follows ? router?.model : current?.model;
    const runtime = follows ? router?.runtime : current?.source;
    const source = follows ? t("跟随 Router") : runtime ? t("独立模型") : t("自定义 API");
    judgeCurrent.hidden = !data.judgeConfigured || !current;
    judgeCurrent.replaceChildren();
    if (!judgeCurrent.hidden) {
      judgeCurrent.append(h('span', { class: 'muted' }, source),
        ...(runtime ? [h('span', { class: 'inline-value' }, runtimeUI.runtimeIcon(runtime), runtimeUI.runtimeLabel(runtime))] : []),
        h('span', { class: 'gov-judge-model', dir: 'auto' }, model || t("暂无数据")));
    }
    judgeButton.title = judgeCurrent.hidden ? t("判断群消息是否需要唤醒助手")
      : [source, runtime && runtimeUI.runtimeLabel(runtime), model].filter(Boolean).join(' · ');
  }
  syncJudge(data);
  const ack = toggle(data.preferReactionAck, t("轻量确认优先用表情回复"), t("收到指示或确认状态时用表情反馈，避免“收到”“好的”刷屏"));
  const quiet = toggle(data.hideIntermediateToolNoise, t("飞书群隐藏中间工具噪音"), t("中间检索与命令输出仅在桌面动态与控制台可见，群内只发最终结果"));
  const access = h('div', { class: 'gov-access', role: 'radiogroup', 'aria-label': t("内部白名单群") },
    radio('internalAccess', 'delegate', t("允许委派任务")), radio('internalAccess', 'observe_only', t("仅旁听")));
  const groups = groupPicker(data, client, changed, modal);
  const enabled = input('', { type: 'checkbox', role: 'switch', checked: data.permissionsEnabled,
    'aria-label': t("启用飞书群权限") });
  const allow = h('div', { class: 'gov-policy-body' },
    h('div', { class: 'gov-line gov-access-line' }, groups.control, access),
    h('div', { class: 'gov-line gov-fixed' }, t("Owner 私聊"),
      h('span', {}, icon('lock'), t("允许委派任务"))),
    h('div', { class: 'gov-line gov-fixed' }, t("含外部成员群"),
      h('span', {}, icon('lock'), t("自动脱敏，禁止委派"))));
  const boundary = hint('');
  function toggleAccess() {
    allow.hidden = !enabled.checked;
    boundary.textContent = enabled.checked
      ? t("仅适用于飞书群。未选中的内部群和属性未知的群只旁听。")
      : t("仅适用于飞书群。关闭时沿用原有群权限，保留白名单。");
  }
  toggleAccess();
  enabled.addEventListener('change', toggleAccess);
  const number = (value, min, max) => input(value, { type: 'number', min, max, required: true });
  const workers = number(data.workerSlots, 1, 12);
  const reserved = number(data.reservedSlots, 0, 4);
  const limit = number(data.routerToolLimit, 1, 20);
  const judge = h('section', { class: 'gov-line gov-model-row' },
    heading('chat', t("旁听判定模型")), judgeButton, judgeCurrent);
  const behavior = h('section', {}, h('div', { class: 'gov-line' }, heading('quiet', t("群聊行为"))),
    proactive, ack.row, quiet.row);
  const permissions = h('section', { class: 'gov-permissions' },
    h('div', { class: 'gov-line' }, heading('shield', t("飞书群权限")),
      h('label', { class: 'gov-switch' }, enabled)), boundary, allow);
  const limits = h('section', {}, h('div', { class: 'gov-line' }, heading('quota', t("执行配额"))),
    h('div', { class: 'gov-limits' }, field(t("Worker 并发槽位"), workers), field(t("跟进预留槽位"), reserved),
      field(t("Router 工具上限"), limit)));
  return {
    syncJudge, judge, behavior, permissions, limits,
    panel: h('section', { class: 'gov-policy' }, judge, behavior, permissions, limits),
    values: {
      behavior: () => ({ proactivity: proactive.querySelector(':checked').value,
        preferReactionAck: ack.control.checked, hideIntermediateToolNoise: quiet.control.checked }),
      permissions: () => ({ permissionsEnabled: enabled.checked, internalAccess: access.querySelector(':checked').value, ...groups.values() }),
      limits: () => ({ workerSlots: workers.valueAsNumber, reservedSlots: reserved.valueAsNumber, routerToolLimit: limit.valueAsNumber }),
    },
  };
}

export function createGovernancePage({ client, errorText, runtimeUI = {
  runtimeLabel: id => ({ codex: 'Codex', pi: 'Pi', copilot: 'GitHub Copilot' })[id] || id || '—',
  runtimeIcon: () => null,
} }) {
  const slot = h('div', { class: 'gov-editor' });
  const actions = h('div', { class: 'head-actions gov-actions' });
  let stop = () => {};
  let closed = false;
  let dirty = false;
  let dialogChanged = () => false;
  let disposeEditor = () => {};
  const unsaved = () => dirty || dialogChanged();
  function warnBeforeUnload(event) {
    if (!unsaved()) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function describe(error) {
    return ({
      soul_unavailable: t("未能核实原人设文件的读写结果。请检查原位置并重新读取。"),
      governance_unavailable: t("暂时无法读取或保存配置，请检查实例连接。"),
      invalid_governance: t("配置无效，请检查人设、白名单和执行配额。"),
      listen_judge_required: t("尚未配置判定模型，无法选择静默旁听。"),
    })[error.code] ?? errorText(error);
  }

  async function load() {
    slot.replaceChildren(hint(t("正在读取配置…")));
    try {
      const data = await client.governance();
      if (!closed) show(data);
    } catch (error) {
      if (!closed) slot.replaceChildren(h('div', { class: 'banner bad', role: 'alert' },
        describe(error), button(t("重试"), load)));
    }
  }

  function show(data) {
    stop();
    disposeEditor();
    dirty = false;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    let conflict = false;
    let dialog = null;
    let stopped = false;
    let unsubscribe = () => {};
    const message = h('div', { class: 'gov-message', role: 'status' });
    const draft = h('span', { class: 'gov-draft', hidden: true }, t("有未保存的修改"));
    const reload = button([icon('reload'), t("重新读取")], async () => {
      if (dirty && !window.confirm(t("重新读取将放弃当前草稿，继续吗？"))) return;
      unsubscribe();
      busy(true);
      try {
        const latest = await client.governance();
        if (!closed) show(latest);
      } catch (error) {
        message.textContent = describe(error);
        busy(false);
      }
    });
    function modal(node, edited) {
      dialog = node;
      dialogChanged = edited;
      window.addEventListener('beforeunload', warnBeforeUnload);
      node.addEventListener('close', () => {
        if (dialog !== node) return;
        dialog = null;
        dialogChanged = () => false;
        if (!dirty) window.removeEventListener('beforeunload', warnBeforeUnload);
      }, { once: true });
      slot.append(node);
      node.showModal();
    }
    const labels = { persona: t("保存人设"), behavior: t("保存群聊行为"),
      permissions: t("保存权限"), limits: t("保存配额") };
    const badges = Object.fromEntries([...Object.keys(labels), 'judge'].map(id =>
      [id, h('span', { class: 'chip', 'data-status': id, 'aria-live': 'polite' })]));
    const buttons = Object.fromEntries(Object.keys(labels).map(id =>
      [id, button(labels[id], () => submit(id), { class: 'btn primary small', 'data-save': id, disabled: true })]));
    const policy = policyFields(data, client, changed, modal, (text, fresh) => {
      if (!conflict) message.textContent = text;
      if (fresh) status(fresh);
    }, runtimeUI);
    policy.judge.firstElementChild.after(badges.judge);
    for (const id of Object.keys(policy.values)) {
      const row = policy[id].firstElementChild;
      row.firstElementChild.after(badges[id]);
      row.append(buttons[id]);
    }
    function buildPersona() {
      const editor = personaFields(data, changed, modal);
      editor.panel.append(h('div', { class: 'gov-line gov-persona-foot' },
        h('span', { class: 'muted' }, data.source === 'file' ? t("Soul 存于本地文件") : t("Soul 存于 OpenViking")),
        badges.persona, buttons.persona));
      return editor;
    }
    let persona = buildPersona();
    const fields = h('fieldset', { class: 'profile-fields gov-fields', oninput: changed, onchange: changed },
      h('div', { class: 'gov-layout' }, persona.panel, policy.panel));
    const snapshot = id => JSON.stringify(id === 'persona' ? persona.draft() : policy.values[id]());
    const original = Object.fromEntries(Object.keys(labels).map(id => [id, snapshot(id)]));
    const edited = id => snapshot(id) !== original[id];
    function changed() {
      persona.updateNote();
      dirty = Object.keys(labels).some(edited);
      if (dirty) window.addEventListener('beforeunload', warnBeforeUnload);
      else if (!dialog) window.removeEventListener('beforeunload', warnBeforeUnload);
      draft.hidden = !dirty;
      for (const id of Object.keys(labels)) {
        const local = edited(id);
        const state = local ? 'draft' : data.sections[id];
        const label = { draft: t("未保存"), applied: t("已生效"), pending: t("待生效"),
          unchanged: t("未更改"), external: t("原文已更新"), unavailable: t("来源不可用"),
          error: t("生效核验失败"), invalid: t("配置无效"), disabled: t("未启用") }[state];
        badges[id].className = 'chip ' + (state === 'applied' ? 'ok' : ['disabled', 'unchanged'].includes(state) ? '' : 'warn');
        badges[id].textContent = label ?? t("未能核验");
        const retry = id === 'persona' && ['error', 'external'].includes(state);
        if (id === 'persona') buttons[id].textContent = state === 'external' ? t("加载原文") : labels[id];
        buttons[id].disabled = fields.disabled || conflict || (id === 'persona' && data.sections.persona === 'unavailable') || (!local && !retry);
      }
    }
    function busy(value) {
      fields.disabled = reload.disabled = value;
      changed();
    }
    function showConflict() {
      conflict = true;
      message.textContent = t("其他窗口已修改配置。请先复制要保留的内容，再重新读取。");
      changed();
    }
    function status(current, reason) {
      if (reason === 'conflict') return showConflict();
      if (!current) {
        message.textContent = t("尚未确认生效，可稍后重新读取。");
        return;
      }
      data.sections = current.sections;
      if (current.sections.persona === 'unavailable') message.textContent = t("未能核实原人设文件的读写结果。请检查原位置并重新读取。");
      if (current.status === 'invalid') {
        conflict = true;
        message.textContent = t("群权限配置异常，已暂停飞书群处理。请修复配置并重新读取。");
      }
      if (current.sections.persona === 'external' && !conflict) message.textContent = t("原位置的内容已更改。加载后将在当前轮结束时生效。");
      const judge = current.sections.judge;
      badges.judge.className = 'chip ' + (judge === 'applied' ? 'ok' : judge === 'error' ? 'warn' : '');
      badges.judge.textContent = judge === 'applied' ? t("已生效") : judge === 'error' ? t("生效核验失败") : t("尚未配置");
      changed();
    }
    function watch() {
      unsubscribe();
      if (data.sections.persona !== 'pending') return;
      unsubscribe = watchApplication(client, data, (fresh, reason) => {
        status(fresh, reason);
        if (reason === 'timeout' && !conflict && !stopped) watch();
      });
    }
    async function submit(id) {
      if (buttons[id].disabled) return;
      const section = id === 'persona' ? persona.panel : policy[id];
      for (const control of section.querySelectorAll('input, select, textarea')) {
        if (!control.reportValidity()) return;
      }
      if (id === 'persona' && !persona.confirmMode()) return;
      const change = id === 'persona' ? persona.values() : policy.values[id]();
      unsubscribe();
      busy(true);
      message.textContent = t("正在保存…");
      try {
        const next = await client.saveGovernance({ action: id, expected: data.revision, ...change });
        if (closed || stopped) return;
        Object.assign(data, next);
        policy.syncJudge(data);
        if (id === 'persona') {
          const old = persona;
          persona = buildPersona();
          old.panel.replaceWith(persona.panel);
        }
        original[id] = snapshot(id);
        message.textContent = '';
        status(next);
        watch();
      } catch (error) {
        if (error.code === 'router_settings_changed') showConflict();
        else message.textContent = describe(error);
      } finally {
        if (!closed && !stopped) busy(false);
      }
    }
    actions.replaceChildren(draft, reload);
    slot.replaceChildren(message, fields);
    status(data);
    watch();
    async function refreshOnFocus() {
      if (closed || stopped || conflict || fields.disabled || dialog?.open) return;
      const version = data.revision;
      try {
        const fresh = await client.governance();
        if (closed || stopped || conflict || fields.disabled || dialog?.open || version !== data.revision) return;
        if (fresh.revision !== version) {
          if (dirty) showConflict();
          else show(fresh);
        } else {
          policy.syncJudge(fresh);
          status(fresh);
        }
      } catch { if (!closed && !stopped && !dirty) status(null); }
    }
    window.addEventListener('focus', refreshOnFocus);
    disposeEditor = () => {
      dialog?.close();
      dialog = null;
      dialogChanged = () => false;
    };
    stop = () => {
      stopped = true;
      unsubscribe();
      window.removeEventListener('focus', refreshOnFocus);
    };
  }

  load();
  return {
    panel: slot,
    actions,
    canLeave: () => !unsaved() || window.confirm(t("离开将放弃未保存的修改，继续吗？")),
    dispose() {
      closed = true;
      stop();
      disposeEditor();
      window.removeEventListener('beforeunload', warnBeforeUnload);
    },
  };
}
