// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Owner-only private-chat slash command under `/ov`:
// - `/ov resources [path]` : browse viking://~/resources/ tree + tags + Watch badges + in-progress / L0-L1 pending / recent failed items

import { TONE, commandCard, factStrip, markdown, note } from './command-cards.mjs';
import { redactSensitive, safeError } from './logger.mjs';

const OWNER_P2P_ONLY = '仅限已绑定的 owner 在私聊中使用该命令。';
const DEFAULT_RESOURCES_URI = 'viking://~/resources';

const OV_USAGE = [
  '用法：',
  '- `/ov resources [子路径|viking://...]`：查看知识库目录树、标签、Watch 标注、排队/处理中、L0/L1 未就绪与近期失败条目',
].join('\n');

function isOwnerPrivate(event, connectors) {
  return event?.chatType === 'p2p' && event.senderType === 'user' && Boolean(connectors?.isOwner(event));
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
      .replace(/(?:https?|ssh|file):\/\/[^\s"'<>]+/gi, '[URL]')
      .replace(/\bgit@[^\s"'<>]+/gi, '[URL]')
      .replace(/\/(?:home|data\d*|Users|tmp|var|etc|opt|srv|root|mnt|app)\/[^\s"'<>]+/g, '[PATH]'),
  ).slice(0, maxLen);
}

function sanitizeResourceLabel(raw, maxLen = 120) {
  const text = String(raw ?? '').trim();
  if (!text) return '-';
  if (text.startsWith('viking://')) return text.slice(0, maxLen);
  return sanitizeDisplayError(text, maxLen) || '-';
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
      text: `OpenViking 知识库查看：\n${OV_USAGE}`,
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
    return { ok: true, text: `OpenViking 知识库查看：\n${OV_USAGE}` };
  }
  if (sub === 'resources' || sub === 'resource' || sub === 'res' || sub === 'tree' || sub === 'ls') {
    return executeOVResourcesCommand({ name: 'ov', arg: rest }, ctx);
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
      ovTools.tree({ uri: targetUri, level_limit: 4, node_limit: 200, include_abstract: true, include_overview: false, include_tags: true })
        .catch((err) => {
          if (err?.code === 'openviking_not_found' || err?.httpStatus === 404) {
            return { data: { uri: targetUri, entries: [], has_more: false } };
          }
          throw err;
        }),
      ovTools.listWatches({ active_only: false }).catch(() => ({ data: { tasks: [] } })),
      ovTools.listTasks({ task_type: 'add_resource', limit: 50 }).catch(() => ({ data: { tasks: [] } })),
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

    const resourceTasks = tasks.filter((t) => !t?.task_type || String(t.task_type).toLowerCase() === 'add_resource');
    const activeTasks = resourceTasks.filter((t) => ['pending', 'running', 'cancelling'].includes(String(t?.status ?? '').toLowerCase()));
    const failedTasks = resourceTasks.filter((t) => String(t?.status ?? '').toLowerCase() === 'failed').slice(0, 5);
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
      const abstractReady = Boolean(rawAbstract) && !/\[[^\]]*is\s+not\s+ready\]/i.test(rawAbstract);
      const hasAbstract = abstractReady || dotAbstractParents.has(entry._norm);
      const isInProgress = activeTargetUris.has(entry._norm);
      const entryTags = Array.isArray(entry.tags) ? entry.tags.filter(Boolean) : [];
      const tagsBadge = entryTags.length ? ` [tags: ${entryTags.join(', ')}]` : '';
      const readyBadge = isInProgress ? ' [处理中]' : (isDir && !hasAbstract ? ' [L0/L1未就绪]' : '');
      if (isDir && !hasAbstract && !isInProgress) {
        notReadyItems.push(entry._norm);
      }
      if (treeLines.length < 60) {
        treeLines.push(`${indent}- ${entry._leaf}${isDir ? '/' : ''}${tagsBadge}${watchBadge}${readyBadge}`);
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
        `- \`${t.task_id}\` [${t.status}] ${t.task_type || 'task'} | ${sanitizeResourceLabel(t.resource_id || t.result?.root_uri)}`,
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
        return `- \`${t.task_id}\` [failed] ${sanitizeResourceLabel(t.resource_id || t.task_type)}${err ? ` | ${err}` : ''}`;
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
          note('可传子路径缩小范围：/ov resources <子路径>'),
        ],
      }),
    };
  } catch (error) {
    return { ok: false, text: `/ov resources 执行失败：${safeError(error)}` };
  }
}
