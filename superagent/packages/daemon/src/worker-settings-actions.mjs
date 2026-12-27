// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Worker settings applied by the owner's /worker card.
import { matchPrefix } from './commands.mjs';
import { isCompactTools } from './actions/tools.mjs';
import { RUNTIME_ALIASES, modelIdProblem, parseRuntimeModelSelector, staticModelEntries } from './runtime-catalog.mjs';
import { isWorkerRuntime, MAX_WORKER_SLOTS } from './worker-settings.mjs';
import { WORKER_RUNTIMES } from './worker-executor.mjs';

const SCOPE = '只影响之后新建的任务，以及复开时原会话已续不上的任务；进行中的任务和复开后能续上原会话的任务留在原 Runtime，只有原 Runtime 额度用尽或持续失败时才交接到其他 Runtime。';
const FOLLOW = new Set(['router', 'follow', 'default', '跟随']);
const SOURCE = { set: '单独设置', router: '跟随 router', default: 'CLI 默认' };

function liveElsewhere(tasks, runtime) {
  return (tasks?.overview({ recent: 0 }).live ?? []).filter((task) => task.runtime !== runtime).length;
}

function runtimeNamed(arg) {
  const matches = matchPrefix(String(arg).toLowerCase(), Object.keys(RUNTIME_ALIASES));
  const targets = [...new Set(matches.map((alias) => RUNTIME_ALIASES[alias]))];
  if (targets.length !== 1) return { error: `未知或有歧义的 Runtime：${arg}\nworker 可用：${WORKER_RUNTIMES.join('、')}` };
  if (!isWorkerRuntime(targets[0])) return { error: `worker 不能运行在 ${targets[0]} 上，可用：${WORKER_RUNTIMES.join('、')}` };
  return { runtime: targets[0] };
}

// The models a runtime is known to serve: the router's live catalogue when
// workers run on the router's runtime, else the runtime's static names.
async function knownModels(runtime, router) {
  if (router && router.runtime === runtime) {
    try {
      const snapshot = await router.snapshot({ catalog: 'refresh' });
      if (snapshot.runtime === runtime) return { live: true, ids: [...new Set((snapshot.models ?? []).flatMap((entry) => [entry.id, entry.resolvedModel].filter(Boolean)))] };
    } catch { /* offline: no catalogue */ }
  }
  return { live: false, ids: staticModelEntries(runtime).map((entry) => entry.id) };
}

async function modelCommand(settings, tasks, router, arg) {
  const selector = parseRuntimeModelSelector(arg);
  const runtime = selector.qualified ? selector.runtime : settings.preferred();
  if (!isWorkerRuntime(runtime)) return { ok: false, text: `worker 不能运行在 ${runtime} 上，请在 /worker 卡片中选择 Worker 的 Runtime` };
  const known = await knownModels(runtime, router);
  const name = selector.qualified ? selector.model : selector.raw;
  if (FOLLOW.has(name.toLowerCase())) {
    settings.setModel(runtime, '');
    const now = settings.modelFor(runtime);
    return { ok: true, text: `worker 在 ${runtime} 上的模型已恢复默认：${now.model || 'CLI 默认'}（${SOURCE[now.modelSource]}）。${SCOPE}` };
  }
  const problem = modelIdProblem(name, runtime);
  if (problem) return { ok: false, text: problem === 'length' ? `模型名太长：${name.length} 个字符` : `无效的模型名：${name}` };
  let model = name;
  if (known.ids.length) {
    const matches = matchPrefix(name, known.ids);
    if (matches.length > 1) return { ok: false, text: `模型名有歧义：${matches.join('、')}` };
    if (matches.length === 1) model = matches[0];
    else if (known.live) return { ok: false, text: `未找到模型：${name}\n可选：${known.ids.join('、')}` };
  }
  settings.setModel(runtime, model);
  const effort = settings.own(runtime).effort;
  return { ok: true, text: `worker 在 ${runtime} 上的模型已设为 ${model}${effort ? `（推理档位 ${effort}）` : ''}。${SCOPE}`
    + (liveElsewhere(tasks, null) ? `\n进行中的任务保持原模型。` : '') };
}

function effortCommand(settings, arg) {
  const runtime = settings.preferred();
  if (!isWorkerRuntime(runtime)) return { ok: false, text: `worker 不能运行在 ${runtime} 上，请在 /worker 卡片中选择 Worker 的 Runtime` };
  const levels = settings.efforts(runtime);
  if (FOLLOW.has(arg.toLowerCase())) {
    settings.setEffort(runtime, '');
    const now = settings.modelFor(runtime);
    return { ok: true, text: `worker 在 ${runtime} 上的推理档位已恢复默认：${now.effort || 'CLI 默认'}（${SOURCE[now.effortSource]}）。${SCOPE}` };
  }
  const matches = matchPrefix(arg.toLowerCase(), levels);
  if (matches.length !== 1) return { ok: false, text: `${matches.length ? '档位有歧义' : '不支持的档位'}：${arg}\n可选：${levels.join('、')}` };
  settings.setEffort(runtime, matches[0]);
  return { ok: true, text: `worker 在 ${runtime} 上的推理档位已设为 ${matches[0]}。${SCOPE}` };
}

function runtimeCommand(settings, tasks, arg) {
  if (FOLLOW.has(arg.toLowerCase())) {
    settings.setRuntime(null);
    const now = settings.preferred();
    return { ok: true, text: `worker 改为跟随 router，当前是 ${now}${isWorkerRuntime(now) ? '' : `（worker 不能运行在 ${now} 上，新任务会被拒绝）`}。${SCOPE}` };
  }
  const named = runtimeNamed(arg);
  if (named.error) return { ok: false, text: named.error };
  const { runtime } = named;
  const wasOut = settings.unavailable(runtime);
  settings.setRuntime(runtime);
  const model = settings.modelFor(runtime);
  const elsewhere = liveElsewhere(tasks, runtime);
  return { ok: true, text: [
    `后台 worker 的 Runtime 已设为 ${runtime}（模型 ${model.model || 'CLI 默认'}${model.effort ? ` · 档位 ${model.effort}` : ''}）。`,
    '之后新建的任务在这里运行；复开的任务能续上原会话就留在原 Runtime，续不上时在这里接着做，并带上原 worker 的交接信息。',
    elsewhere ? `进行中的 ${elsewhere} 个任务继续在原 Runtime 上做完。` : '',
    wasOut ? `${runtime} 之前因额度用尽被暂停，现已恢复使用。` : '',
  ].filter(Boolean).join('\n') };
}

function fallbackCommand(settings, arg) {
  if (FOLLOW.has(arg.toLowerCase())) {
    settings.setFallback(null);
    const now = settings.fallback();
    return { ok: true, text: `worker 备选 Runtime 已恢复默认：${now ?? '未设置'}。` };
  }
  if (arg.toLowerCase() === 'off') {
    settings.setFallback('off');
    return { ok: true, text: 'worker 备选 Runtime 已关闭，首选 Runtime 暂停时不再自动切换。' };
  }
  const named = runtimeNamed(arg);
  if (named.error) return { ok: false, text: named.error };
  settings.setFallback(named.runtime);
  return { ok: true, text: `worker 备选 Runtime 已设为 ${named.runtime}。` };
}

function slotValue(value, kind) {
  if (value === undefined) return { ok: true, value: undefined };
  const text = String(value ?? '').trim().toLowerCase();
  if (FOLLOW.has(text)) return { ok: true, value: null };
  if (!/^\d+$/.test(text)) {
    return { ok: false, text: kind === 'slots' ? `槽位数要是 1 到 ${MAX_WORKER_SLOTS} 的整数` : `跟进预留要是 0 到 ${MAX_WORKER_SLOTS} 的整数` };
  }
  const number = Number.parseInt(text, 10);
  return { ok: true, value: number };
}

function limitsCommand(settings, tasks, value) {
  const slots = slotValue(value?.slots, 'slots');
  if (!slots.ok) return slots;
  const reserved = slotValue(value?.reservedSlots, 'reservedSlots');
  if (!reserved.ok) return reserved;
  const result = settings.setSlots(slots.value, reserved.value);
  if (!result.ok) return result;
  tasks?.pump?.();
  const limits = settings.limits({ slots: tasks?.slots, reservedSlots: tasks?.reservedSlots });
  const counts = [Number.isInteger(limits.slots) ? `常规 ${limits.slots}` : '', Number.isInteger(limits.reservedSlots) ? `跟进预留 ${limits.reservedSlots}` : ''].filter(Boolean).join('、');
  return { ok: true, text: `worker 槽位已更新${counts ? `为${counts}` : ''}。新排队的任务会立即按新槽位启动，正在运行的任务不受影响。` };
}

function taskChoiceCommand(settings, arg) {
  const lowered = arg.toLowerCase();
  const createTool = isCompactTools(settings?.config) ? 'task(action="create")' : 'task_create';
  if (FOLLOW.has(lowered)) {
    settings.setTaskChoice(null);
    const on = settings.taskChoice();
    return {
      ok: true,
      text: on
        ? `按任务指定模型已恢复默认（开，来自 config.json）。Core 立即生效；当前 Router 会话若已缓存旧工具定义，新会话、切换 Runtime 或重启后会看到 ${createTool} 的单任务参数。`
        : `按任务指定模型已恢复默认（关，来自 config.json）。后续 ${createTool} 传入的单任务 Runtime、模型或档位会立即被 Core 拒绝。`,
    };
  }
  if (['on', 'true', '开'].includes(lowered)) {
    settings.setTaskChoice(true);
    return {
      ok: true,
      text: `按任务指定模型已开启并持久化保存。Core 立即生效；当前 Router 会话若已缓存旧工具定义，新会话、切换 Runtime 或重启后会看到 ${createTool} 的单任务参数。`,
    };
  }
  if (['off', 'false', '关'].includes(lowered)) {
    settings.setTaskChoice(false);
    return {
      ok: true,
      text: `按任务指定模型已关闭并持久化保存。后续 ${createTool} 传入的单任务 Runtime、模型或档位会立即被 Core 拒绝。`,
    };
  }
  return { ok: false, text: `不支持的按任务指定模型选项：${arg}（可选：default、on、off）` };
}

export async function applyWorkerSetting(name, value, { settings, tasks, router = null }) {
  if (!settings) return { ok: false, text: '仅限 owner 在私聊的 /worker 卡片中修改 worker 设置。' };
  if (name === 'limits') {
    try {
      return limitsCommand(settings, tasks, value);
    } catch (error) {
      return { ok: false, text: `设置失败：${error.message}` };
    }
  }
  const arg = String(value ?? '').trim();
  if (!arg) return { ok: false, text: '请选择 worker 设置值。' };
  try {
    if (name === 'runtime') return runtimeCommand(settings, tasks, arg);
    if (name === 'model') return await modelCommand(settings, tasks, router, arg);
    if (name === 'effort') return effortCommand(settings, arg);
    if (name === 'fallback') return fallbackCommand(settings, arg);
    if (name === 'taskChoice') return taskChoiceCommand(settings, arg);
    return { ok: false, text: '不支持的 worker 设置。' };
  } catch (error) {
    return { ok: false, text: `设置失败：${error.message}` };
  }
}
