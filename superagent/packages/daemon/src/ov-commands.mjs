// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Owner-only private-chat slash commands for OpenViking Watch management
// (`/watch`) and background task observability/cancellation (`/ov-tasks`).

import { TONE, commandCard, factStrip, markdown, note } from './command-cards.mjs';
import { safeError } from './logger.mjs';

const OWNER_P2P_ONLY = '仅限已绑定的 owner 在私聊中使用该命令。';
const WATCH_USAGE = [
  '用法：',
  '- `/watch` 或 `/watch list`：查看所有定时同步（Watch）列表',
  '- `/watch pause <task_id|viking://...>`：暂停监控（保留原周期）',
  '- `/watch resume <task_id|viking://...>`：恢复监控',
  '- `/watch interval <task_id|viking://...> <分钟数>`：修改同步周期（1–43200）',
  '- `/watch trigger <task_id|viking://...>`：立即触发一次刷新',
  '- `/watch delete <task_id|viking://...>`：删除监控（不删除已入库知识）',
].join('\n');

const OV_TASKS_USAGE = [
  '用法：',
  '- `/ov-tasks` 或 `/ov-tasks list [status]`：查看 OpenViking 后台任务（可选状态：pending/running/completed/failed/cancelled）',
  '- `/ov-tasks show <task_id>`：查看单个任务详情',
  '- `/ov-tasks cancel <task_id>`：取消运行中/排队中的后台任务',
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

function formatWatchLine(w) {
  const state = w.is_active ? '运行中' : '已暂停';
  const interval = w.watch_interval ? `${w.watch_interval}m` : '-';
  const lastStatus = w.last_status || '未执行';
  const lastExec = w.last_execution_time ? String(w.last_execution_time).slice(0, 19).replace('T', ' ') : '-';
  const err = w.last_error ? ` | 错误: ${String(w.last_error).slice(0, 80)}` : '';
  return `- \`${w.task_id}\` [${state}] 每 ${interval} | ${w.to_uri || '-'} | 上次: ${lastStatus} (${lastExec})${err}`;
}

export async function executeWatchCommand(parsed, { event, connectors, ovTools } = {}) {
  if (!isOwnerPrivate(event, connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /watch。' };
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
        return { ok: false, text: `用法：/watch interval <task_id|viking://...> <分钟数>\n${WATCH_USAGE}` };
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

    return { ok: false, text: `未知的 /watch 子命令：${sub}\n${WATCH_USAGE}` };
  } catch (error) {
    return { ok: false, text: `/watch 执行失败：${safeError(error)}` };
  }
}

export async function executeOVTasksCommand(parsed, { event, connectors, ovTools } = {}) {
  if (!isOwnerPrivate(event, connectors)) {
    return { ok: false, text: OWNER_P2P_ONLY };
  }
  if (!ovTools) {
    return { ok: false, text: '当前实例未配置 OpenViking，不支持 /ov-tasks。' };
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
        const err = t.error ? ` | 错误: ${String(t.error).slice(0, 80)}` : '';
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
            note('取消任务：/ov-tasks cancel <task_id>'),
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

    return { ok: false, text: `未知的 /ov-tasks 子命令：${sub}\n${OV_TASKS_USAGE}` };
  } catch (error) {
    return { ok: false, text: `/ov-tasks 执行失败：${safeError(error)}` };
  }
}
