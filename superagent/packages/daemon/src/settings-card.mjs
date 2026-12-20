// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Lark cards for what the agent runs on. /runtime with no argument answers
// with one card that sets the router's and the workers' runtime, model and
// reasoning effort together, instead of six commands; /status answers with a
// card of the same facts and what the agent is doing. Elsewhere both stay text.
//
// The settings card works in two steps, because a Lark form says nothing until
// it is submitted. A runtime is chosen above the form: the choice comes back
// at once, and the card is redrawn with the models and efforts of that runtime.
// The models and efforts are chosen in the form and submitted together. A
// submission is applied as the commands it stands for, in order (/runtime,
// /model, /effort, then worker settings), so it goes through
// their checks and says what they say. Only what changed is applied, and
// nothing is when the settings changed since the card was drawn.
//
// The router's part follows /runtime (whoever may use it in the direct chat);
// the workers' part is available to the owner only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TONE, factLines, factStrip, heading, markdown, md, note, plain } from './command-cards.mjs';
import { RUNTIME_IDS, compatibleModelEffort, currentModelEntry, getRuntimeDefinition, isRuntimeDefaultModel, modelIdPattern, staticModelEntries } from './runtime-catalog.mjs';
import { isWorkerRuntime } from './worker-settings.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';

// The callback value key on this card's controls.
export const SETTINGS_CARD = 'superagent_settings';
// The runtime's default model (router), or the CLI's model or effort (workers).
const DEFAULT = 'default';
// The workers follow the router's runtime.
const FOLLOW = 'router';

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

// The router's model as the card may offer it: a runtime with no model chosen
// reports its canonical default (the manifest's runtime selector, e.g. "pi"),
// which is not an id to prepend to the list or to label an inherited option
// with, so it reads as "no model chosen" here.
function routerModelOf(snapshot) {
  const model = snapshot.model || '';
  return isRuntimeDefaultModel(snapshot.runtime, model) ? '' : model;
}

// What the "现在" table says for the router's model. The runtime's own default
// is a fact worth naming; the selector that stands for it is not.
function routerModelCell(snapshot) {
  const model = routerModelOf(snapshot);
  if (model) return model;
  return snapshot.resolvedModel ? `默认（${snapshot.resolvedModel}）` : '默认';
}

// What is set now. `worker` is null where there are no workers, or for
// someone other than the owner.
export function currentSettings(snapshot, settings) {
  const router = { runtime: snapshot.runtime ?? '', model: routerModelOf(snapshot), effort: snapshot.effort || '' };
  if (!settings) return { router, worker: null };
  const runtime = settings.preferred();
  const own = isWorkerRuntime(runtime) ? settings.own(runtime) : { model: '', effort: '' };
  return { router, worker: { runtime: settings.configuredRuntime() ?? FOLLOW, model: own.model || '', effort: own.effort || '' } };
}

// The models a runtime serves: the live catalogue for the router's runtime,
// else the runtime's own list. Each with the efforts it takes.
function modelsOf(runtime, snapshot) {
  if (snapshot.catalogs?.[runtime]?.length) return snapshot.catalogs[runtime];
  if (runtime === snapshot.runtime && snapshot.models?.length) {
    const pattern = modelIdPattern(runtime);
    return snapshot.models.filter((entry) => pattern.test(entry.id));
  }
  if (runtime === 'pi') {
    // Pi's configured providers are available before any worker is started.
    const configured = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
    const directory = configured.replace(/^~(?=\/|$)/, os.homedir());
    try {
      const data = JSON.parse(fs.readFileSync(path.join(directory, 'models.json'), 'utf8'));
      return Object.entries(data.providers ?? {}).flatMap(([provider, config]) =>
        (Array.isArray(config.models) ? config.models : []).filter((model) => typeof model.id === 'string' && model.id).map((model) => ({
          id: `${provider}/${model.id}`, efforts: model.reasoning ? getRuntimeDefinition('pi').efforts : ['off'],
        }))).filter(({ id }) => modelIdPattern('pi').test(id));
    } catch { return []; }
  }
  return staticModelEntries(runtime);
}

// The rows of the "now" table, as the commands report them.
function nowRows(snapshot, settings) {
  const rows = [{ who: 'router', runtime: snapshot.runtime ?? '—', model: routerModelCell(snapshot), effort: snapshot.effort || '—' }];
  if (settings) {
    const runtime = settings.preferred();
    const model = isWorkerRuntime(runtime) ? settings.modelFor(runtime) : { model: null, effort: null };
    rows.push({ who: 'worker', runtime: runtime ?? '—',
      model: model.model || 'CLI 默认', effort: model.effort || 'CLI 默认' });
  }
  return rows;
}

// A row of columns, side by side on a phone too: [weight, elements] each.
function row(columns) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: columns.map(([weight, elements]) => ({ tag: 'column', width: 'weighted', weight, vertical_align: 'center', vertical_spacing: '4px', elements })) };
}

const label = (text) => ({ tag: 'div', text: plain(text, NOTE) });
// A dropdown under its own label.
const field = (text, control) => [label(text), control];

function listedModel(models, saved) {
  if (!saved) return undefined;
  const exact = models.find(({ id }) => id === saved);
  if (exact) return exact;
  const matches = models.filter(({ resolvedModel }) => resolvedModel === saved);
  return matches.length === 1 ? matches[0] : undefined;
}

// A model dropdown's options, led by "no model chosen" (DEFAULT, labelled
// `unset`) when given one. Claude's own catalogue lists a model whose id is
// `default` as well: the same choice under the same value, so it is folded into
// that leading option instead of appearing twice. Prefer each model's display
// name when present, appending its id in parentheses only when another option
// shares the same display name.
function modelOptions(models, unset, selected, saved) {
  const visible = unset === null ? models : models.filter((entry) => entry.id !== DEFAULT);
  const nameCounts = new Map();
  for (const entry of visible) {
    const name = typeof entry.displayName === 'string' ? entry.displayName.trim().toLowerCase() : '';
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const labelOf = (entry) => {
    const name = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
    if (!name) return entry.id;
    if ((nameCounts.get(name.toLowerCase()) ?? 0) > 1 && name.toLowerCase() !== entry.id.toLowerCase()) {
      return `${name}（${entry.id}）`;
    }
    return name;
  };
  // A proven alias keeps the saved form value while displaying the catalogue entry.
  const options = visible.map((entry) => [entry === selected ? saved : entry.id, labelOf(entry)]);
  return unset === null ? options : [[DEFAULT, unset], ...options];
}

// Option labels count towards the shared card element limit. Bound both
// dropdowns, including on redraw, and leave space for long provider/model ids.
function pageModels(options, initial, side, draft, value, controls) {
  const unique = [...new Map(options.map(pair => [pair[0], pair])).values()];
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
  const page = Math.min(draft[side + 'Page'] ?? 0, pages.length - 1);
  const move = (label, delta) => ({
    tag: 'button', type: 'default', width: 'fill', text: plain(label),
    behaviors: [{ type: 'callback', value: value('runtime', { side, page: (page + delta + pages.length) % pages.length }) }],
  });
  controls.push(row([[2, [label((side === 'router' ? 'Router' : 'Worker') + ' 模型 ' + (page + 1) + '/' + pages.length)]],
    [1, [move('上一页', -1)]], [1, [move('下一页', 1)]]]));
  return [...pinned, ...pages[page]];
}

// What a dropdown may offer: the runtimes this machine can start, plus the ones
// already chosen. A runtime in use stays listed even when the probe no longer finds
// it, because the card has to be able to name where the agent actually runs.
function offeredRuntimes(ids, availability, keep = []) {
  if (!availability) return ids;
  return ids.filter((id) => availability[id]?.available !== false || keep.includes(id));
}

// What runs now, side by side: the runtime in bold, its model and effort under it.
const WHO = { router: 'Router', worker: 'Worker' };
const nowStrip = (snapshot, settings) => factStrip(nowRows(snapshot, settings)
  .map(({ who, runtime, model, effort }) => [WHO[who], runtime, effort === '—' ? model : `${model} · ${effort}`]));
// The same in one line of small print, above a form whose dropdowns say it again.
const nowNote = (snapshot, settings) => note(`当前　${nowRows(snapshot, settings)
  .map(({ who, runtime, model, effort }) => `${WHO[who]} ${[runtime, model, ...(effort === '—' ? [] : [effort])].join(' · ')}`).join('　')}`);

// The settings card. `draft` holds the runtimes chosen above the form; `seen`,
// what was set when the card was first drawn (a submission refuses to apply
// over a change made since). `saved(runtime)` is the model and effort the
// router last had on a runtime: what it takes again when switched back there.
export function settingsCard({ snapshot, settings = null, draft = null, seen = null, saved = () => ({}), availability = null }) {
  const now = currentSettings(snapshot, settings);
  seen ??= JSON.stringify(now);
  draft ??= { router: now.router.runtime, worker: now.worker?.runtime ?? null };
  const value = (action, extra = {}) => ({ [SETTINGS_CARD]: action, draft, seen, ...extra });

  // The router's model and effort are shown as they will be: what it has on
  // its runtime, or on another what it last had there (else that runtime's
  // default model, and the model's own default effort). Only models offered by
  // the chosen runtime's catalogue are selectable.
  const sameRouter = draft.router === snapshot.runtime;
  const kept = sameRouter ? { model: routerModelOf(snapshot), effort: snapshot.effort || '' }
    : { model: saved(draft.router)?.model || '', effort: saved(draft.router)?.effort || '' };
  const routerModels = modelsOf(draft.router, snapshot);
  const routerSelection = listedModel(routerModels, kept.model);
  const routerModel = kept.model || DEFAULT;
  const routerEntry = routerSelection ?? (!kept.model
    ? (sameRouter ? currentModelEntry(snapshot) : routerModels[0]) : undefined);
  const routerEfforts = kept.model && !routerSelection
    ? [] : routerEntry?.efforts ?? getRuntimeDefinition(draft.router)?.efforts ?? [];
  const routerEffort = routerEfforts.includes(kept.effort) ? kept.effort
    : compatibleModelEffort({ efforts: routerEfforts, defaultEffort: routerEntry?.defaultEffort }, kept.effort) ?? '';

  // Which runtimes the dropdowns offer (runtime-availability.mjs): an install
  // without codex or claude should not offer them as if choosing one could work.
  const keep = [snapshot.runtime, draft.router, draft.worker === FOLLOW ? null : draft.worker,
    settings?.configuredRuntime() ?? null].filter(Boolean);
  const routerIds = offeredRuntimes(RUNTIME_IDS, availability, keep);
  const workerIds = offeredRuntimes(WORKER_RUNTIMES, availability, keep);

  // Every dropdown sits under its own label: the two runtimes side by side
  // above the form, then a row each for the router's and the workers' model
  // and effort.
  const routerRuntime = select(routerIds.map((id) => [id, id]), draft.router,
    { name: 'router_runtime', behaviors: [{ type: 'callback', value: value('runtime', { side: 'router' }) }] });
  const controls = [];
  const page = (options, initial, side) => pageModels(options, initial, side, draft, value, controls);
  const routerModel_ = select(page(modelOptions(routerModels, kept.model ? null : 'Runtime 默认', routerSelection, kept.model), routerModel, 'router'), routerModel,
    { name: 'router_model', placeholder: plain('模型') });
  const routerEffort_ = select(routerEfforts.map((level) => [level, level]), routerEffort,
    { name: 'router_effort', placeholder: plain('推理档位'), ...(routerEfforts.length ? {} : { disabled: true }) });
  const runtimes = [[1, field('Router', routerRuntime)]];
  const rows = [row([[2, field('Router 模型', routerModel_)], [1, field('Router 推理档位', routerEffort_)]])];
  const notes = routerModels.length ? [] : [`${draft.router} 暂未读取到模型目录，可用 /model <名称> 设置`];
  if (routerModels.length && kept.model && !routerSelection) notes.push(`router 已保存的模型 ${kept.model} 无法匹配当前目录，可重新选择`);

  if (now.worker) {
    // The workers run on what they are set to, or on what the router will.
    const runtime = draft.worker === FOLLOW ? draft.router : draft.worker;
    const runs = isWorkerRuntime(runtime);
    const own = runs ? settings.own(runtime) : { model: '', effort: '' };
    const efforts = runs ? settings.efforts(runtime) : [];
    // Unset, a worker on the router's runtime takes the router's model and
    // effort (WorkerSettings.modelFor); elsewhere the CLI's own default.
    const workerModels = runs ? modelsOf(runtime, snapshot) : [];
    const workerSelection = listedModel(workerModels, own.model);
    const unset = (inherited) => (runtime === draft.router && inherited ? inherited : 'CLI 默认');
    runtimes.push([1, field('Worker', select(workerIds.map((id) => [draft.worker === FOLLOW && id === draft.router ? FOLLOW : id, id]), draft.worker,
      { name: 'worker_runtime', behaviors: [{ type: 'callback', value: value('runtime', { side: 'worker' }) }] }))]);
    rows.push(row([
      [2, field('Worker 模型', select(page(modelOptions(workerModels, unset(kept.model), workerSelection, own.model), own.model || DEFAULT, 'worker'), own.model || DEFAULT,
        { name: 'worker_model', placeholder: plain('模型'), ...(runs ? {} : { disabled: true }) }))],
      [1, field('Worker 推理档位', select([[DEFAULT, unset(routerEffort)], ...efforts.map((level) => [level, level])], own.effort || DEFAULT,
        { name: 'worker_effort', placeholder: plain('推理档位'), ...(runs && efforts.length ? {} : { disabled: true }) }))]]));
    if (!runs) notes.push(`worker 不能运行在 ${runtime} 上：请为 worker 另选一个 Runtime`);
    else if (!workerModels.length) notes.push(`${runtime} 未找到可选模型，请检查该 Runtime 的模型配置后重试`);
    else if (own.model && !workerSelection) notes.push(`worker 已保存的模型 ${own.model} 无法匹配当前目录，可重新选择`);
  }

  const elements = [
    heading('Runtime'),
    row(runtimes),
    heading('模型与推理档位'),
    ...controls,
    ...(controls.length ? [note('翻页会重置未提交的表单选项，请先翻页再选择。')] : []),
    {
      tag: 'form', name: 'settings',
      elements: [...rows, ...notes.map(note), row([[1, [{
        tag: 'button', name: 'apply', text: plain('应用'), type: 'primary', width: 'fill', form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: value('apply') }],
      }]], [1, [{
        tag: 'button', name: 'cancel', text: plain('取消'), type: 'default', width: 'fill',
        behaviors: [{ type: 'callback', value: { [SETTINGS_CARD]: 'cancel' } }],
      }]], [2, []]])],
    },
    nowNote(snapshot, settings),
    ...(now.worker ? [note('Worker 设置用于新任务，以及无法续接原会话的复开任务。')] : []),
  ];

  return {
    schema: '2.0', config: { update_multi: true },
    header: { template: TONE.neutral, title: plain('Runtime 与模型') },
    body: { elements },
  };
}

// The runtimes a runtime choice above the form asks for, on top of `base`: the
// latest the daemon recorded for this card, else what the card was drawn with.
// Null for a choice the card never offered.
export function nextDraft(interaction, settings, base = null) {
  const { draft, side } = interaction.value ?? {};
  const option = interaction.option;
  const valid = side === 'router' ? RUNTIME_IDS.includes(option) : side === 'worker' && settings ? [FOLLOW, ...WORKER_RUNTIMES].includes(option) : false;
  const from = base ?? draft;
  if (!from) return null;
  const page = interaction.value?.page;
  if (Number.isSafeInteger(page) && page >= 0 && (side === 'router' || (side === 'worker' && settings))) {
    return { ...from, [side + 'Page']: page };
  }
  if (!valid) return null;
  const next = { ...from, [side]: option };
  delete next[side + 'Page'];
  if (side === 'router' && next.worker === FOLLOW) delete next.workerPage;
  return next;
}

// A runtime chosen above the form: the card again, with that choice.
export function redrawn({ interaction, snapshot, settings, saved, availability = null, base = null }) {
  const draft = nextDraft(interaction, settings, base);
  if (!draft) return null;
  return settingsCard({ snapshot, settings, saved, seen: interaction.value.seen, availability, draft });
}

function firstLine(text) {
  return String(text ?? '').split('\n')[0];
}

// A submission, applied as the commands it stands for. `run(name, arg)` runs a
// router command, `runWorkers(name, value)` applies a worker setting.
//
// `latest` is the runtimes the user last chose above the form, as the daemon
// recorded them when the choice came in. The card is redrawn for a choice
// only after its models are read, and Lark shows a chosen option at once, so
// a form may be submitted while the card still has the runtimes it was drawn
// with. The runtimes chosen are applied; a model or effort from a form drawn
// for another runtime is not (the runtime's own default stands instead).
export async function applySettings({ interaction, snapshot, settings, run, runWorkers, latest = null }) {
  const { draft: drawn, seen } = interaction.value ?? {};
  const draft = latest ?? drawn;
  const workerRuntimeOf = (value) => (value?.worker === FOLLOW ? value?.router : value?.worker);
  const routerForm = drawn?.router === draft?.router;
  const workerForm = workerRuntimeOf(drawn) === workerRuntimeOf(draft);
  const form = interaction.form ?? {};
  if (!draft || seen !== JSON.stringify(currentSettings(snapshot, settings))) return { stale: true, steps: [] };
  const steps = [];
  const step = (label, outcome) => {
    const ok = outcome.ok !== false;
    steps.push({ label, ok, text: firstLine(outcome.text) });
    return ok;
  };

  const stays = draft.router === snapshot.runtime;
  const routerReady = stays || (RUNTIME_IDS.includes(draft.router) && step('router Runtime', await run('runtime', draft.router)));
  // The sides whose form was drawn for another runtime: their model and effort are left as is.
  const skipped = [];
  const chose = (...names) => names.some((name) => typeof form[name] === 'string' && form[name] !== DEFAULT);
  if (routerReady && !routerForm && chose('router_model', 'router_effort')) skipped.push('router');
  if (routerReady && routerForm) {
    const routerModel = typeof form.router_model === 'string' ? form.router_model : DEFAULT;
    if (routerModel !== DEFAULT && !(stays && routerModel === snapshot.model)) step('router 模型', await run('model', routerModel));
    const routerEffort = typeof form.router_effort === 'string' ? form.router_effort : DEFAULT;
    if (routerEffort !== DEFAULT && !(stays && routerEffort === snapshot.effort)) step('router 推理档位', await run('effort', routerEffort));
  }

  // A following worker's form was drawn for the requested router runtime.
  const followsRouter = draft.worker === FOLLOW;
  if (settings && (followsRouter ? routerReady : isWorkerRuntime(draft.worker))) {
    const workerReady = draft.worker === (settings.configuredRuntime() ?? FOLLOW)
      || step('worker Runtime', await runWorkers('runtime', draft.worker));
    const runtime = followsRouter ? draft.router : draft.worker;
    if (workerReady && !workerForm && chose('worker_model', 'worker_effort')) skipped.push('worker');
    if (workerReady && workerForm && settings.preferred() === runtime && isWorkerRuntime(runtime)) {
      const own = settings.own(runtime);
      const model = typeof form.worker_model === 'string' ? form.worker_model : null;
      if (model && model !== (own.model || DEFAULT)) step('worker 模型', await runWorkers('model', model));
      const effort = typeof form.worker_effort === 'string' ? form.worker_effort : null;
      if (effort && effort !== (own.effort || DEFAULT)) step('worker 推理档位', await runWorkers('effort', effort));
    }
  }
  return { stale: false, steps, skipped };
}

// The card once answered: what each step did, and what is set now.
export function settledCard({ stale = false, cancelled = false, steps = [], skipped = [], snapshot, settings = null }) {
  const failed = steps.filter((entry) => !entry.ok).length;
  const [title, template] = cancelled ? ['已取消，设置没有修改', TONE.stopped] : stale ? ['设置已在别处修改，没有应用', TONE.attention]
    : steps.length === 0 ? ['设置没有改动', TONE.neutral] : failed === steps.length ? ['设置未应用', TONE.attention]
      : failed ? [`设置部分未应用（${failed} 项）`, TONE.attention] : ['设置已应用', TONE.done];
  const elements = [];
  if (steps.length) {
    elements.push(markdown(steps.map((entry) => `${entry.ok ? '✅' : '❌'} **${entry.label}**　${md(entry.text)}`).join('\n')));
  }
  if (stale) elements.push(note('卡片发出后设置被其他命令改过：请重新发送 /runtime，在最新的设置上修改'));
  if (skipped.length) {
    elements.push(note(`提交时卡片还没换成新 Runtime 的选项：${skipped.join('、')} 的模型和推理档位没有改，需要时再发 /runtime 修改`));
  }
  elements.push(nowStrip(snapshot, settings), note('/runtime 再次修改'));
  return { schema: '2.0', config: { update_multi: true }, header: { template, title: plain(title) }, body: { elements } };
}

// The listen gate in /status, as label/value rows: `{ level }` for a group;
// for the owner's direct chat also `chats` ({ name, level, own }), `held` (lines
// held in the last 24 hours), `error` (a broken listen.json) and `blind` (the
// instances that report no bot identity, so an @mention of it is not seen),
// and `judge` ({ api, model, error }: the judge backend and its last error) or null.
const LISTEN_LABELS = { mention: '被找时', smart: '判断相关时', all: '每条消息' };
const listenLabel = (level) => LISTEN_LABELS[level] ?? level;

export function listenStatusRows(listen) {
  if (!listen) return [];
  if (!listen.chats) return [['本群叫醒它', listenLabel(listen.level)]];
  return [
    ['群里叫醒它', `${listenLabel(listen.level)}（默认）`],
    ...(listen.chats.length ? [['单独设置的群', listen.chats
      .map((chat) => `${chat.name} ${listenLabel(chat.level)}${chat.own ? '' : '（默认）'}`).join(' · ')]] : []),
    ['近 24 小时压下', `${listen.held} 条（只作上下文）`],
    ...(listen.error ? [['listen.json', `有错误，仍用上一份：${listen.error}`]] : []),
    ...(listen.judge ? [['判定后端', `${listen.judge.api} · ${listen.judge.model}`]] : []),
    ...(listen.judge?.error ? [['判定上次失败', listen.judge.error]] : []),
    ...(listen.blind.length ? [['看不到 @ 的实例', listen.blind.join('、')]] : []),
  ];
}

export function listenStatusText(listen) {
  return listenStatusRows(listen).map(([key, value]) => `${key}：${value}`).join('\n');
}

// /status as a card: what the agent is doing, what it runs on, its tasks, and
// what wakes it in groups.
export function statusCard({ headline, snapshot, settings = null, queued = 0, tasksLine = '', slots = null, listen = null }) {
  const working = /工作中|切换/.test(headline);
  const facts = queued > 0 ? [['排队消息', String(queued)]] : [];
  if (settings) {
    facts.push(['后台任务', tasksLine.replace(/^后台任务：/, '').replace(/（\/tasks 查看）$/, '') || '无'],
      ...(slots ? [['worker 槽位', `${slots.used}/${slots.of}（跟进预留 ${slots.reserved}/${slots.reservedOf}）`]] : []));
  }
  facts.push(...listenStatusRows(listen));
  return {
    schema: '2.0', config: { update_multi: true },
    header: { template: /未连接/.test(headline) ? TONE.failed : working ? TONE.neutral : TONE.done, title: plain(headline) },
    body: { elements: [
      nowStrip(snapshot, settings),
      ...(facts.length ? [factLines(facts)] : []),
      note(`私聊 /runtime 修改配置${settings ? ' · /tasks 查看任务' : ''}`),
    ] },
  };
}

// The workers' line /status adds to its text.
export function workerStatusLine(settings) {
  if (!settings) return '';
  const runtime = settings.preferred();
  if (!isWorkerRuntime(runtime)) return `worker：${runtime ?? '—'}（worker 不能运行在这里，新任务会被拒绝）`;
  const model = settings.modelFor(runtime);
  return `worker：${runtime} · 模型 ${model.model || 'CLI 默认'} · 推理档位 ${model.effort || 'CLI 默认'}`;
}
