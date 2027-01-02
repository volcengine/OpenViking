// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { effortLabel, effortView, t } from './i18n.js';
import { h } from './dom.js';

const field = (label, input) => h('label', {}, label, input);
const selectField = (label, ...nodes) => h('div', { class: 'worker-field' }, h('span', {}, label), nodes);
const button = (label, onclick, attrs = {}) => h('button', { type: 'button', class: 'btn small', onclick, ...attrs }, label);

// Keep short Chinese line endings together without inserting characters into copied text.
function instructionText(text) {
  const parts = text.split(/(\p{Script=Han}{3,8}[。！？]?[”’」』）】]?)(?=[ \t]*$)/gmu);
  return h('div', { class: 'role-instruction-text' },
    parts.map((part, i) => i % 2 ? h('span', { class: 'role-instruction-tail' }, part) : part));
}

function skillPicker(client, initial, errorText) {
  const selected = new Set(initial);
  const tags = h('div', { class: 'skill-tags' });
  const list = h('div', { class: 'skill-list' });
  const count = h('span', { class: 'muted num', role: 'status' });
  const total = h('span', { class: 'muted skill-total' });
  const message = h('span', { class: 'muted', role: 'status' });
  const search = h('input', { type: 'search', placeholder: t("搜索技能名称或描述"), oninput: () => { list.scrollTop = 0; draw(); },
    onkeydown: (event) => { if (event.key === 'Enter') event.preventDefault(); } });
  const manual = h('input', { placeholder: 'sql-review', maxlength: 64, oninput: () => manual.setCustomValidity(''),
    onkeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } } });
  let catalog = null;
  function toggle(name) {
    if (selected.has(name)) selected.delete(name);
    else if (selected.size < 12) selected.add(name);
    manual.setCustomValidity('');
    draw();
  }
  function add() {
    const name = manual.value.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) || selected.size >= 12 || selected.has(name)) {
      manual.setCustomValidity(t("请输入有效且未选择的技能名称，最多 12 个。"));
      manual.reportValidity();
      return;
    }
    toggle(name);
    manual.value = '';
  }
  function draw() {
    count.textContent = t("已选 {0}/12", selected.size);
    tags.replaceChildren(...Array.from(selected, (name) => {
      const missing = catalog && !/[\\/]/.test(name) && !catalog.some((item) => item.name === name);
      return button(name + (missing ? t("（未找到）") : '') + ' ×', () => toggle(name),
        { class: 'chip ' + (missing ? 'warn' : 'info'), 'aria-label': t("移除 {0}", name) });
    }));
    search.hidden = !catalog?.length;
    if (!catalog?.length) {
      list.replaceChildren();
      return;
    }
    const query = search.value.toLowerCase().trim();
    const matches = catalog.filter(({ name, description }) => (name + ' ' + description).toLowerCase().includes(query));
    const focused = list.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
    const offset = list.scrollTop;
    list.replaceChildren(...matches.map(({ name, source, description }) =>
      h('label', { class: 'skill-choice' }, h('input', { type: 'checkbox', checked: selected.has(name),
        disabled: selected.size >= 12 && !selected.has(name), onchange: () => toggle(name), 'aria-label': name }),
      h('span', {}, h('b', {}, name), h('small', { class: 'muted' }, source),
        description && h('span', { class: 'muted skill-summary', title: description }, description)))));
    if (!matches.length) list.append(h('span', { class: 'muted' }, t("未找到匹配的技能")));
    if (focused) Array.from(list.querySelectorAll('input')).find((box) => box.getAttribute('aria-label') === focused)?.focus({ preventScroll: true });
    list.scrollTop = offset;
  }
  async function refresh() {
    reload.disabled = true;
    message.textContent = t("正在读取技能…");
    try {
      catalog = (await client.workerSkills()).skills;
      if (!catalog.length) search.value = '';
      total.textContent = catalog.length ? t("本机可选 {0} 个", catalog.length) : '';
      message.textContent = catalog.length ? ''
        : t("本机暂无可选技能。安装后可刷新列表，也可以不选技能直接保存。");
      draw();
    } catch (error) { message.textContent = errorText(error); }
    finally { reload.disabled = false; }
  }
  const reload = button(t("刷新"), refresh);
  manual.addEventListener('invalid', () => { manual.closest('details').open = true; });
  const node = h('div', { class: 'skill-picker' },
    h('div', { class: 'skill-head' }, h('h3', {}, t("选择技能")), count, total, reload),
    message, tags, search, list,
    h('details', {}, h('summary', {}, t("手动添加技能名称")),
      h('div', { class: 'skill-head' }, manual, button(t("添加"), add))));
  draw();
  void refresh();
  return { node, values: () => [...selected] };
}

// Shared column order on desktop, explicit field labels in the stacked mobile layout.
export function settingsRow(title, runtime, model, effort) {
  const cell = (label, value) => h('div', { class: 'settings-value' },
    h('span', { class: 'settings-key muted' }, label), value);
  return h('div', { class: 'settings-row' }, title, cell('Runtime', runtime),
    cell(t("模型"), model), cell(t("推理档位"), effort));
}

// A blank override inherits. Preserve the distinction even if the effective value
// currently equals an explicit choice. The endpoint checks the entire revision.
export function workerDefaultsChange(state, changes) {
  const { router, overrides, fallback, taskChoice, slots, reservedSlots, revision } = state;
  // Never carry the previous runtime's model or effort to a different one.
  const runtime = changes.runtime ?? state.runtime;
  const own = overrides[runtime || router.runtime] ?? { model: '', effort: '' };
  return { runtime, fallback, taskChoice, slots, reservedSlots, expected: revision,
    model: changes.model ?? own.model, effort: changes.effort ?? own.effort };
}

// Match the daemon's listedModel: a short provider name must be unambiguous.
function catalogModel(catalog, model) {
  const id = model?.toLowerCase();
  if (!id) return null;
  const exact = catalog.find((item) => item.id.toLowerCase() === id);
  if (exact) return exact;
  const matches = catalog.filter((item) => item.id.split('/').slice(1).join('/').toLowerCase() === id);
  return matches.length === 1 ? matches[0] : null;
}

export function workerEfforts(def, catalog, model) {
  const entry = catalogModel(catalog, model);
  return (def?.efforts ?? []).filter((level) => !entry?.efforts?.length || entry.efforts.includes(level));
}

// The Worker API may return a runtime id (e.g. "pi") for its CLI default.
// Use the Router's resolved model only when it belongs to that same runtime.
function routerModelFor(runtime, router, resolved = router?.resolvedModel) {
  if (!runtime || runtime !== router?.runtime) return '';
  return router.model && router.model !== runtime ? router.model : resolved || '';
}

// New daemons accept just the two SQLite overrides. Keep inherited nulls distinct
// from explicit counts, even when the effective values happen to be identical.
export function workerSettingsChange(state, draft) {
  const { slots, reservedSlots, expected } = draft;
  const own = state.overrides[state.runtime || state.router.runtime];
  if (state.supportsSlotUpdate === true && !draft.reset
    && (slots !== state.slots || reservedSlots !== state.reservedSlots)
    && draft.runtime === state.runtime && draft.model === (own?.model ?? '') && draft.effort === (own?.effort ?? '')
    && draft.fallback === state.fallback && draft.taskChoice === state.taskChoice) {
    return { expected, slots, reservedSlots };
  }
  return draft;
}

export function workerDefaultsRow({ client, data, createSelect, runtimeLabel, runtimeIcon, runtimeChip, onDefaults, modelInline, effortInline, createPicker, editDefaults, errors, errorText }) {
  const panel = h('div');
  const status = h('div', { class: 'worker-feedback', role: 'status' });
  const picker = createPicker((_, model) => chooseModel(model), 'worker');
  picker.nodes[0].addEventListener('click', () => {
    if (status.querySelector('button')) report();
  });
  let worker, router, metadata, snapshot, definition;
  let catalog = [];
  let generation = 0;
  let saving = false;

  function report(text = '', tone = '') {
    status.className = 'worker-feedback ' + tone;
    status.replaceChildren(text);
  }
  function sync(next, currentRouter, settings, bundle) {
    worker = next;
    router = currentRouter;
    metadata = settings;
    snapshot = null;
    generation++;
    report();
    draw();
    if (worker && metadata?.editable && !saving) {
      void load(generation, null, bundle);
    }
  }
  function matches(bundle) {
    const state = bundle?.defaults;
    const base = state?.router;
    const target = bundle?.runtime;
    const own = state?.overrides?.[target];
    return Boolean(target && base && base.runtime === router.runtime
      && target === (state.runtime || base.runtime) && typeof state.runtime === 'string'
      && typeof state.revision === 'string' && state.revision
      && typeof state.fallback === 'string' && typeof state.taskChoice === 'string'
      && (state.slots === null || Number.isInteger(state.slots))
      && (state.reservedSlots === null || Number.isInteger(state.reservedSlots))
      && typeof own?.model === 'string' && typeof own.effort === 'string'
      && routerModelFor(base.runtime, base) === routerModelFor(router.runtime, router)
      && (base.effort || '') === (router.effort || '')
      && metadata.runtimes.some(item => item.id === target)
      && Array.isArray(bundle.models)
      && bundle.models.every(item => typeof item?.id === 'string' && item.id));
  }
  async function load(seq, saved, bundle) {
    try {
      const initial = matches(bundle);
      const state = initial ? bundle.defaults : saved ?? await client.workerDefaults();
      if (seq !== generation || !panel.isConnected) return;
      const target = state.runtime || state.router.runtime;
      const def = metadata.runtimes.find((item) => item.id === target);
      if (!state.runtime && target !== router.runtime) {
        report(t("请刷新查看 Worker 配置。"), 'bad');
        return;
      }
      let models = initial ? bundle.models : [];
      try { if (def && !initial) models = (await client.workerModels(target)).models; }
      catch { /* Keep static choices; a later sync may retry. */ }
      if (seq !== generation || !panel.isConnected) return;
      definition = def;
      catalog = models;
      snapshot = state;
      onDefaults(state);
      draw();
    } catch (error) {
      if (seq === generation) report(errors[error.code] ?? errorText(error), 'bad');
    }
  }

  function choices() {
    const target = definition.id;
    const own = snapshot.overrides[target];
    const follows = router.runtime === target;
    const label = follows ? t("跟随 Router") : t("CLI 默认");
    const baseModel = routerModelFor(target, router);
    const baseEffort = follows && router.effort || '';
    return { own, label, baseModel, baseEffort };
  }

  function chooseModel(model) {
    if (!snapshot || saving) return;
    if (model && catalog.length && !catalogModel(catalog, model)) {
      report(t("模型不在当前目录中，请刷新后重试。"), 'bad');
      return;
    }
    const { own, baseModel, baseEffort } = choices();
    const levels = workerEfforts(definition, catalog, model || baseModel);
    const effort = own.effort || baseEffort;
    if (effort && levels.length && !levels.includes(effort)) {
      report(t("{0} 不支持 {1}。请选择推理档位，同时保存模型和档位。", model || baseModel, effortLabel(effort)));
      status.append(...levels.map((level) => button(effortView(level), () => save({ model, effort: level }))),
        button(t("取消"), () => report()));
      status.querySelector('button').focus({ preventScroll: true });
      return;
    }
    return save({ model });
  }

  async function save(changes) {
    if (saving || !snapshot) return;
    const seq = generation;
    const body = workerDefaultsChange(snapshot, changes);
    saving = editDefaults.disabled = true;
    report(t("正在保存…"));
    draw();
    try {
      const updated = await client.updateWorkerDefaults(body);
      if (seq !== generation) return;
      if ((updated.runtime || updated.router.runtime) !== definition?.id) {
        // Keep the previous controls locked until the new catalog is ready.
        await load(seq, updated);
        if (seq !== generation || snapshot !== updated) return;
      } else {
        snapshot = updated;
        onDefaults(updated);
      }
      report(t("Worker 默认设置已保存，新任务生效。"), 'ok');
    } catch (error) {
      if (seq !== generation) return;
      report(error.code === 'invalid_worker_settings' ? t("请检查模型、推理档位和并发数。")
        : errors[error.code] ?? errorText(error), 'bad');
      snapshot = null;
    } finally {
      saving = editDefaults.disabled = false;
      if (panel.isConnected) {
        draw();
        if (!snapshot && worker && metadata?.editable) void load(generation);
      }
    }
  }

  const runtimePicker = createSelect({ label: 'Worker Runtime', options: [],
    iconFor: id => runtimeIcon(id || snapshot?.router.runtime), onChange: id => save({ runtime: id }) });
  function runtimeChoices() {
    const allowed = id => metadata.runtimes.some(def => def.id === id) && !!snapshot.overrides[id];
    const base = snapshot.router.runtime;
    const options = [['', t("跟随 Router") + ' · ' + runtimeLabel(base), { disabled: !allowed(base) }]];
    for (const { id, available } of data.runtimes) {
      if (!allowed(id) || (!available && definition?.id !== id)) continue;
      const label = runtimeLabel(id);
      options.push([id, data.availabilityPending || available ? label : t("{0}（不可启动）", label), { disabled: !available }]);
    }
    runtimePicker.setOptions(options, snapshot.runtime || '');
    runtimePicker.setDisabled(saving || !!data.availabilityPending);
    return runtimePicker.el;
  }

  function draw() {
    if (!worker) {
      panel.replaceChildren(h('div', { class: 'settings-notice' }, h('h2', {}, t("Worker 默认")),
        router ? t("请刷新查看 Worker 配置。") : t("当前调度模式未启用 Workers。")));
      return;
    }
    const title = h('div', { class: 'worker-row-title' },
      h('h2', {}, t("Worker 默认")), metadata?.editable && editDefaults,
      (snapshot || metadata?.editable === false) && h('span', { class: 'router-head-sub' },
        snapshot ? t("自动保存，新任务生效") : t("只读")));
    let runtime = worker.runtime;
    let model = modelInline(worker, t("CLI 默认"));
    let effort = effortInline(worker, t("CLI 默认"));
    if (snapshot && !definition) {
      model = h('span', { class: 'chip warn' }, t("{0} 不支持 Worker，请单独选择 Runtime。", runtimeLabel(snapshot.router.runtime)));
      effort = '—';
    } else if (snapshot) {
      const { own, label, baseModel, baseEffort } = choices();
      runtime = definition.id;
      const inherited = [label, baseModel].filter(Boolean).join(' · ');
      const names = new Set(['', ...catalog.map((item) => item.id), ...(definition.models ?? [])]);
      if (baseModel) names.add(baseModel);
      if (own.model) names.add(own.model);
      const display = own.model || baseModel;
      const caption = h('span', { class: 'inline-value' },
        display && h('span', { class: 'mono' }, display),
        !own.model && h('span', { class: 'worker-source' }, label));
      picker.sync({ models: [...names], model: own.model, inherited }, !saving, caption);
      model = picker.nodes;
      const levels = workerEfforts(definition, catalog, display);
      const effective = own.effort || baseEffort;
      if (!levels.length && !own.effort) {
        effort = effortInline({ ...worker, runtime, model: display, effort: baseEffort,
          defaultEffort: display === baseModel ? router.defaultEffort : null }, t("CLI 默认"));
      } else {
        const inherit = [label, effortLabel(baseEffort)].filter(Boolean).join(' · ');
        const choice = createSelect({
          label: t("Worker 推理档位"), value: own.effort || '',
          placeholder: t("{0}（不支持）", effortLabel(effective)),
          renderLabel: (text, level) => effortView(level || baseEffort, text),
          options: [...levels.map(level => [level, effortLabel(level)]),
            ['', inherit, { disabled: !!baseEffort && !levels.includes(baseEffort) }]],
          onChange: level => save({ effort: level }),
        });
        choice.setDisabled(saving);
        effort = choice.el;
        if (effective && !levels.includes(effective)) effort.classList.add('unsupported');
      }
    }
    const runtimeField = snapshot ? runtimeChoices() : h('span', { class: 'inline-value' }, runtimeChip(runtime),
      worker.followsRouter && h('span', { class: 'chip info' }, t("跟随 Router")));
    panel.replaceChildren(settingsRow(title, runtimeField, model, effort), status);
  }
  // Updating counts does not change the model catalog or the selected role.
  function acceptSlots(updated, expected) {
    if (!updated?.revision || !snapshot || saving || snapshot.revision !== expected) return false;
    snapshot = updated;
    return true;
  }
  return { panel, sync, acceptSlots, refreshAvailability() { if (snapshot) runtimeChoices(); } };
}

// A copy is a new role. Only the original can keep its legacy runtime.
export function profileRuntimeChoice(profile, original) {
  if (profile.runtime === 'inherit' && !original) return '';
  return profile.runtime ?? '';
}

// A pinned role inherits defaults for its own runtime, even when the preferred
// Worker runs elsewhere. Never borrow a model from a different runtime.
export function profileValues(profile, preferred, overrides, router) {
  const runtime = profile.runtime === 'inherit' ? preferred : profile.runtime;
  const own = overrides[runtime];
  const same = Boolean(runtime && runtime === router?.runtime);
  return {
    runtime,
    model: profile.model || own?.model || routerModelFor(runtime, router),
    effort: profile.effort || own?.effort || (same && router.effort) || '',
  };
}

export function workerProfilePanel({ client, firstProfiles, onSettings, position, data, runtimeLabel, runtimeChip, runtimeIcon, createSelect, createPicker, openSettingsModal, render, errors, errorText }) {
  const panel = h('section', { class: 'role-directory' });
  const available = (id) => data.runtimes.some((r) => r.id === id && r.available);
  const runtimeOption = ({ id }) => [id, data.availabilityPending || available(id) ? runtimeLabel(id) : t("{0}（不可启动）", runtimeLabel(id))];
  const editDefaults = button(t("高级设置"), () => openEditor(null, editDefaults, 'defaults'), { hidden: true, 'aria-haspopup': 'dialog' });
  let mode;
  let generation = 0;
  let settings;
  let preferred;
  let activeRouter;
  const access = h('div', { class: 'panel-head muted role-access', role: 'status' },
    t("如需编辑，请在管理台所在机器执行 ovsa console auth，再用 API key 登录。启用后会隐藏 SSH 远程来源。"));
  let routerReadOnly = false;
  function showAccess() {
    if (!routerReadOnly && settings?.editable !== false) return access.remove();
    if (access.parentNode !== panel) panel.prepend(access);
  }
  let selectedId = position?.id;
  let finishRestore;
  let savedDefaults;
  let redrawSummary;
  const initialOverrides = Object.fromEntries(data.runtimes.map((r) =>
    [r.id, { model: r.workerModel, effort: r.workerEffort }]));

  function showDefaults(state) {
    savedDefaults = state;
    preferred = state.runtime || state.router.runtime;
    redrawSummary?.();
    // Loading the editable defaults can shrink the reading area after the first paint.
    if (finishRestore) requestAnimationFrame(finishRestore);
    finishRestore = null;
  }

  function profileView(profiles, editable) {
    const add = editable && button([h('span', { 'aria-hidden': 'true' }, '+'), t("新建 Profile")], (e) => openEditor(null, e.currentTarget), { class: 'btn small primary role-create', disabled: profiles.length >= 16, 'aria-haspopup': 'dialog' });
    const heading = h('h2', { class: 'role-heading', title: t("Router 按职责为 Owner 的任务选择 Profile，未匹配时使用默认 Worker。") },
      'Worker Profiles ', h('span', { class: 'muted num' }, profiles.length + '/16'));
    if (!profiles.length) return h('div', { class: 'role-empty' },
      h('div', { class: 'role-empty-head' }, heading, add),
      h('div', { class: 'role-empty-body' },
        h('strong', {}, t("尚未创建角色，任务将使用默认 Worker。")),
        h('span', { class: 'muted' }, t("可为不同角色设置职责、指令和技能。Router 会按任务选择合适的角色。"))));

    const header = h('div', { class: 'role-header' }, heading, add);
    const detail = h('article', { class: 'role-detail', id: 'worker-profile-detail' });
    const results = h('div', { class: 'role-list', id: 'worker-profile-options', role: 'group', 'aria-label': t("切换角色") });
    const empty = h('div', { class: 'muted', role: 'status', hidden: true }, t("没有匹配的角色"));
    const label = t("按 ID 或职责搜索");
    const search = h('input', { type: 'search', placeholder: label, 'aria-label': label,
      'aria-controls': results.id, oninput: filter, onkeydown(event) {
        if (event.isComposing) return;
        if (event.key === 'Enter' || event.key === 'ArrowDown') {
          event.preventDefault();
          results.querySelector('button')?.focus();
          if (event.key === 'Enter') results.querySelector('button')?.click();
        }
      } });
    const options = new Map(profiles.map((profile) => {
      const id = h('span', { class: 'role-id' }, h('span', {}, profile.id.slice(0, -8)), profile.id.slice(-8));
      const item = button(id, () => select(profile), { class: 'role-choice', title: profile.id + ' · ' + profile.description,
        'aria-controls': detail.id, 'aria-label': profile.id + (profile.enabled === false ? ' · ' + t("已停用") : '') });
      if (profile.enabled === false) item.append(h('span', { class: 'chip warn' }, t("已停用")));
      item.append(h('small', {}, profile.description));
      return [profile, item];
    }));
    results.addEventListener('keydown', (event) => {
      const items = Array.from(results.children);
      const index = items.indexOf(event.target);
      const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
      if (target == null) return;
      event.preventDefault();
      const next = items[(target + items.length) % items.length];
      next.focus();
      next.click();
    });
    function filter() {
      const query = search.value.trim().toLowerCase();
      const rank = (id) => id === query ? 0 : id.startsWith(query) ? 1 : id.includes(query) ? 2 : 3;
      const matches = profiles.filter((p) => (p.id + ' ' + p.description).toLowerCase().includes(query))
        .sort((a, b) => rank(a.id.toLowerCase()) - rank(b.id.toLowerCase()));
      results.replaceChildren(...matches.map((p) => options.get(p)));
      results.scrollTop = 0;
      empty.hidden = !!matches.length;
    }
    function select(profile) {
      if (profile.id === selectedId && detail.hasChildNodes()) return;
      selectedId = profile.id;
      for (const [p, item] of options) item.setAttribute('aria-pressed', String(p === profile));
      const inherits = profile.runtime === 'inherit';
      const canCopy = !profile.instructionsFile && !profile.skills?.some((name) => /[\\/]/.test(name));
      const chip = (value) => h('span', { class: value ? 'chip' : 'chip info' }, value || t("跟随 Worker"));
      const runtime = h('div', { class: 'inline-value' });
      const model = h('div', { class: 'inline-value' });
      const effort = h('div', { class: 'inline-value' });
      const source = () => h('span', { class: 'role-source' }, t("跟随 Worker"));
      function metric(node, label, explicit, value) {
        node.replaceChildren(h('span', { class: 'muted' }, label), chip(value || t("CLI 默认")));
        if (!explicit) node.append(source());
      }
      redrawSummary = () => {
        const values = profileValues(profile, preferred, savedDefaults?.overrides ?? initialOverrides, activeRouter);
        runtime.replaceChildren(runtimeChip(values.runtime));
        if (inherits) runtime.append(h('span', { class: 'role-source' }, t("跟随 Worker（旧配置）")));
        if (profile.enabled === false) runtime.append(h('span', { class: 'chip warn' }, t("已停用")));
        else if (!data.availabilityPending && (!available(values.runtime) || !settings.runtimes.some((item) => item.id === values.runtime))) runtime.append(h('span', { class: 'chip warn' }, t("不可启动")));
        metric(model, t("模型"), profile.model, values.model);
        metric(effort, t("推理档位"), profile.effort, effortView(values.effort));
      };
      redrawSummary();
      const actions = editable && h('div', { class: 'settings-actions' },
        button(t("编辑"), (e) => openEditor(profile, e.currentTarget), { 'aria-haspopup': 'dialog', 'aria-label': t("编辑 {0}", profile.id) }),
        canCopy && button(t("复制"), (e) => openEditor(profile, e.currentTarget, 'copy'),
          { 'aria-haspopup': 'dialog', 'aria-label': t("复制 {0}", profile.id), disabled: profiles.length >= 16 }));

      const policy = profile.instructionsFile || profile.instructions;
      const policyLabel = profile.instructionsFile ? t("指令文件（只读）") : t("角色指令");
      detail.scrollTop = 0;
      detail.setAttribute('aria-label', profile.id);
      detail.replaceChildren(
        h('div', { class: 'role-title' }, h('h3', {}, profile.id), actions),
        h('div', { class: 'role-brief' }, h('p', { 'aria-label': t("职责描述") }, profile.description)),
        h('div', { class: 'role-values' }, runtime, model, effort));
      if (profile.skills?.length) detail.append(h('div', { class: 'role-skills' },
        h('span', { class: 'muted num' }, t("技能") + ' ' + profile.skills.length), profile.skills.map(name => chip(name))));
      if (editable) detail.append(h('div', { class: 'role-instruction-box' },
        h('h3', {}, policyLabel),
        h('div', { class: 'role-instruction-scroll' },
          h('div', { role: 'region', tabindex: 0, 'aria-label': policyLabel },
            policy ? instructionText(policy) : h('span', { class: 'muted' }, t("未设置角色指令"))))));
    }
    const current = profiles.find((p) => p.id === selectedId) ?? profiles[0];
    filter();
    select(current);
    const index = h('div', { class: 'role-index' }, profiles.length > 1 && search,
      h('div', { class: 'role-list-space' }, results, empty));
    // Restore only the matching role on entry, never after saving or switching roles.
    const initial = position;
    position = null;
    requestAnimationFrame(() => {
      const item = options.get(current);
      if (!item.isConnected || current.id !== selectedId) return;
      if (item.offsetTop + item.offsetHeight > results.clientHeight) results.scrollTop = item.offsetTop;
      if (initial?.id !== selectedId || !editable || !initial.scroll) return;
      const reader = detail.querySelector('.role-instruction-scroll > div');
      reader.scrollTop = initial.scroll;
      const applied = reader.scrollTop;
      if (applied < initial.scroll) {
        finishRestore = () => {
          if (reader.isConnected && reader.scrollTop === applied) reader.scrollTop = initial.scroll;
        };
      }
    });
    return h('div', { class: 'role-view' }, header, h('div', { class: 'role-workspace' }, index, detail));
  }

  async function refresh() {
    const seq = ++generation;
    try {
      const request = firstProfiles ?? client.workerProfiles();
      firstProfiles = null;
      const result = await request;
      if (seq !== generation || !panel.isConnected) return;
      settings = result;
      redrawSummary = null;
      const { profiles, editable } = settings;
      editDefaults.hidden = !editable;
      onSettings();
      panel.replaceChildren();
      showAccess();
      panel.append(profileView(profiles, editable));
    } catch (error) {
      if (seq === generation) {
        panel.replaceChildren(h('div', { class: 'panel-body' }, 'Worker Profiles · ', errorText(error)));
        showAccess();
      }
    }
  }

  async function openEditor(source, trigger, kind = 'profile') {
    const defaults = kind === 'defaults';
    const original = kind === 'copy' ? null : source;
    const profile = source ?? {};
    const { profiles, revision, runtimes } = settings;
    const title = defaults ? t("Worker 高级设置") : original ? t("编辑 {0}", profile.id)
      : source ? t("复制 {0}", profile.id) : t("新建 Profile");
    const slot = h('div', { class: 'worker-content pending' }, t("正在加载…"));
    let dirty = () => false;
    let saving = false;
    const modal = openSettingsModal(title, slot, trigger, defaults ? 'defaults-modal' : 'role-modal', {
      dirty: () => dirty(), busy: () => saving,
    });
    let state;
    const reveal = setTimeout(() => slot.classList.remove('pending'), 180);
    try { state = await client.workerDefaults(); }
    catch (error) { slot.textContent = errors[error.code] ?? errorText(error); return; }
    finally { clearTimeout(reveal); slot.classList.remove('pending'); }
    if (!slot.isConnected) return;
    const id = h('input', { required: true, readonly: !!original, maxlength: 64, pattern: '[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}',
      value: original?.id ?? '', placeholder: 'backend' });
    id.addEventListener('input', () => {
      id.setCustomValidity(profiles.some((p) => p !== original && p.id === id.value) ? t("此 ID 已存在。") : '');
    });
    const description = h('textarea', { id: 'role-description', required: true, rows: 4, maxlength: 240,
      placeholder: t("写明适用任务、选择条件，以及与相近角色的分工。") }, profile.description ?? '');
    // The manifest requires one line. Soft wrapping keeps long descriptions legible.
    description.addEventListener('input', () => {
      description.setCustomValidity(/[\x00-\x1f\x7f]/.test(description.value) ? t("职责描述须为单段文字，请去掉换行或制表符。") : '');
    });
    const enabled = createSelect({ label: t("状态"), value: profile.enabled === false ? 'off' : 'on',
      options: [['on', t("启用")], ['off', t("停用")]] });
    const baseRuntime = state.runtime || state.router.runtime;
    const canInherit = runtimes.some((item) => item.id === baseRuntime);
    const unsupportedRuntime = t("默认 Runtime 不支持 Worker，请单独选择 Runtime。");
    const runtimeOptions = runtimes.map(runtimeOption);
    if (defaults) runtimeOptions.unshift(['', t("跟随 Router") + ' · ' + runtimeLabel(state.router.runtime)]);
    else if (original?.runtime === 'inherit') {
      runtimeOptions.unshift(['inherit', t("跟随 Worker（旧配置）") + ' · ' + runtimeLabel(baseRuntime)]);
    }
    const runtime = createSelect({
      label: 'Runtime', value: defaults ? state.runtime : profileRuntimeChoice(profile, original),
      placeholder: t("请选择 Runtime"), options: runtimeOptions,
      iconFor: (id) => runtimeIcon(id === 'inherit' ? baseRuntime : id || state.router.runtime),
      onChange: syncModel,
    });
    let invalidEffort = false;
    let inheritedEffort = '';
    let invalidModel = false;
    let reset = false;
    let seq = 0;
    let model = '';
    let refreshChoices;
    const picker = createPicker((_, value) => {
      model = value;
      refreshChoices();
    }, 'draft');
    const effort = createSelect({
      label: t("推理档位"), options: [],
      renderLabel: (text, level) => effortView(level || inheritedEffort, text),
      onChange: () => refreshChoices(),
    });
    async function syncModel() {
      const request = ++seq;
      const target = defaults ? runtime.value || state.router.runtime
        : runtime.value === 'inherit' ? baseRuntime : runtime.value;
      const def = runtimes.find((item) => item.id === target);
      if (!defaults) {
        submit.disabled = !runtime.value;
        if (runtime.value) runtime.trigger.removeAttribute('aria-invalid');
        if ([t("请选择 Runtime"), unsupportedRuntime].includes(feedback.textContent)) feedback.textContent = '';
      }
      const own = state.overrides[target] ?? {};
      // Pinning a legacy profile to its current runtime preserves its explicit overrides.
      const sameRuntime = runtime.value === profile.runtime || (profile.runtime === 'inherit' && target === baseRuntime);
      const saved = defaults ? (reset ? {} : own) : (sameRuntime ? profile : {});
      const follows = target === state.router.runtime;
      const inherit = defaults ? (follows ? t("跟随 Router") : t("CLI 默认")) : t("跟随 Worker");
      const resolved = activeRouter?.runtime === target ? activeRouter.resolvedModel : '';
      const inheritedModel = (!defaults && own.model) || routerModelFor(target, state.router, resolved);
      inheritedEffort = (!defaults && own.effort) || (follows && state.router.effort) || '';
      const inherited = [inherit, inheritedModel].filter(Boolean).join(' · ');
      model = saved.model ?? '';
      const names = new Set([...(def?.models ?? []), own.model, inheritedModel, saved.model].filter(Boolean));
      let catalog = [];
      refreshChoices = (wanted = effort.value) => {
        if (model) names.add(model);
        invalidModel = Boolean(defaults && model && catalog.length && !catalogModel(catalog, model));
        const caption = invalidModel ? t("{0}（不支持）", model) : model || inherited;
        picker.sync({ models: ['', ...names], inherited, model }, !!def, caption);
        picker.nodes[0].setAttribute('aria-invalid', String(invalidModel));
        const levels = workerEfforts(def, catalog, model || inheritedModel);
        const conflict = defaults && model && inheritedEffort && !levels.includes(inheritedEffort);
        const inheritedLabel = [inherit, effortLabel(inheritedEffort)].filter(Boolean).join(' · ');
        const options = [['', conflict ? t("{0}（不支持）", inheritedLabel) : inheritedLabel],
          ...levels.map((level) => [level, effortLabel(level)])];
        invalidEffort = wanted ? !levels.includes(wanted) : Boolean(conflict);
        if (wanted && invalidEffort) options.push([wanted, t("{0}（不支持）", effortLabel(wanted)), { disabled: true }]);
        effort.setOptions(options, wanted || '');
        effort.setDisabled(!levels.length && !wanted);
        effort.trigger.setAttribute('aria-invalid', String(invalidEffort));
        if (defaults && (invalidEffort || invalidModel)) fields.querySelector('.worker-more').open = true;
        if ((!invalidModel && feedback.textContent === t("模型不在当前目录中，请刷新后重试。"))
          || (!invalidEffort && feedback.textContent === t("请选择可用的推理档位。"))) feedback.textContent = '';
      };
      refreshChoices(saved.effort || '');
      if (!def) return;
      try {
        const result = await client.workerModels(target);
        if (seq !== request || !slot.isConnected) return;
        catalog = result.models;
        for (const item of catalog) names.add(item.id);
        refreshChoices();
      } catch { /* The runtime's static options and custom ids still work. */ }
    }
    const instructions = h('textarea', { id: 'role-instructions', rows: 10, maxlength: 4096,
      readonly: !!profile.instructionsFile, placeholder: t("写明执行步骤、权限边界、异常处理和交付要求，可分条编写。") },
      profile.instructionsFile ?? profile.instructions ?? '');
    const skills = defaults ? null : skillPicker(client, profile.skills ?? [], errorText);
    const fallback = createSelect({ label: t("备用 Runtime"), value: state.fallback, iconFor: runtimeIcon,
      options: [['', t("实例默认") + ' · ' + (state.base.fallback || t("关闭"))], ['off', t("关闭")], ...runtimes.map(runtimeOption)] });
    const policy = h('fieldset', { class: 'worker-policy' }, h('legend', {}, t("按任务指定模型")));
    const taskOptions = [
      ['', t("实例默认") + ' · ' + (state.base.taskChoice ? t("允许") : t("禁止"))],
      ['on', t("允许")], ['off', t("禁止")],
    ].map(([value, name]) => {
      const radio = h('input', { type: 'radio', name: 'task-choice', value, checked: value === state.taskChoice });
      policy.append(h('label', {}, radio, h('span', {}, name)));
      return radio;
    });
    const taskChoice = () => taskOptions.find((input) => input.checked)?.value ?? '';
    function stepper(label, input, base) {
      const adjust = (delta) => {
        const current = input.value === '' ? base : input.valueAsNumber;
        input.value = Math.max(Number(input.min), Math.min(Number(input.max), current + delta));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const decrease = button('−', () => adjust(-1), { 'aria-label': t("减少{0}", label) });
      const increase = button('+', () => adjust(1), { 'aria-label': t("增加{0}", label) });
      const update = () => {
        const current = input.value === '' ? base : input.valueAsNumber;
        decrease.disabled = current <= Number(input.min);
        increase.disabled = current >= Number(input.max);
      };
      input.addEventListener('input', update);
      update();
      input.setAttribute('aria-label', label);
      return h('div', { class: 'worker-count' }, h('span', {}, label),
        h('div', { class: 'worker-stepper' }, decrease, input, increase));
    }
    const number = (key, min) => h('input', { type: 'number', min, max: 64, placeholder: state.base[key], value: state[key] ?? '' });
    const slots = number('slots', 1);
    const reserved = number('reservedSlots', 0);
    const restore = defaults && button(t("恢复默认"), () => {
      if (!window.confirm(t("清除所有 Runtime 的 Worker 自定义设置？保存后生效。"))) return;
      reset = true;
      runtime.setValue('');
      fallback.setValue('');
      slots.value = reserved.value = '';
      taskOptions[0].checked = true;
      for (const input of [slots, reserved]) input.dispatchEvent(new Event('input'));
      void syncModel();
    });
    const remove = original && button(t("删除"), () => {
      if (window.confirm(t("删除 {0}？已结束的关联任务将无法使用此配置续跑。", profile.id))) void save(null);
    });
    const feedback = h('p', { class: 'router-change-feedback', role: 'status' });
    const runtimeField = selectField('Runtime', runtime.el);
    const modelFields = [selectField(t("模型"), picker.nodes), selectField(t("推理档位"), effort.el)];
    const fields = h('fieldset', { class: defaults ? 'profile-fields' : 'profile-fields role-layout' });
    if (defaults) {
      const more = h('details', { class: 'worker-more' }, h('summary', {}, t("更多模型配置")),
        runtimeField, h('div', { class: 'profile-options' }, modelFields));
      more.addEventListener('invalid', () => { more.open = true; }, true);
      fields.append(selectField(t("备用 Runtime"), fallback.el),
        h('div', { class: 'worker-counts' }, stepper(t("最大并发数"), slots, state.base.slots),
          stepper(t("跟进预留并发数"), reserved, state.base.reservedSlots)),
        policy, more,
        h('p', { class: 'muted' }, t("留空使用实例默认并发数。运行中的任务保持当前配置，新任务使用保存后的设置。")));
    } else {
      const expand = button(t("展开编辑"), () => {
        setExpanded(!fields.classList.contains('writing'));
        instructions.focus();
      }, { class: 'role-expand', 'aria-pressed': 'false' });
      function setExpanded(active) {
        fields.classList.toggle('writing', active);
        expand.setAttribute('aria-pressed', String(active));
        expand.textContent = active ? t("返回全部设置") : t("展开编辑");
      }
      fields.addEventListener('invalid', () => setExpanded(false), true);
      fields.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !event.isComposing && fields.classList.contains('writing')) {
          event.preventDefault();
          event.stopPropagation();
          setExpanded(false);
          expand.focus();
        }
      });
      function textField(input, title, help, action) {
        const counter = h('span', { class: 'num muted' });
        const count = () => { counter.textContent = input.value.length + ' / ' + input.maxLength; };
        input.addEventListener('input', count);
        count();
        return h('div', { class: 'role-text ' + input.id },
          h('div', { class: 'role-label' }, h('label', { for: input.id }, title),
            h('span', { class: 'muted' }, help), action, !input.readOnly && counter), input);
      }
      fields.append(
        h('div', { class: 'role-main' },
          h('div', { class: 'profile-options' }, field('ID', id), selectField(t("状态"), enabled.el)),
          textField(description, t("职责描述"), t("Router 据此选择角色")),
          textField(instructions, profile.instructionsFile ? t("指令文件（只读）") : t("角色指令"),
            profile.instructionsFile ? '' : t("Worker 执行任务时遵循"), !profile.instructionsFile && expand)),
        h('div', { class: 'role-side' },
          h('h3', {}, t("运行设置")), runtimeField,
          original?.runtime === 'inherit' && h('p', { class: 'muted' },
            t("改为固定 Runtime 前请备份此角色。保存后只能通过 config.json 恢复旧配置。")),
          modelFields, skills.node,
          h('p', { class: 'muted' }, t("仅选可信技能。停用后不接新任务。修改职责、指令或技能后，下一轮可能重建会话。"))));
    }
    const submit = h('button', { class: 'btn primary', type: 'submit' }, t("保存"));
    const actions = h('div', { class: 'router-change-actions worker-actions' }, restore, remove,
      button(t("取消"), modal.dismiss), submit);
    const form = h('form', { class: 'router-change', onsubmit: (event) => {
      event.preventDefault();
      const own = state.overrides[baseRuntime];
      const change = defaults && workerSettingsChange(state, {
        runtime: runtime.value, model: model.trim(), effort: effort.value, fallback: fallback.value,
        taskChoice: taskChoice(), slots: slots.value === '' ? null : slots.valueAsNumber,
        reservedSlots: reserved.value === '' ? null : reserved.valueAsNumber, expected: state.revision, reset,
      });
      if (defaults && !('runtime' in change)) {
        void save(change);
        return;
      }
      const keepSelection = defaults
        ? !reset && runtime.value === state.runtime && model === own?.model && effort.value === own?.effort
        : runtime.value === 'inherit' && (enabled.value === 'off' || (original?.runtime === 'inherit'
          && original.enabled !== false && model === (original.model ?? '') && effort.value === (original.effort ?? '')));
      if (!defaults && (!runtime.value || (runtime.value === 'inherit' && !canInherit && !keepSelection))) {
        fields.querySelector('.role-expand[aria-pressed="true"]')?.click();
        feedback.className = 'router-change-feedback bad';
        runtime.trigger.setAttribute('aria-invalid', 'true');
        feedback.textContent = runtime.value ? unsupportedRuntime : t("请选择 Runtime");
        runtime.trigger.focus();
        return;
      }
      if ((invalidModel || invalidEffort) && !keepSelection) {
        const more = fields.querySelector('details.worker-more');
        if (more) more.open = true;
        fields.querySelector('.role-expand[aria-pressed="true"]')?.click();
        feedback.className = 'router-change-feedback bad';
        feedback.textContent = invalidModel ? t("模型不在当前目录中，请刷新后重试。") : t("请选择可用的推理档位。");
        (invalidModel ? picker.nodes[0] : effort.trigger).focus();
        return;
      }
      if (defaults) {
        void save(change);
        return;
      }
      const next = { id: id.value, description: description.value.trim(), runtime: runtime.value };
      if (enabled.value === 'off') next.enabled = false;
      if (model.trim()) next.model = model.trim();
      if (effort.value) next.effort = effort.value;
      if (profile.instructionsFile) next.instructionsFile = profile.instructionsFile;
      else if (instructions.value.trim()) next.instructions = instructions.value;
      if (skills.values().length) next.skills = skills.values();
      void save(next);
    } }, fields, feedback, actions);
    // Compare saved values, ignoring searches, expanded panels and other transient UI.
    const draft = () => JSON.stringify([runtime.value, model, effort.value,
      ...(defaults ? [fallback.value, slots.value, reserved.value, taskChoice(), reset]
        : [id.value, enabled.value, description.value, instructions.value, skills.values()])]);
    void syncModel();
    const initial = draft();
    dirty = () => draft() !== initial || slots.validity.badInput || reserved.validity.badInput;
    slot.replaceChildren(form);
    (defaults ? fallback.trigger : original ? description : id).focus({ preventScroll: true });

    async function save(next) {
      if (fields.disabled) return;
      saving = fields.disabled = submit.disabled = true;
      for (const action of actions.children) action.disabled = true;
      feedback.className = 'router-change-feedback';
      feedback.textContent = t("正在保存…");
      try {
        let updatedDefaults;
        if (defaults) updatedDefaults = await client.updateWorkerDefaults(next);
        else {
          const updated = profiles.slice();
          if (!original) updated.push(next);
          else if (next) updated[profiles.indexOf(original)] = next;
          else updated.splice(profiles.indexOf(original), 1);
          await client.updateWorkerProfiles({ profiles: updated, expected: revision });
          selectedId = next?.id ?? updated[Math.max(0, profiles.indexOf(original) - 1)]?.id;
        }
        if (slot.isConnected) await modal.close();
        if (panel.isConnected) {
          if (defaults && !('runtime' in next)) onSettings(updatedDefaults, next.expected);
          else if (defaults) void render();
          else await refresh();
        }
      } catch (error) {
        const messages = {
          invalid_worker_settings: t("请检查模型、推理档位和并发数。"),
          worker_profile_in_use: t("有未结束的任务正在使用此 Profile，请先停用。"),
          worker_runtime_required: t("请选择 Runtime"),
          worker_runtime_unsupported: unsupportedRuntime,
          invalid_worker_profiles: t("请检查 ID 是否重复、职责是否为空、模型和技能是否有效，以及配置总量是否超过 32 KiB。"),
          worker_profile_files: t("无法加载指令文件或技能，请检查本机文件和技能名称。"),
          local_profile_path: t("新增本机文件路径请修改 config.json。"),
          router_config_not_saved: t("未能保存 Profile，请检查实例配置。"),
          router_settings_changed: t("设置已在其他位置更改，请关闭后重新编辑。"),
        };
        feedback.classList.add('bad');
        feedback.textContent = messages[error.code] ?? errors[error.code] ?? errorText(error);
        saving = false;
        for (const action of actions.children) action.disabled = false;
        if (error.code === 'router_settings_changed') {
          submit.disabled = true;
          if (restore) restore.disabled = true;
          if (remove) remove.disabled = true;
          if (defaults) onSettings();
          else void refresh();
        } else fields.disabled = false;
        feedback.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function sync(next, runtime, router, readOnly = false) {
    routerReadOnly = readOnly;
    if (next === 'workers') showAccess();
    preferred = savedDefaults ? savedDefaults.runtime || router.runtime : runtime;
    activeRouter = router;
    if (next === mode) {
      redrawSummary?.();
      return;
    }
    mode = next;
    panel.hidden = mode !== 'workers';
    if (!panel.hidden) void refresh();
    else {
      firstProfiles = null;
      generation++;
      settings = null;
      savedDefaults = null;
      redrawSummary = null;
      editDefaults.hidden = true;
    }
  }
  function readingPosition() {
    if (!selectedId || panel.hidden || !panel.querySelector('.role-detail')) return null;
    return { id: selectedId, scroll: panel.querySelector('.role-instruction-scroll > div')?.scrollTop ?? 0 };
  }
  return { panel, sync, editDefaults, showDefaults, readingPosition, refreshAvailability() { redrawSummary?.(); }, get settings() { return settings; } };
}
