// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The owner's /worker card: what the workers scheduler is doing, and the
// settings that steer new and queued work. Runtime, model, effort, fallback,
// both slot counts and per-task worker choice are edited here by the owner in a
// direct chat. Runtime is chosen above the form and redraws it with that
// runtime's models and efforts; the rest is submitted together, applying only
// what changed and nothing when the settings changed since the card was drawn.

import { TONE, commandCard, factLines, factStrip, heading, markdown, md, note, plain } from './command-cards.mjs';
import { isRuntimeDefaultModel } from './runtime-catalog.mjs';
import { isWorkerRuntime } from './worker-settings.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';
import { listedModel, modelOptions, modelsOf, offeredRuntimes } from './settings-card.mjs';
import { RESERVED_SLOTS, WORKER_SLOTS } from './tasks.mjs';

// The callback value key on the /worker card's controls.
export const WORKER_CARD = 'superagent_worker';
// The workers follow the router's runtime unless the owner chose one.
export const FOLLOW = 'router';
// The CLI's own default model or effort, or the instance's default slot count.
export const DEFAULT = 'default';

const NOTE = { text_size: 'notation', text_color: 'grey' };

function select(options, initial, extra = {}) {
  const values = new Set(options.map(([value]) => value));
  return {
    tag: 'select_static', width: 'fill',
    options: options.map(([value, label]) => ({ text: plain(label), value })),
    ...(values.has(initial) ? { initial_option: initial } : {}),
    ...extra,
  };
}

const label = (text) => ({ tag: 'div', text: plain(text, NOTE) });
const field = (text, control) => [label(text), control];

function row(columns) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: columns.map(([weight, elements]) => ({ tag: 'column', width: 'weighted', weight, vertical_align: 'center', vertical_spacing: '4px', elements })) };
}

function liveCounts(live) {
  const count = (test) => live.filter(test).length;
  return [
    ['运行中', count((task) => task.status === 'running')],
    ['排队', count((task) => task.status === 'queued')],
    ['等待回复', count((task) => task.status === 'waiting' && !task.dormant)],
    ['久未回复', count((task) => task.dormant)],
  ];
}

function defaultsFor(tasks, settings, defaults) {
  return {
    slots: defaults?.slots ?? tasks?.slots ?? settings.config?.workerSlots ?? WORKER_SLOTS,
    reservedSlots: defaults?.reservedSlots ?? tasks?.reservedSlots ?? settings.config?.workerReservedSlots ?? RESERVED_SLOTS,
  };
}

// What the card compares a submission against: the router facts the worker
// follows, and every worker setting, including explicit slot overrides.
export function workerCurrent(snapshot, settings) {
  const runtime = settings.configuredRuntime() ?? FOLLOW;
  const effective = runtime === FOLLOW ? snapshot.runtime ?? '' : runtime;
  const own = isWorkerRuntime(effective) ? settings.own(effective) : { model: '', effort: '' };
  const overrides = settings.slotOverrides();
  return {
    router: { runtime: snapshot.runtime ?? '', model: snapshot.model || '', effort: snapshot.effort || '' },
    runtime,
    model: own.model || '',
    effort: own.effort || '',
    fallback: settings.fallbackValue(),
    slots: overrides.slots,
    reservedSlots: overrides.reservedSlots,
    taskChoice: settings.taskChoiceValue?.() ?? '',
  };
}

export function workerOverview({ snapshot, settings, tasks }) {
  const { live, slots } = tasks.overview({ recent: 0 });
  const preferred = settings.preferred();
  const effective = settings.forNewWork();
  const fallback = settings.fallback();
  const supported = isWorkerRuntime(effective);
  const model = supported ? settings.modelFor(effective) : null;
  const paused = settings.unavailable(preferred);
  const preference = settings.configuredRuntime() ? preferred : `跟随 Router（${preferred ?? '—'}）`;
  const taskChoiceOn = settings.taskChoice?.() === true;
  const taskChoiceSource = settings.taskChoiceSource?.() ?? 'config';
  const taskChoiceLine = taskChoiceOn
    ? '开：router 可为单个任务指定 Runtime、模型和档位'
    : taskChoiceSource === 'off'
      ? '关（已在 /worker 设置中关闭）'
      : '关（config.json 里该实例的 taskWorkerChoice 为 false）';
  const routing = [
    ['新任务 Runtime', effective === preferred ? preference : effective ?? '—'],
    ...(effective !== preferred ? [['首选 Runtime', preference]] : []),
    ['备选 Runtime', fallback ?? '未设置'],
    ['模型', supported ? model.model ?? 'CLI 默认' : '—'],
    ['推理档位', supported ? model.effort ?? 'CLI 默认' : '—'],
    ['按任务指定模型', taskChoiceLine],
  ];
  const counts = [
    ['常规槽位', `${slots.used} / ${slots.of}`],
    ['跟进预留', `${slots.reserved} / ${slots.reservedOf}`],
    ...liveCounts(live),
  ];
  const warning = !supported ? '请为 Worker 选择可用的 Runtime。'
    : paused ? (effective === preferred ? '首选 Runtime 暂停接单，目前没有可用备选。' : '首选 Runtime 暂停接单，新任务优先使用备选。') : '';
  return { live, slots, preferred, effective, fallback, supported, model, paused, preference, routing, counts, warning };
}

// A model dropdown's options page so a long catalogue stays under Lark's
// element size limit: the leading default and the saved model stay pinned,
// the rest move by page buttons that redraw the card.
function pagedOptions(options, initial, draft, value, controls) {
  const unique = [...new Map(options.map((pair) => [pair[0], pair])).values()];
  const pinned = unique.filter(([id]) => id === DEFAULT || id === initial);
  const pages = [[]];
  let bytes = 0;
  for (const pair of unique) {
    if (pinned.includes(pair)) continue;
    const size = Buffer.byteLength(JSON.stringify(pair)) + 64;
    if (pages.at(-1).length && (pages.at(-1).length >= 30 || bytes + size > 7500)) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1).push(pair);
    bytes += size;
  }
  if (pages.length === 1) return unique;
  const page = Math.max(0, Math.min(draft.page ?? 0, pages.length - 1));
  const move = (text, delta) => ({
    tag: 'button', type: 'default', width: 'fill', text: plain(text),
    behaviors: [{ type: 'callback', value: value('runtime', { page: (page + delta + pages.length) % pages.length }) }],
  });
  controls.push(row([
    [2, [label(`Worker 模型 ${page + 1}/${pages.length}`)]],
    [1, [move('上一页', -1)]],
    [1, [move('下一页', 1)]],
  ]));
  return [...pinned, ...pages[page]];
}

function slotOptions(base, current) {
  const values = new Set();
  for (let n = 1; n <= 8; n += 1) values.add(n);
  if (Number.isInteger(base)) values.add(base);
  if (Number.isInteger(current)) values.add(current);
  return [[DEFAULT, `默认（${base}）`], ...[...values].sort((a, b) => a - b).map((n) => [String(n), String(n)])];
}

function reservedOptions(base, current) {
  const values = new Set();
  for (let n = 0; n <= 4; n += 1) values.add(n);
  if (Number.isInteger(base)) values.add(base);
  if (Number.isInteger(current)) values.add(current);
  return [[DEFAULT, `默认（${base}）`], ...[...values].sort((a, b) => a - b).map((n) => [String(n), String(n)])];
}

export function workerCard({ snapshot, settings, tasks = null, draft = null, seen = null, availability = null, defaults = null }) {
  const now = workerCurrent(snapshot, settings);
  seen ??= JSON.stringify(now);
  draft ??= { runtime: now.runtime };
  const value = (action, extra = {}) => ({ [WORKER_CARD]: action, draft, seen, ...extra });
  const overview = workerOverview({ snapshot, settings, tasks });
  const base = defaultsFor(tasks, settings, defaults);

  const runtimeChoice = draft.runtime ?? FOLLOW;
  const target = runtimeChoice === FOLLOW ? snapshot.runtime ?? '' : runtimeChoice;
  const runs = isWorkerRuntime(target);
  const own = runs ? settings.own(target) : { model: '', effort: '' };
  const efforts = runs ? settings.efforts(target) : [];
  const models = runs ? modelsOf(target, snapshot) : [];
  const selection = listedModel(models, own.model);
  const sameRuntime = target === snapshot.runtime;
  const inheritedModel = sameRuntime && snapshot.model && !isRuntimeDefaultModel(snapshot.runtime, snapshot.model) ? snapshot.model : '';
  const inheritedEffort = sameRuntime ? snapshot.effort || '' : '';
  const unsetModel = inheritedModel || 'CLI 默认';
  const unsetEffort = inheritedEffort || 'CLI 默认';
  const initialModel = own.model || DEFAULT;
  const controls = [];
  const modelChoices = pagedOptions(modelOptions(models, unsetModel, selection, own.model), initialModel, draft, value, controls);

  const keep = [snapshot.runtime, draft.runtime === FOLLOW ? null : draft.runtime,
    settings.configuredRuntime(), settings.fallbackValue() === 'off' ? null : settings.fallbackValue()].filter(Boolean);
  const workerIds = offeredRuntimes(WORKER_RUNTIMES, availability, keep);
  const fallbackValue = settings.fallbackValue();
  const fallbackSelected = fallbackValue === 'off' ? 'off' : isWorkerRuntime(fallbackValue) ? fallbackValue : DEFAULT;
  const fallbackIds = offeredRuntimes(WORKER_RUNTIMES, availability, [fallbackSelected, settings.configuredRuntime(), snapshot.runtime].filter(Boolean));

  const overrides = settings.slotOverrides();
  const slotsSelected = overrides.slots === null ? DEFAULT : String(overrides.slots);
  const reservedSelected = overrides.reservedSlots === null ? DEFAULT : String(overrides.reservedSlots);
  const taskChoiceValue = settings.taskChoiceValue?.() ?? '';
  const taskChoiceSelected = taskChoiceValue || DEFAULT;
  const taskChoiceDefault = settings.defaultTaskChoice?.() ?? (settings.taskChoice?.() === true);

  const runtimeSelect = select([[FOLLOW, `跟随 Router（${snapshot.runtime ?? '—'}）`], ...workerIds.map((id) => [id, id])], draft.runtime,
    { name: 'worker_runtime', behaviors: [{ type: 'callback', value: value('runtime') }] });
  const modelSelect = select(modelChoices, initialModel,
    { name: 'worker_model', placeholder: plain('模型'), ...(runs ? {} : { disabled: true }) });
  const effortSelect = select([[DEFAULT, unsetEffort], ...efforts.map((level) => [level, level])], own.effort && efforts.includes(own.effort) ? own.effort : DEFAULT,
    { name: 'worker_effort', placeholder: plain('推理档位'), ...(runs && efforts.length ? {} : { disabled: true }) });
  const fallbackSelect = select([
    [DEFAULT, `默认（${settings.defaultFallback() ?? '未设置'}）`],
    ['off', '关闭（不自动切换）'],
    ...fallbackIds.map((id) => [id, id]),
  ], fallbackSelected, { name: 'worker_fallback', placeholder: plain('备选 Runtime') });
  const slotsSelect = select(slotOptions(base.slots, overrides.slots), slotsSelected,
    { name: 'worker_slots', placeholder: plain('并发数') });
  const reservedSelect = select(reservedOptions(base.reservedSlots, overrides.reservedSlots), reservedSelected,
    { name: 'worker_reserved', placeholder: plain('跟进预留') });
  const taskChoiceSelect = select([
    [DEFAULT, `默认（${taskChoiceDefault ? '开' : '关'}）`],
    ['on', '开'],
    ['off', '关'],
  ], taskChoiceSelected, { name: 'worker_task_choice', placeholder: plain('按任务指定模型') });

  const notes = [];
  if (!runs) notes.push(`Worker 不能运行在 ${target} 上：请为 Worker 另选一个 Runtime`);
  else if (!models.length) notes.push(`${target} 未找到可选模型，请检查该 Runtime 的模型配置后重试`);
  else if (own.model && !selection) notes.push(`worker 已保存的模型 ${own.model} 无法匹配当前目录，可重新选择`);

  const elements = [
    ...(overview.warning ? [markdown(`<font color='orange'>${md(overview.warning)}</font>`)] : []),
    factStrip(overview.counts.slice(0, 2)),
    markdown(overview.counts.slice(2).map(([name, n]) => `${name} **${n}**`).join(' · ')),
    heading('当前配置'), factLines(overview.routing),
    heading('Worker 设置'),
    row([[1, field('Worker Runtime', runtimeSelect)]]),
    ...controls,
    {
      tag: 'form', name: 'worker_settings',
      elements: [
        row([[2, field('Worker 模型', modelSelect)], [1, field('Worker 推理档位', effortSelect)]]),
        row([[2, field('Worker 备选 Runtime', fallbackSelect)], [1, field('并发 worker 数', slotsSelect)]]),
        row([[1, field('跟进预留槽位', reservedSelect)], [1, field('按任务指定模型', taskChoiceSelect)]]),
        ...notes.map(note),
        ...(controls.length ? [note('翻页会重置未提交的表单选项，请先翻页再选择。')] : []),
        row([[1, [{
          tag: 'button', name: 'apply', text: plain('应用'), type: 'primary', width: 'fill', form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: value('apply') }],
        }]], [1, [{
          tag: 'button', name: 'cancel', text: plain('取消'), type: 'default', width: 'fill',
          behaviors: [{ type: 'callback', value: { [WORKER_CARD]: 'cancel' } }],
        }]], [2, []]]),
      ],
    },
    note('Worker 设置用于新任务，以及无法续接原会话的复开任务；槽位调整对排队任务立即生效，不中断运行中的任务。'),
    note('/tasks 查看任务 · /worker 修改设置'),
  ];

  return commandCard({
    title: 'Worker 设置', template: overview.warning ? TONE.attention : TONE.neutral, elements, update: true,
  });
}

// A runtime chosen above the form, or a model page turned, on top of `base`:
// the latest draft the daemon recorded for this card, else the card's own.
export function nextWorkerDraft(interaction, base = null) {
  const { draft, page } = interaction.value ?? {};
  const from = base ?? draft;
  if (!from) return null;
  if (Number.isSafeInteger(page) && page >= 0) return { ...from, page };
  const option = interaction.option;
  if (![FOLLOW, ...WORKER_RUNTIMES].includes(option)) return null;
  const next = { ...from, runtime: option };
  delete next.page;
  return next;
}

// A submission, applied as the settings it changed. `runWorkers(name, value)`
// applies one worker setting (worker-settings-actions.mjs).
export async function applyWorkerCard({ interaction, snapshot, settings, tasks = null, runWorkers, latest = null }) {
  const { draft: drawn, seen } = interaction.value ?? {};
  const draft = latest ?? drawn;
  const form = interaction.form ?? {};
  if (!draft || seen !== JSON.stringify(workerCurrent(snapshot, settings))) return { stale: true, steps: [] };
  const steps = [];
  const step = (name, outcome) => {
    const ok = outcome.ok !== false;
    steps.push({ label: name, ok, text: String(outcome.text ?? '').split('\n')[0] });
    return ok;
  };
  const configured = settings.configuredRuntime() ?? FOLLOW;
  const chosen = draft.runtime ?? configured;
  if (chosen !== FOLLOW && !isWorkerRuntime(chosen)) {
    return { stale: false, steps: [{ label: 'worker Runtime', ok: false, text: `未知的 Worker Runtime：${chosen}` }], skipped: [] };
  }
  const target = chosen === FOLLOW ? snapshot.runtime ?? '' : chosen;
  const drawnRuntime = drawn?.runtime ?? configured;
  const drawnTarget = drawnRuntime === FOLLOW ? snapshot.runtime ?? '' : drawnRuntime;
  const workerForm = drawnTarget === target;
  const skipped = [];
  const chose = (...names) => names.some((name) => typeof form[name] === 'string' && form[name] !== DEFAULT);

  let runtimeReady = true;
  if (chosen !== configured) {
    runtimeReady = step('worker Runtime', await runWorkers('runtime', chosen === FOLLOW ? 'router' : chosen));
  }
  if (runtimeReady && !workerForm && chose('worker_model', 'worker_effort')) skipped.push('worker');
  if (runtimeReady && workerForm && settings.preferred() === target && isWorkerRuntime(target)) {
    const own = settings.own(target);
    const model = typeof form.worker_model === 'string' ? form.worker_model : null;
    if (model && model !== (own.model || DEFAULT)) step('worker 模型', await runWorkers('model', model));
    const effort = typeof form.worker_effort === 'string' ? form.worker_effort : null;
    if (effort && effort !== (own.effort || DEFAULT)) step('worker 推理档位', await runWorkers('effort', effort));
  }
  const fallback = typeof form.worker_fallback === 'string' ? form.worker_fallback : null;
  if (fallback && fallback !== (settings.fallbackValue() || DEFAULT)) step('worker 备选 Runtime', await runWorkers('fallback', fallback));

  const slotsValue = typeof form.worker_slots === 'string' ? form.worker_slots : null;
  const reservedValue = typeof form.worker_reserved === 'string' ? form.worker_reserved : null;
  const overrides = settings.slotOverrides();
  const slotsNow = overrides.slots === null ? DEFAULT : String(overrides.slots);
  const reservedNow = overrides.reservedSlots === null ? DEFAULT : String(overrides.reservedSlots);
  if ((slotsValue !== null && slotsValue !== slotsNow) || (reservedValue !== null && reservedValue !== reservedNow)) {
    step('worker 槽位', await runWorkers('limits', {
      slots: slotsValue ?? slotsNow,
      reservedSlots: reservedValue ?? reservedNow,
    }));
  }
  const taskChoice = typeof form.worker_task_choice === 'string' ? form.worker_task_choice : null;
  const taskChoiceNow = (settings.taskChoiceValue?.() ?? '') || DEFAULT;
  if (taskChoice && taskChoice !== taskChoiceNow) {
    step('按任务指定模型', await runWorkers('taskChoice', taskChoice));
  }
  return { stale: false, steps, skipped };
}

// The card once answered: what each step did, and what is set now.
export function settledWorkerCard({ stale = false, cancelled = false, steps = [], skipped = [], snapshot, settings, tasks = null }) {
  const failed = steps.filter((entry) => !entry.ok).length;
  const [title, template] = cancelled ? ['已取消，设置没有修改', TONE.stopped] : stale ? ['设置已在别处修改，没有应用', TONE.attention]
    : steps.length === 0 ? ['设置没有改动', TONE.neutral] : failed === steps.length ? ['设置未应用', TONE.attention]
      : failed ? [`设置部分未应用（${failed} 项）`, TONE.attention] : ['设置已应用', TONE.done];
  const elements = [];
  if (steps.length) {
    elements.push(markdown(steps.map((entry) => `${entry.ok ? '✅' : '❌'} **${entry.label}**　${md(entry.text)}`).join('\n')));
  }
  if (stale) elements.push(note('卡片发出后 Worker 设置被其他命令改过：请重新发送 /worker，在最新的设置上修改'));
  if (skipped.length) {
    elements.push(note('提交时卡片还没换成新 Runtime 的选项：worker 的模型和推理档位没有改，需要时再发 /worker 修改'));
  }
  if (tasks) {
    const overview = workerOverview({ snapshot, settings, tasks });
    elements.push(factStrip(overview.counts.slice(0, 2)), factLines(overview.routing));
  }
  elements.push(note('/worker 再次修改'));
  return commandCard({ title, template, elements, update: true });
}
