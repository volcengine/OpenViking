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

const awaitingApplication = ({ sections }) => sections.persona === 'pending'
  || (sections.persona !== 'external' && sections.replyPreferences === 'pending');

// Status reads must never patch form controls. Ignore late replies after a save, reload or close.
export function watchApplication(client, initial, update, delay = 1500) {
  let timer;
  let stopped = false;
  let remaining = 6;
  if (!awaitingApplication(initial)) return () => {};
  async function check() {
    let data;
    try {
      data = await client.governance({ statusOnly: true });
    } catch {
      if (!stopped) update(null);
      return;
    }
    if (stopped) return;
    if (data?.revision == null || !data.sections?.persona) {
      update(null);
      return;
    }
    if (data.revision !== initial.revision) {
      update(data, 'conflict');
      return;
    }
    const pending = awaitingApplication(data);
    remaining -= 1;
    update(data, pending && !remaining ? 'timeout' : '');
    if (pending && remaining && !stopped) timer = setTimeout(check, delay);
  }
  timer = setTimeout(check, delay);
  return () => { stopped = true; clearTimeout(timer); };
}

const symbols = {
  reload: 'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6',
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  rules: 'M3 6l1.5 1.5L7 4.5M11 6h10M3 12l1.5 1.5L7 10.5M11 12h10M3 18l1.5 1.5L7 16.5M11 18h10',
  chat: 'M6 19l-3 2V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3zM7 9h10M7 13h6',
  reply: 'M10 5l-7 6 7 6v-4c5 0 8 1 11 6-1-8-4-10-11-10z',
  quiet: 'M4 5l16 15M6 7a6 6 0 0 0 0 2c0 5-2 6-2 7h12M9 4a6 6 0 0 1 9 5c0 2 .3 3 1 5M10 20a3 3 0 0 0 4 0',
  quota: 'M3 6h5M12 6h9M3 18h9M16 18h5M8 4h4v4H8zM12 16h4v4h-4z',
  add: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6L6 18',
  edit: 'M15 5l4 4M4 16l-1 5 5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0z',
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

const ruleLimit = 4096;

// Match the daemon's formSoul serialization when checking the UTF-8 document limit.
function formBytes({ displayName, role, styleTags }, rules) {
  const text = ['# ' + displayName, '', '## 角色定位', role, '', '## 表达风格', styleTags.join(' / '),
    '', '## 常驻行为约束 (Standing Rules)', ...rules.map(rule => '- ' + rule), '',
  ].join('\n');
  return new TextEncoder().encode(text).length;
}

export function editRules(rules, index, text, form) {
  const lines = text.split(/\r\n?|\n/);
  const batch = [];
  for (const [i, line] of lines.entries()) {
    const rule = line.trim();
    if (rule.includes('\0')) return { error: t("第 {0} 行含有空字符。", i + 1) };
    if (rule.length > ruleLimit) return { error: t("第 {0} 行超过 {1} 个字符。", i + 1, ruleLimit) };
    if (rule) batch.push(rule);
  }
  if (!batch.length) return { error: t("请填写规则内容。") };
  const next = rules.slice(0, index).concat(batch, rules.slice(index + 1));
  if (formBytes(form, next) + (form.replyBytes ?? 0) > 48 * 1024) {
    return { error: t("人设全文超过 48 KiB，请缩短内容后重试。") };
  }
  return { rules: next };
}

function ruleEditor(values, changed, modal, form) {
  let rules = values.slice();
  const count = h('span', { class: 'gov-count num' });
  const list = h('div', { class: 'gov-rules', role: 'region', tabindex: 0, 'aria-label': t("常驻行为约束") });
  const add = button([icon('add'), t("添加规则")], () => open(rules.length), { class: 'btn small gov-add' });
  function open(index) {
    const creating = index === rules.length;
    const help = h('p', { id: 'gov-rule-help' }, t("每个非空行作为一条规则，每条最多 {0} 个字符。", ruleLimit));
    const text = area(rules[index] ?? '', 6, { required: true, autofocus: true,
      'aria-label': t("常驻规则"), 'aria-describedby': help.id, oninput: () => text.setCustomValidity('') });
    const original = text.value;
    const title = creating ? t("添加规则") : t("编辑第 {0} 条规则", index + 1);
    const remove = !creating && button(t("删除规则"), () => {
      if (!window.confirm(t("确定删除第 {0} 条规则吗？", index + 1))) return;
      rules.splice(index, 1);
      finish();
    }, { class: 'btn gov-remove' });
    const ok = button(t("确定"), () => {
      const draft = editRules(rules, index, text.value, form());
      text.setCustomValidity(draft.error ?? '');
      if (!text.reportValidity()) return;
      rules = draft.rules;
      finish();
    }, { class: 'btn primary' });
    const dialog = editorDialog(title, [help, text], remove, ok, () =>
      text.value === original || window.confirm(t("放弃本次编辑吗？")));
    function finish() {
      dialog.close();
      draw();
      changed();
      const next = rules.length ? list.children[Math.min(index, rules.length - 1)] : add;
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
  const form = () => ({
    role: role.value.trim(),
    styleTags: tags.value === data.styleTags.join('，') ? data.styleTags : split(tags.value, /[,，\n]/),
  });
  // A managed form is round-trippable. Keep its existing reply section in the byte budget.
  const replyBytes = data.mode === 'form' && data.replyPolicy?.mode === 'managed'
    ? Math.max(0, new TextEncoder().encode(data.soulMarkdown).length - formBytes(data, data.standingRules)) : 0;
  const rules = ruleEditor(data.standingRules, changed, modal, () => ({
    displayName: name.value.trim(), ...form(), replyBytes,
  }));
  const tagField = field(t("表达风格"), tags);
  const structured = h('div', { class: 'gov-stack' }, field(t("角色定位"), role), rules.nodes);
  const raw = h('div', { class: 'gov-source' }, field(t("SOUL.md 原文"), markdown));
  let view = data.mode;
  const formButton = button(t("结构化表单"), () => setMode('form'));
  const sourceButton = button('SOUL.md', () => setMode('markdown'));
  // A source-only policy cannot be reproduced by the structured editor.
  if (data.mode === 'markdown' && ['managed', 'custom'].includes(data.replyPolicy?.mode)) {
    formButton.disabled = true;
    formButton.title = t("请在 SOUL.md 原文中编辑，以保留自定义内容。");
  }
  const note = hint('');
  const formValues = () => ({ ...form(), standingRules: rules.values() });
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
    view: () => view,
    setMode,
    setReplyLock(locked) {
      if (markdown.readOnly === locked) return;
      for (const control of [name, role, tags, markdown]) control.readOnly = locked;
      for (const button of structured.querySelectorAll('button')) button.disabled = locked;
    },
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

export function judgeRuntime({ current, router, runtimes = [] }) {
  if (runtimes.includes(current?.source)) return current.source;
  return runtimes.includes(router?.runtime) ? router.runtime : runtimes[0];
}

function judgeDialog(data, client, modal, refresh, smartSelected, { runtimeIcon, runtimeLabel }) {
  const options = data.judgeSettings;
  const current = options.current;
  const modes = h('div', { class: 'gov-judge-modes', role: 'radiogroup', 'aria-label': t("判定方式") });
  const router = options.router;
  const availableRuntimes = options.runtimes ?? [];
  const savedMode = current?.source && current.source !== 'router' ? 'independent' : current?.source ?? (current ? 'api' : '');
  let mode = savedMode === 'independent' && !availableRuntimes.includes(current.source) ? '' : savedMode;
  let runtime = judgeRuntime(options);
  const routerUnavailable = t("当前 Router 无法用于隔离判定，请选择可用的独立模型或自定义 API。");
  const labels = { router: t("跟随 Router"), independent: t("独立模型"), api: t("自定义 API") };
  const modeButtons = Object.entries(labels).map(([value, label]) => {
    const radio = input(value, { type: 'radio', name: 'judge-source', 'aria-label': label, checked: mode === value });
    modes.append(h('label', value === 'router' && !router?.available ? { title: routerUnavailable } : {}, radio, h('span', {}, label)));
    return radio;
  });
  const unavailable = value => (value === 'router' && !router?.available)
    || (value === 'independent' && !availableRuntimes.length);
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
  if (savedMode === 'independent' && runtime === current.source) selections.set(runtime, { model: current.model, effort: current.effort ?? '' });
  const byRuntime = new Map();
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
    if (!mode) detail.textContent = savedMode ? t("此模型或推理强度已不可用，请重新读取后选择。") : '';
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


function replyFields(saved) {
  const scopes = [['direct', t("私聊")], ['group', t("群聊")]];
  const options = [
    ['preferReactionAck', t("轻量确认优先使用表情")],
    ['preferOnIt', t("长任务按需使用临时 OnIt 表情")],
    ['avoidRoutineAck', t("避免例行文字确认（如“收到”“好的”）")],
  ];
  const title = t("回复与确认");
  const controls = { direct: {}, group: {} };
  const note = hint(t("这些偏好写入提示词，由模型根据对话决定如何回复。你的明确要求优先。"));
  note.setAttribute('aria-live', 'polite');
  const table = h('table', { 'aria-label': title },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, t("回复偏好")),
      scopes.map(([, label]) => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, options.map(([key, text]) => h('tr', {}, h('th', { scope: 'row' }, text),
      scopes.map(([scope, label]) => {
        const control = input('', { name: scope + '.' + key, type: 'checkbox', role: 'switch',
          checked: saved[scope][key], 'aria-label': label + ' · ' + text });
        controls[scope][key] = control;
        return h('td', {}, h('label', { class: 'gov-switch' }, control));
      })))));
  return {
    panel: h('section', { class: 'gov-replies' }, h('div', { class: 'gov-line' }, heading('reply', title)),
      table, note),
    complete(values) {
      return scopes.every(([scope]) => options.every(([key]) => typeof values?.[scope]?.[key] === 'boolean'));
    },
    restore(values) {
      for (const [scope] of scopes) {
        for (const [key] of options) controls[scope][key].checked = values[scope][key];
      }
    },
    update(policy, locked, text) {
      note.dataset.replyMode = policy.mode;
      if (note.textContent !== text) note.textContent = text;
      let editable = false;
      for (const [scope, label] of scopes) {
        for (const [key, name] of options) {
          const el = controls[scope][key];
          const custom = policy.mode === 'custom' && (!policy.customFields?.length || policy.customFields.includes(el.name));
          el.indeterminate = custom || policy.mode === 'conflict';
          el.disabled = locked || !policy.writable || el.indeterminate;
          el.setAttribute('aria-label', label + ' · ' + name + (el.indeterminate ? ' · ' + t("请查看 SOUL.md 原文") : ''));
          if (!el.disabled) editable = true;
        }
      }
      return editable;
    },
    values: () => ({ replyPreferences: Object.fromEntries(scopes.map(([scope]) => [scope,
      Object.fromEntries(options.map(([key]) => [key, controls[scope][key].checked]))])) }),
  };
}

function policyFields(data, client, modal, notify, runtimeUI) {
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
  const replies = data.replyPreferences && replyFields(data.replyPreferences);
  const quiet = toggle(data.hideIntermediateToolNoise, t("飞书群隐藏中间工具噪音"), t("中间检索与命令输出仅在桌面动态与控制台可见。群内只发最终结果，已核验的最终内容可分段发送。"));
  const limit = input(data.routerToolLimit, { type: 'number', min: 1, max: 20, required: true });
  const judge = h('section', { class: 'gov-line gov-model-row' },
    heading('chat', t("旁听判定模型")), judgeButton, judgeCurrent);
  const behavior = h('section', {}, h('div', { class: 'gov-line' }, heading('quiet', t("群聊行为"))),
    proactive, quiet.row);
  const limits = h('section', {}, h('div', { class: 'gov-line gov-limits' },
    heading('quota', t("Router 工具上限")), limit));
  limit.setAttribute('aria-label', t("Router 工具上限"));
  return {
    syncJudge, judge, behavior, limits,
    replies, replyPreferences: replies?.panel,
    panel: h('section', { class: 'gov-policy' }, judge, behavior, replies?.panel, limits),
    values: {
      behavior: () => ({ proactivity: proactive.querySelector(':checked').value,
        hideIntermediateToolNoise: quiet.control.checked }),
      ...(replies && { replyPreferences: replies.values }),
      limits: () => ({ routerToolLimit: limit.valueAsNumber }),
    },
  };
}

function replyHint(data, personaDraft, replyDraft) {
  const { mode, writable } = data.replyPolicy;
  if (data.sections.persona === 'unavailable') return t("无法核实 SOUL.md，请检查来源后重新读取。");
  if (mode === 'conflict') return t("请核对 SOUL.md 来源与副本，解决冲突后重新读取。");
  if (data.sections.persona === 'external') return t("SOUL.md 已在外部修改。请先加载原文。");
  if (personaDraft) return t("人设有未保存的修改。保存或撤销后再调整回复偏好。");
  if (mode === 'custom') return t("横线表示自定义规则，请在 SOUL.md 原文中编辑。保存偏好会保留这些规则。");
  if (!writable || data.writable === false) return t("回复偏好只读，请查看 SOUL.md 原文。");
  if (mode === 'missing') return t("保存后将写入私聊与群聊偏好，并替换未修改的默认确认规则。");
  if (replyDraft) return t("保存后将更新 SOUL.md 中的回复策略，其他人设内容保持不变。");
  if (data.sections.replyPreferences === 'pending') return t("回复策略已保存，等待当前轮结束后生效。");
  if (data.sections.replyPreferences !== 'applied') return t("暂时无法核实回复偏好，请重新读取。");
  return t("已与 SOUL.md 双向同步。模型根据对话决定如何回复，你的临时要求优先。");
}

export function createGovernancePage({ client, errorText, runtimeUI }) {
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
      invalid_governance: t("配置无效，请检查人设、群聊行为和 Router 工具上限。"),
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

  function show(data, previousView) {
    stop();
    disposeEditor();
    dirty = false;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    let conflict = false;
    let dialog = null;
    let stopped = false;
    let unsubscribe = () => {};
    let focusRead = 0;
    const message = h('div', { class: 'gov-message', role: 'status' });
    const draft = h('span', { class: 'gov-draft', hidden: true }, t("有未保存的修改"));
    const reload = button([icon('reload'), t("重新读取")], async () => {
      if (dirty && !window.confirm(t("重新读取将放弃当前草稿，继续吗？"))) return;
      unsubscribe();
      focusRead++;
      busy(true);
      try {
        const latest = await client.governance();
        if (!closed) show(latest, persona.view());
      } catch (error) {
        message.textContent = describe(error);
        busy(false);
      }
    });
    function modal(node, edited) {
      focusRead++;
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
      ...(data.replyPreferences && { replyPreferences: t("保存回复偏好") }),
      limits: t("保存上限") };
    const badges = Object.fromEntries([...Object.keys(labels), 'judge'].map(id =>
      [id, h('span', { class: 'chip', 'data-status': id, 'aria-live': 'polite' })]));
    const buttons = Object.fromEntries(Object.keys(labels).map(id =>
      [id, button(labels[id], () => submit(id), { class: 'btn primary small', 'data-save': id, disabled: true })]));
    const policy = policyFields(data, client, modal, (text, fresh) => {
      if (!conflict) message.textContent = text;
      if (fresh) {
        status(fresh);
        watch();
      }
    }, runtimeUI);
    policy.judge.firstElementChild.after(badges.judge);
    for (const id of Object.keys(policy.values)) {
      const row = policy[id].firstElementChild;
      row.firstElementChild.after(badges[id]);
      row.append(buttons[id]);
    }
    const sourceNote = h('span', { class: 'muted', 'aria-live': 'polite' });
    const sourceLabel = () => data.source === 'file' ? t("Soul 存于本地文件") : t("Soul 存于 OpenViking");
    function buildPersona() {
      sourceNote.textContent = sourceLabel();
      const editor = personaFields(data, changed, modal);
      editor.panel.append(h('div', { class: 'gov-line gov-persona-foot' },
        sourceNote,
        badges.persona, buttons.persona));
      return editor;
    }
    let persona = buildPersona();
    if (data.replyPolicy && (previousView === 'markdown' || data.writable === false)) persona.setMode('markdown');
    const fields = h('fieldset', { class: 'profile-fields gov-fields', oninput: changed, onchange: changed },
      h('div', { class: 'gov-layout' }, persona.panel, policy.panel));
    fields.disabled = data.writable === false;
    const snapshot = id => JSON.stringify(id === 'persona' ? persona.draft() : policy.values[id]());
    const original = Object.fromEntries(Object.keys(labels).map(id => [id, snapshot(id)]));
    const edited = id => snapshot(id) !== original[id];
    function changed() {
      persona.updateNote();
      dirty = Object.keys(labels).some(edited);
      if (dirty) window.addEventListener('beforeunload', warnBeforeUnload);
      else if (!dialog) window.removeEventListener('beforeunload', warnBeforeUnload);
      draft.hidden = !dirty;
      const linked = data.replyPolicy && policy.replies;
      const sourceConflict = data.replyPolicy?.mode === 'conflict';
      const personaDraft = edited('persona');
      const replyDraft = linked && edited('replyPreferences');
      let canReply = true;
      if (linked) {
        const locked = personaDraft || conflict || ['unavailable', 'external'].includes(data.sections.persona);
        const note = conflict ? t("保存已暂停，请先核对更改并重新读取。") : replyHint(data, personaDraft, replyDraft);
        canReply = policy.replies.update(data.replyPolicy, locked, note);
        persona.setReplyLock(replyDraft || sourceConflict);
        const text = replyDraft && !conflict ? t("请先保存或撤销回复偏好，再编辑人设。") : sourceLabel();
        if (sourceNote.textContent !== text) sourceNote.textContent = text;
      }
      for (const id of Object.keys(labels)) {
        const local = edited(id);
        const reply = id === 'replyPreferences' && linked;
        let state = local ? 'draft' : data.sections[id];
        if (reply && state === 'pending' && data.sections.persona === 'external') state = 'external';
        if (reply && state === 'applied' && data.replyPolicy.mode === 'missing') state = 'missing';
        if (reply && (conflict || sourceConflict)) state = 'conflict';
        const label = { draft: t("未保存"), applied: t("已生效"), pending: t("待生效"),
          unchanged: t("未更改"), external: t("原文已更新"), unavailable: t("来源不可用"),
          custom: t("自定义"), missing: t("未写入"), conflict: t("有冲突"),
          error: t("生效核验失败") }[state];
        badges[id].className = 'chip ' + (state === 'applied' ? 'ok' : state === 'unchanged' ? '' : 'warn');
        badges[id].textContent = label ?? t("未能核验");
        const retry = (id === 'persona' && ['error', 'external'].includes(state))
          || (reply && data.replyPolicy.mode === 'missing');
        if (id === 'persona') buttons[id].textContent = state === 'external' ? t("加载原文") : labels[id];
        buttons[id].disabled = fields.disabled || conflict || sourceConflict || (reply && !canReply)
          || (id === 'persona' && (replyDraft || data.sections.persona === 'unavailable')) || (!local && !retry);
      }
    }
    function busy(value) {
      reload.disabled = value;
      fields.disabled = value || data.writable === false;
      changed();
    }
    function showConflict() {
      unsubscribe();
      conflict = true;
      message.textContent = t("其他窗口已修改配置。请先复制要保留的内容，再重新读取。");
      changed();
    }
    const timeout = t("等待超时，可重新读取。");
    function status(current, reason) {
      if (reason === 'conflict') return showConflict();
      if (!current) {
        message.textContent = t("尚未确认生效，可稍后重新读取。");
        return;
      }
      data.sections = current.sections;
      if (data.replyPolicy && current.replyPolicy) data.replyPolicy = current.replyPolicy;
      if (!awaitingApplication(current)) {
        unsubscribe();
        if (message.textContent === timeout) message.textContent = '';
      } else if (reason === 'timeout' && !conflict) {
        message.textContent = timeout;
      }
      if (current.sections.persona === 'unavailable') message.textContent = t("未能核实原人设文件的读写结果。请检查原位置并重新读取。");
      if (current.sections.persona === 'external' && !conflict) message.textContent = t("原位置的内容已更改。加载后将在当前轮结束时生效。");
      if (data.replyPolicy?.mode === 'conflict') policy.judge.querySelector('.gov-judge').disabled = true;
      const judge = current.sections.judge;
      badges.judge.className = 'chip ' + (judge === 'applied' ? 'ok' : judge === 'error' ? 'warn' : '');
      badges.judge.textContent = judge === 'applied' ? t("已生效") : judge === 'error' ? t("生效核验失败") : t("尚未配置");
      changed();
    }
    function watch() {
      unsubscribe();
      if (!conflict && awaitingApplication(data)) unsubscribe = watchApplication(client, data, status);
    }
    async function submit(id) {
      if (buttons[id].disabled) return;
      const section = id === 'persona' ? persona.panel : policy[id];
      for (const control of section.querySelectorAll('input, select, textarea')) {
        if (!control.reportValidity()) return;
      }
      if (id === 'persona' && !persona.confirmMode()) return;
      const change = id === 'persona' ? persona.values() : policy.values[id]();
      const linkedSave = data.replyPolicy && policy.replies && (id === 'persona' || id === 'replyPreferences');
      unsubscribe();
      focusRead++;
      busy(true);
      if (linkedSave) badges[id].textContent = t("正在保存…");
      else message.textContent = t("正在保存…");
      try {
        const next = await client.saveGovernance({ action: id, expected: data.revision, ...change });
        if (closed || stopped) return;
        if (linkedSave && (!next.replyPolicy || typeof next.soulMarkdown !== 'string'
          || !policy.replies.complete(next.replyPreferences) || !next.revision || !next.sections)) {
          message.textContent = t("尚未确认生效，可稍后重新读取。");
          return;
        }
        if (id === 'replyPreferences' && Object.entries(change.replyPreferences).some(([scope, values]) =>
          Object.entries(values).some(([key, value]) => next.replyPreferences?.[scope]?.[key] !== value))) {
          message.textContent = t("尚未确认生效，可稍后重新读取。");
          return;
        }
        Object.assign(data, next);
        policy.syncJudge(data);
        if (id === 'persona' || linkedSave) {
          const old = persona;
          const scroll = old.panel.scrollTop;
          const offset = old.panel.querySelector('.gov-source textarea').scrollTop;
          const listOffset = old.panel.querySelector('.gov-rules').scrollTop;
          persona = buildPersona();
          if (linkedSave && old.view() === 'markdown') persona.setMode('markdown');
          old.panel.replaceWith(persona.panel);
          persona.panel.scrollTop = scroll;
          persona.panel.querySelector('.gov-source textarea').scrollTop = offset;
          persona.panel.querySelector('.gov-rules').scrollTop = listOffset;
          original.persona = snapshot('persona');
          if (linkedSave) {
            policy.replies.restore(next.replyPreferences);
            original.replyPreferences = snapshot('replyPreferences');
          }
        } else original[id] = snapshot(id);
        message.textContent = '';
        status(next);
        watch();
      } catch (error) {
        if (error.code === 'reply_policy_custom') {
          showConflict();
          message.textContent = t("自定义回复规则已更改。请重新读取并核对 SOUL.md 原文。");
        } else if (error.code === 'router_settings_changed' || error.status === 409) showConflict();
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
      const request = ++focusRead;
      // A status poll can finish while this full read is in flight.
      const sections = data.sections;
      try {
        const fresh = await client.governance();
        if (closed || stopped || conflict || fields.disabled || dialog?.open || request !== focusRead) return;
        if (fresh?.revision == null || !fresh.sections?.persona) return status(null);
        if (fresh.revision !== data.revision) {
          if (dirty) showConflict();
          else show(fresh, persona.view());
        } else if (sections === data.sections) {
          policy.syncJudge(fresh);
          status(fresh);
        }
      } catch {
        if (!closed && !stopped && request === focusRead && sections === data.sections && !conflict && !dirty) status(null);
      }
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
