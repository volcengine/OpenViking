// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Owner-only private-chat slash commands under `/ov`:
// - `/ov resources [path]` : browse viking://~/resources/ tree + Watch badges + in-progress / L0-L1 pending / recent failed items
// - `/ov watch ...`        : list/pause/resume/interval/trigger/delete Watches
// - `/ov tasks ...`        : list/show/cancel OpenViking background tasks

import { TONE, commandCard, factStrip, markdown, note } from './command-cards.mjs';
import { redactSensitive, safeError } from './logger.mjs';

const OWNER_P2P_ONLY = '仅限已绑定的 owner 在私聊中使用该命令。';
const DEFAULT_RESOURCES_URI = 'viking://~/resources';

const OV_USAGE = [
  '用法：',
  '- `/ov resources [子路径|viking://...]`：查看知识库目录树、Watch 标注、排队/处理中、L0/L1 未就绪与近期失败条目',
  '- `/ov watch [list|pause|resume|interval|trigger|delete ...]`：管理定时同步（Watch）',
  '- `/ov tasks [list|show|cancel ...]`：查看或取消 OpenViking 后台任务',
].join('\n');

const WATCH_USAGE = [
  '用法：',
  '- `/ov watch` 或 `/ov watch list`：查看所有定时同步（Watch）列表',
  '- `/ov watch pause <task_id|viking://...>`：暂停监控（保留原周期）',
  '- `/ov watch resume <task_id|viking://...>`：恢复监控',
  '- `/ov watch interval <task_id|viking://...> <分钟数>`：修改同步周期（1–43200）',
  '- `/ov watch trigger <task_id|viking://...>`：立即触发一次刷新',
  '- `/ov watch delete <task_id|viking://...>`：删除监控（不删除已入库知识）',
].join('\n');

const OV_TASKS_USAGE = [
  '用法：',
  '- `/ov tasks` 或 `/ov tasks list [status]`：查看 OpenViking 后台任务（可选状态：pending/running/completed/failed/cancelled）',
  '- `/ov tasks show <task_id>`：查看单个任务详情与执行事件',
  '- `/ov tasks cancel <task_id>`：取消运行中/排队中的后台任务',
].join('\n');

function isOwnerPrivate(event, connectors) {
  return event?.chatType === 'p2p' && event.senderType === 'user' && Boolean(connectors?.isOwner(event));
}

function targetSelector(token) {
  const value = String(token ?? '').trim();
  if (!value) return null;
  if (value.startsWith('viking://')) return { to_uri: value };
  return { task_id: value };
}

function normResourceUri(uri) {
  return String(uri ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/^viking:\/\/user\/[^/]+\//, 'viking://~/');
}

function sanitizeDisplayError(raw, maxLen = 80) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  return redactSensitive(
    text
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
      .replace(/\/(?:home|data\d*|Users|tmp|var|etc)\/[^\s"'<>]+/g, '[PATH]'),
  ).slice(0, maxLen);
}

function formatWatchLine(w) {
  const state = w.is_active ? '运行中' : '已暂停';
  const interval = w.watch_interval ? `${w.watch_interval}m` : '-';
  const lastStatus = w.last_status || '未执行';
  const lastExec = w.last_execution_time ? String(w.last_execution_time).slice(0, 19).replace('T', ' ') : '-';
  const err = w.last_error ? ` | 错误: ${sanitizeDisplayError(w.last_error, 80)}` : '';
  return `- \`${w.task_id}\` [${state}] 每 ${interval} | ${w.to_uri || '-'} | 上次: ${lastStatus} (${lastExec})${err}`;
}

export async function executeOVCommand(parsed, ctx = {}) {
  if (!isOwnerPrivate(ctx.event, ctx.connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ctx.ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /ov。' };
  }

  const rawArg = String(parsed?.arg ?? '').trim();
  if (!rawArg) {
    return {
      ok: true,
      text: `OpenViking 知识库与任务管理：\n${OV_USAGE}`,
      card: commandCard({
        title: 'OpenViking (/ov)',
        template: TONE.neutral,
        elements: [markdown(OV_USAGE)],
      }),
    };
  }

  const spaceIdx = rawArg.search(/\s/);
  const sub = (spaceIdx === -1 ? rawArg : rawArg.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : rawArg.slice(spaceIdx).trim();

  if (sub === 'help' || sub === '?') {
    return { ok: true, text: `OpenViking 知识库与任务管理：\n${OV_USAGE}` };
  }
  if (sub === 'resources' || sub === 'resource' || sub === 'res' || sub === 'tree' || sub === 'ls') {
    return executeOVResourcesCommand({ name: 'ov', arg: rest }, ctx);
  }
  if (sub === 'watch' || sub === 'watches') {
    return executeWatchCommand({ name: 'ov', arg: rest }, ctx);
  }
  if (sub === 'tasks' || sub === 'task') {
    return executeOVTasksCommand({ name: 'ov', arg: rest }, ctx);
  }

  return { ok: false, text: `未知的 /ov 子命令：${sub}\n${OV_USAGE}` };
}

export async function executeOVResourcesCommand(parsed, { event, connectors, ovTools } = {}) {
  if (!isOwnerPrivate(event, connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /ov resources。' };
  }

  const rawTarget = String(parsed?.arg ?? '').trim();
  let targetUri = DEFAULT_RESOURCES_URI;
  if (rawTarget) {
    targetUri = rawTarget.startsWith('viking://')
      ? rawTarget
      : `${DEFAULT_RESOURCES_URI}/${rawTarget.replace(/^\/+/, '')}`;
  }

  try {
    const [treeRes, watchesRes, tasksRes] = await Promise.all([
      ovTools.tree({ uri: targetUri, level_limit: 4, node_limit: 200, include_abstract: true, include_overview: false })
        .catch((err) => {
          if (err?.code === 'openviking_not_found' || err?.httpStatus === 404) {
            return { data: { uri: targetUri, entries: [], has_more: false } };
          }
          throw err;
        }),
      ovTools.listWatches({ active_only: false }).catch(() => ({ data: { tasks: [] } })),
      ovTools.listTasks({ limit: 50 }).catch(() => ({ data: { tasks: [] } })),
    ]);

    const entries = Array.isArray(treeRes?.data?.entries) ? treeRes.data.entries : [];
    const watches = Array.isArray(watchesRes?.data?.tasks) ? watchesRes.data.tasks : [];
    const tasks = Array.isArray(tasksRes?.data?.tasks) ? tasksRes.data.tasks : [];

    const watchByUri = new Map();
    for (const w of watches) {
      const key = normResourceUri(w?.to_uri);
      if (key) watchByUri.set(key, w);
    }

    const baseNorm = normResourceUri(targetUri);
    const dotAbstractParents = new Set();
    const visibleEntries = [];
    for (const entry of entries) {
      const uri = String(entry?.uri ?? '').trim();
      if (!uri) continue;
      const norm = normResourceUri(uri);
      if (norm === baseNorm) continue;
      const leaf = norm.split('/').filter(Boolean).pop() ?? '';
      if (leaf === '.abstract.md' || leaf === '.overview.md') {
        const parentNorm = norm.slice(0, norm.lastIndexOf('/'));
        if (parentNorm) dotAbstractParents.add(parentNorm);
        continue;
      }
      if (leaf.startsWith('.')) continue;
      visibleEntries.push({ ...entry, _norm: norm, _leaf: leaf });
    }

    const activeTasks = tasks.filter((t) => ['pending', 'running', 'cancelling'].includes(String(t?.status ?? '').toLowerCase()));
    const failedTasks = tasks.filter((t) => String(t?.status ?? '').toLowerCase() === 'failed').slice(0, 5);
    const activeTargetUris = new Set(
      activeTasks.flatMap((t) => [t?.resource_id, t?.result?.root_uri]).map(normResourceUri).filter(Boolean),
    );

    // Format indented tree lines (cap at 60 lines to keep chat readable)
    const treeLines = [];
    const notReadyItems = [];
    const sorted = [...visibleEntries].sort((a, b) => a._norm.localeCompare(b._norm));
    for (const entry of sorted) {
      const rel = entry._norm.startsWith(`${baseNorm}/`) ? entry._norm.slice(baseNorm.length + 1) : entry._leaf;
      const depth = Math.max(0, rel.split('/').length - 1);
      const indent = '  '.repeat(depth);
      const isDir = Boolean(entry.isDir ?? entry.is_dir);
      const watch = watchByUri.get(entry._norm);
      const watchBadge = watch
        ? ` [Watch: ${watch.is_active ? '运行中' : '已暂停'} ${watch.watch_interval || '-'}m]`
        : '';
      const rawAbstract = String(entry.abstract ?? '').trim();
      const abstractReady = Boolean(rawAbstract) && !/^\[[^\]]*is\s+not\s+ready\]$/i.test(rawAbstract);
      const hasAbstract = abstractReady || dotAbstractParents.has(entry._norm);
      const isInProgress = activeTargetUris.has(entry._norm);
      const readyBadge = isInProgress ? ' [处理中]' : (isDir && !hasAbstract ? ' [L0/L1未就绪]' : '');
      if (isDir && !hasAbstract) {
        notReadyItems.push(entry._norm);
      }
      if (treeLines.length < 60) {
        treeLines.push(`${indent}- ${entry._leaf}${isDir ? '/' : ''}${watchBadge}${readyBadge}`);
      }
    }
    if (sorted.length > 60) {
      treeLines.push(`… 其余 ${sorted.length - 60} 项已省略（可传子路径缩小范围）`);
    }

    const sections = [];
    if (treeLines.length) {
      sections.push(`目录树（${targetUri}，共 ${sorted.length} 项）：\n${treeLines.join('\n')}`);
    } else {
      sections.push(`目录树（${targetUri}）：当前为空。`);
    }

    if (activeTasks.length) {
      const lines = activeTasks.slice(0, 8).map((t) =>
        `- \`${t.task_id}\` [${t.status}] ${t.task_type || 'task'} | ${t.resource_id || t.result?.root_uri || '-'}`,
      );
      sections.push(`正在排队/处理中（${activeTasks.length} 条）：\n${lines.join('\n')}`);
    } else {
      sections.push('正在排队/处理中：无');
    }

    if (notReadyItems.length) {
      const shown = notReadyItems.slice(0, 8).map((u) => `- ${u}`);
      sections.push(`L0/L1 未就绪（${notReadyItems.length} 项）：\n${shown.join('\n')}`);
    } else {
      sections.push('L0/L1 未就绪：无');
    }

    if (failedTasks.length) {
      const lines = failedTasks.map((t) => {
        const err = sanitizeDisplayError(t.error, 80);
        return `- \`${t.task_id}\` [failed] ${t.resource_id || t.task_type || '-'}${err ? ` | ${err}` : ''}`;
      });
      sections.push(`近期失败（${failedTasks.length} 条）：\n${lines.join('\n')}`);
    } else {
      sections.push('近期失败：无');
    }

    const activeWatchCount = watches.filter((w) => w.is_active).length;
    const text = sections.join('\n\n');
    return {
      ok: true,
      text,
      card: commandCard({
        title: 'OpenViking 知识库资源',
        template: failedTasks.length ? TONE.attention : TONE.neutral,
        elements: [
          factStrip([
            ['资源条目', String(sorted.length)],
            ['活跃 Watch', String(activeWatchCount)],
            ['处理中任务', String(activeTasks.length)],
            ['近期失败', String(failedTasks.length)],
          ]),
          markdown(text),
          note('管理定时同步：/ov watch ｜ 查任务详情：/ov tasks show <task_id>'),
        ],
      }),
    };
  } catch (error) {
    return { ok: false, text: `/ov resources 执行失败：${safeError(error)}` };
  }
}

export async function executeWatchCommand(parsed, { event, connectors, ovTools } = {}) {
  if (!isOwnerPrivate(event, connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /ov watch。' };
  }

  const arg = String(parsed?.arg ?? '').trim();
  const parts = arg ? arg.split(/\s+/) : [];
  const sub = (parts[0] || 'list').toLowerCase();

  try {
    if (sub === 'list' || sub === 'ls') {
      const health = await ovTools.checkWatchHealth().catch(() => ({ autoPaused: [] }));
      const { data } = await ovTools.listWatches({ active_only: false });
      const tasks = data.tasks ?? [];
      if (!tasks.length) {
        return {
          ok: true,
          text: '当前没有配置任何 OpenViking 定时同步（Watch）。',
          card: commandCard({
            title: 'OpenViking Watch',
            template: TONE.neutral,
            elements: [factStrip([['监控数', '0']]), markdown('当前没有定时同步任务。\n\n' + WATCH_USAGE)],
          }),
        };
      }
      const activeCount = tasks.filter((t) => t.is_active).length;
      const lines = tasks.map(formatWatchLine);
      const autoPauseNote = health.autoPaused?.length
        ? `\n\n已自动暂停连续失败达到上限的监控：${health.autoPaused.map((x) => x.task_id).join(', ')}`
        : '';
      const text = `OpenViking 定时同步（共 ${tasks.length} 个，运行中 ${activeCount} 个）：\n${lines.join('\n')}${autoPauseNote}`;
      return {
        ok: true,
        text,
        card: commandCard({
          title: 'OpenViking Watch',
          template: health.autoPaused?.length ? TONE.attention : TONE.neutral,
          elements: [
            factStrip([['总数', String(tasks.length)], ['运行中', String(activeCount)]]),
            markdown(lines.join('\n') + autoPauseNote),
            note('删除监控不会删除已入库的知识内容'),
          ],
        }),
      };
    }

    if (sub === 'pause' || sub === 'resume') {
      const sel = targetSelector(parts[1]);
      if (!sel) return { ok: false, text: `缺少目标 task_id 或 viking:// 路径。\n${WATCH_USAGE}` };
      const is_active = sub === 'resume';
      const res = await ovTools.updateWatch({ ...sel, is_active });
      const w = res.data;
      const label = is_active ? '已恢复' : '已暂停';
      return {
        ok: true,
        text: `${label} Watch \`${w?.task_id ?? parts[1]}\`（目标：${w?.to_uri ?? '-'}，周期：${w?.watch_interval ?? '-'} 分钟）。`,
      };
    }

    if (sub === 'interval') {
      const sel = targetSelector(parts[1]);
      const minutes = Number(parts[2]);
      if (!sel || !Number.isFinite(minutes) || minutes <= 0) {
        return { ok: false, text: `用法：/ov watch interval <task_id|viking://...> <分钟数>\n${WATCH_USAGE}` };
      }
      const res = await ovTools.updateWatch({ ...sel, watch_interval: minutes });
      const w = res.data;
      return {
        ok: true,
        text: `已更新 Watch \`${w?.task_id ?? parts[1]}\` 同步周期为 ${w?.watch_interval ?? minutes} 分钟。`,
      };
    }

    if (sub === 'trigger' || sub === 'run') {
      const sel = targetSelector(parts[1]);
      if (!sel) return { ok: false, text: `缺少目标 task_id 或 viking:// 路径。\n${WATCH_USAGE}` };
      const res = await ovTools.triggerWatch(sel);
      return {
        ok: true,
        text: `已触发 Watch \`${res.data?.task_id ?? parts[1]}\` 立即刷新（目标：${res.data?.to_uri ?? '-'}）。`,
      };
    }

    if (sub === 'delete' || sub === 'rm' || sub === 'remove') {
      const sel = targetSelector(parts[1]);
      if (!sel) return { ok: false, text: `缺少目标 task_id 或 viking:// 路径。\n${WATCH_USAGE}` };
      const res = await ovTools.deleteWatch(sel);
      return {
        ok: true,
        text: `已删除 Watch \`${res.data?.task_id ?? parts[1]}\`（已入库的知识文件保留，不受影响）。`,
      };
    }

    return { ok: false, text: `未知的 /ov watch 子命令：${sub}\n${WATCH_USAGE}` };
  } catch (error) {
    return { ok: false, text: `/ov watch 执行失败：${safeError(error)}` };
  }
}

export async function executeOVTasksCommand(parsed, { event, connectors, ovTools } = {}) {
  if (!isOwnerPrivate(event, connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /ov tasks。' };
  }

  const arg = String(parsed?.arg ?? '').trim();
  const parts = arg ? arg.split(/\s+/) : [];
  const sub = (parts[0] || 'list').toLowerCase();

  try {
    if (sub === 'list' || sub === 'ls' || ['pending', 'running', 'cancelling', 'completed', 'failed', 'cancelled'].includes(sub)) {
      const status = ['list', 'ls'].includes(sub) ? (parts[1] || undefined) : sub;
      const { data } = await ovTools.listTasks({ status, limit: 20 });
      const tasks = data.tasks ?? [];
      if (!tasks.length) {
        return {
          ok: true,
          text: status ? `没有状态为 ${status} 的 OpenViking 后台任务。` : '当前没有 OpenViking 后台任务记录。',
        };
      }
      const lines = tasks.map((t) => {
        const err = t.error ? ` | 错误: ${sanitizeDisplayError(t.error, 80)}` : '';
        return `- \`${t.task_id}\` [${t.status}] ${t.task_type || 'task'} | ${t.resource_id || t.result?.root_uri || '-'}${err}`;
      });
      return {
        ok: true,
        text: `OpenViking 后台任务（${tasks.length} 条${status ? `，状态=${status}` : ''}）：\n${lines.join('\n')}`,
        card: commandCard({
          title: 'OpenViking 后台任务',
          template: TONE.neutral,
          elements: [
            factStrip([['数量', String(tasks.length)], ['筛选', status || '全部']]),
            markdown(lines.join('\n')),
            note('取消任务：/ov tasks cancel <task_id>'),
          ],
        }),
      };
    }

    if (sub === 'show' || sub === 'status' || sub === 'get') {
      const id = parts[1];
      if (!id) return { ok: false, text: `缺少 task_id。\n${OV_TASKS_USAGE}` };
      const res = await ovTools.taskStatus({ task_id: id, include_events: true });
      return { ok: true, text: res.text };
    }

    if (sub === 'cancel' || sub === 'stop') {
      const id = parts[1];
      if (!id) return { ok: false, text: `缺少 task_id。\n${OV_TASKS_USAGE}` };
      const res = await ovTools.cancelTask({ task_id: id });
      return { ok: true, text: `已请求取消 OpenViking 后台任务 \`${id}\`（当前状态：${res.data.status}）。` };
    }

    return { ok: false, text: `未知的 /ov tasks 子命令：${sub}\n${OV_TASKS_USAGE}` };
  } catch (error) {
    return { ok: false, text: `/ov tasks 执行失败：${safeError(error)}` };
  }
}
