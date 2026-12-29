// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { runtimePicker, rememberRuntime } from './runtime-picker.js';
import { t } from './i18n.js';

export function workerProfilePanel({ h, client, data, runtimeLabel, runtimeChip, openDrawer, closeDrawer,
  followRestart, errors, errorText }) {
  const panel = h('section', { class: 'panel settings-card' });
  const available = (id) => data.runtimes.some((r) => r.id === id && r.available);
  let mode;
  let generation = 0;

  async function refresh() {
    const seq = ++generation;
    try {
      const settings = await client.workerProfiles();
      if (seq !== generation) return;
      const { profiles, writable } = settings;
      const editable = writable && settings.editable;
      const add = editable && h('button', { class: 'btn small', disabled: profiles.length >= 16,
        onclick: (e) => edit(settings, null, e.currentTarget) }, t("新建 Profile"));
      panel.replaceChildren(
        h('div', { class: 'panel-head' }, h('h2', {}, 'Worker Profiles ', h('span', { class: 'muted num' }, profiles.length + '/16')), add),
        h('div', { class: 'settings-card-body muted' }, t("Router 按职责为 Owner 的任务选择 Profile，未匹配时使用默认 Worker。"),
          !editable && h('div', {}, writable ? errors.control_unavailable : errors.api_key_required)),
        ...profiles.map((profile) => h('div', { class: 'list-row profile-row' },
          h('div', { class: 'profile-info' },
            h('div', { class: 'profile-name' }, h('b', {}, profile.id), runtimeChip(profile.runtime),
              !available(profile.runtime) && h('span', { class: 'chip warn' }, t("不可启动"))),
            h('div', {}, profile.description),
            h('div', { class: 'muted' }, [profile.model, profile.effort, ...(profile.skills ?? [])].filter(Boolean).join(' · '))),
          editable && h('button', { class: 'btn small', 'aria-label': t("编辑 {0}", profile.id),
            onclick: (e) => edit(settings, profile, e.currentTarget) }, t("编辑")))));
    } catch (error) {
      if (seq === generation) panel.replaceChildren(h('div', { class: 'panel-body' }, 'Worker Profiles · ', errorText(error)));
    }
  }

  function edit(settings, original, trigger) {
    const profile = original ?? {};
    const { profiles, revision, runtimes } = settings;
    const field = (label, input) => h('label', {}, label, input);
    const option = (value, label = value) => h('option', { value }, label);
    const defaults = () => option('', t("CLI 默认"));
    const id = h('input', { required: true, readonly: !!original, maxlength: 64, pattern: '[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}',
      value: profile.id ?? '', placeholder: 'backend' });
    id.addEventListener('input', () => {
      id.setCustomValidity(profiles.some((p) => p !== original && p.id === id.value) ? t("此 ID 已存在。") : '');
    });
    const description = h('input', { required: true, maxlength: 240, value: profile.description ?? '',
      placeholder: t("例如：排查后端故障并运行回归测试") });
    const runtime = runtimePicker({
      ids: runtimes.map(({ id }) => id), runtimes: data.runtimes, label: runtimeLabel,
      value: profile.runtime ?? runtimes.find((r) => available(r.id))?.id,
      onChange: syncModel,
    });
    const models = h('datalist', { id: 'profile-models' });
    const model = h('input', { list: models.id, maxlength: 100, placeholder: t("CLI 默认") });
    const effort = h('select', { 'aria-label': t("推理档位") });
    function syncModel() {
      const def = runtimes.find((item) => item.id === runtime.value) ?? { models: [], efforts: [] };
      const saved = data.runtimes.find((r) => r.id === runtime.value);
      const same = runtime.value === profile.runtime;
      const names = new Set([...def.models, saved?.workerModel, saved?.model].filter(Boolean));
      models.replaceChildren(...Array.from(names, (name) => option(name)));
      model.value = same ? profile.model ?? '' : '';
      effort.replaceChildren(defaults(), ...def.efforts.map((name) => option(name)));
      effort.value = same ? profile.effort ?? '' : '';
      effort.disabled = !def.efforts.length;
    }
    syncModel();
    const instructions = h('textarea', { rows: 4, maxlength: 4096, readonly: !!profile.instructionsFile },
      profile.instructionsFile ?? profile.instructions ?? '');
    const skills = h('textarea', { rows: 2, placeholder: 'sql-review' }, (profile.skills ?? []).join('\n'));
    const feedback = h('p', { class: 'router-change-feedback', role: 'status' });
    const submit = h('button', { class: 'btn primary', type: 'submit', disabled: !runtime.value }, t("保存并重启"));
    const remove = original && h('button', { class: 'btn', type: 'button', onclick: () => {
      if (window.confirm(t("删除 {0} 并重启实例？引用它的任务将无法继续执行。", profile.id))) void save(null);
    } }, t("删除"));
    const fields = h('fieldset', { class: 'profile-fields' },
      field('ID', id), field(t("职责描述"), description), h('div', { class: 'profile-runtime' }, 'Runtime', runtime.root),
      h('div', { class: 'profile-options' }, field(t("模型"), model), field(t("推理档位"), effort)), models,
      field(profile.instructionsFile ? t("指令文件（只读）") : t("角色指令（可选）"), instructions),
      field(t("技能名称（每行一个，最多 12 个）"), skills),
      h('p', { class: 'muted' }, t("仅使用可信指令和技能。新增本机文件路径请修改 config.json。保存会重启当前实例。仅修改模型或推理档位时，任务下一轮可复用原会话。若职责描述、角色指令或技能路径等策略文本发生变化，任务会从记录重建会话。删除 Profile 后，引用它的任务将无法继续。")),
      h('div', { class: 'router-change-actions' }, submit, remove));
    const form = h('form', { class: 'section router-change', onsubmit: (event) => {
      event.preventDefault();
      const next = { id: id.value, description: description.value.trim(), runtime: runtime.value };
      if (model.value.trim()) next.model = model.value.trim();
      if (effort.value) next.effort = effort.value;
      if (profile.instructionsFile) next.instructionsFile = profile.instructionsFile;
      else if (instructions.value.trim()) next.instructions = instructions.value;
      const names = skills.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (names.length) next.skills = names;
      void save(next);
    } }, fields, feedback, h('button', { class: 'btn', type: 'button', onclick: closeDrawer }, t("关闭")));
    openDrawer(original ? t("编辑 {0}", profile.id) : t("新建 Profile"), form, trigger, 'medium');

    async function save(next) {
      if (fields.disabled || (next && !next.runtime)) return;
      const updated = profiles.slice();
      if (!original) updated.push(next);
      else if (next) updated[profiles.indexOf(original)] = next;
      else updated.splice(profiles.indexOf(original), 1);
      fields.disabled = true;
      feedback.className = 'router-change-feedback';
      feedback.textContent = t("正在保存配置并启动重启…");
      try {
        const { job } = await client.updateWorkerProfiles({ profiles: updated, expected: revision });
        if (next && next.runtime !== original?.runtime) rememberRuntime(next.runtime);
        void refresh();
        feedback.textContent = t("配置已保存，正在重启实例…");
        await followRestart(client, job.id, form, feedback);
      } catch (error) {
        const messages = {
          invalid_worker_profiles: t("请检查 ID 是否重复、职责是否为空、模型和技能是否有效，以及配置总量是否超过 32 KiB。"),
          worker_profile_files: t("无法加载指令文件或技能，请检查本机文件和技能名称。"),
          local_profile_path: t("新增本机文件路径请修改 config.json。"),
          router_config_not_saved: t("未能保存 Profile，请检查实例配置。"),
        };
        feedback.classList.add('bad');
        feedback.textContent = messages[error.code] ?? errors[error.code] ?? errorText(error);
        if (error.code === 'router_settings_changed') void refresh();
        else fields.disabled = false;
      }
      feedback.scrollIntoView({ block: 'nearest' });
    }
  }

  function sync(next) {
    if (next === mode) return;
    mode = next;
    panel.hidden = mode !== 'workers';
    if (!panel.hidden) void refresh();
  }
  return { panel, sync };
}
