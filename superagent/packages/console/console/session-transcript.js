// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Structured renderer for the task detail drawer's "Session transcript" tab.
// Collapses consecutive tool calls into scannable summary bars, renders each
// individual call as an action pill + readable target with on-demand syntax-
// highlighted JSON arguments, strips internal prompt wrappers from task inputs,
// and renders inline code spans in Worker prose.

import { localized, t } from './i18n.js';
import { parseToolInput, toolName, toolOperation } from './tool-operation.js';

const READ_TOOLS = new Set([
  'read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item',
  'find_by_name', 'list_dir', 'ls', 'glob', 'grep', 'grep_search', 'ripgrep',
  'search_files', 'read_resource', 'list_resources', 'cat', 'head', 'tail',
  'list_chats', 'list_chat_members', 'list_chat_messages', 'list_thread_messages', 'chats', 'get_message_media',
  'read_meeting_note', 'read_openviking_session_context', 'openviking_read',
  'openviking_list', 'get_time',
]);
const EDIT_TOOLS = new Set([
  'edit_file', 'edit', 'multi_edit', 'replace_file_content',
  'multi_replace_file_content', 'apply_patch', 'patch', 'str_replace',
  'notebook_edit',
]);
const WRITE_TOOLS = new Set([
  'create_timer', 'cancel_timer', 'finish_timer_occurrence',
  'write_file', 'write', 'write_to_file', 'create_file', 'delete_file', 'remove_file',
]);
const COMMAND_TOOLS = new Set([
  'run_command', 'exec_command', 'shell', 'bash', 'local_shell_call', 'terminal',
  'command_status', 'send_command_input', 'manage_task',
]);
const SEARCH_TOOLS = new Set([
  'search_web', 'web_search', 'web_fetch', 'openviking_find', 'openviking_search',
  'search_messages', 'find_files', 'rg',
]);
const AGENT_TOOLS = new Set([
  'invoke_subagent', 'send_message', 'manage_subagents', 'define_subagent',
  'task_create', 'task_route', 'task_stop', 'task_report', 'task_check', 'task_list', 'task_handback', 'update_steps',
  'agent', 'task', 'schedule', 'ask_question', 'swarm',
]);

const CATEGORY_ORDER = ['read', 'edit', 'write', 'command', 'search', 'agent', 'other'];

const CATEGORY_LABELS = localized(() => ({
  read: t("读取"),
  edit: t("编辑"),
  write: t("写入"),
  command: t("命令"),
  search: t("搜索"),
  agent: t("协作"),
  other: t("工具"),
}));

const SVG_NS = 'http://www.w3.org/2000/svg';
function chevronSvg(cls = 'sess-chevron') {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('class', cls);
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'm9 6 6 6-6 6');
  el.append(path);
  return el;
}

export function normalizeToolName(rawName) {
  return toolName(rawName) || 'tool';
}

function toSnakeLower(name) {
  return normalizeToolName(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

export function classifyToolName(rawName) {
  const key = toSnakeLower(rawName);
  if (READ_TOOLS.has(key)) return 'read';
  if (EDIT_TOOLS.has(key)) return 'edit';
  if (WRITE_TOOLS.has(key)) return 'write';
  if (COMMAND_TOOLS.has(key)) return 'command';
  if (SEARCH_TOOLS.has(key)) return 'search';
  if (AGENT_TOOLS.has(key)) return 'agent';
  if (/(?:^|_)(?:read|list|get|view|glob|grep)(?:_|$)/.test(key)) return 'read';
  if (/(?:^|_)(?:edit|patch|replace)(?:_|$)/.test(key)) return 'edit';
  if (/(?:^|_)(?:write|create|delete|remove)(?:_|$)/.test(key)) return 'write';
  if (/(?:^|_)(?:cmd|command|exec|shell|bash|run)(?:_|$)/.test(key)) return 'command';
  if (/(?:^|_)(?:search|find|fetch|query)(?:_|$)/.test(key)) return 'search';
  return 'other';
}

export function classifyToolCall(rawName, args) {
  let displayName = normalizeToolName(rawName);
  let input = parseToolInput(args);
  if (displayName === 'call_mcp_tool') {
    const inner = input?.ToolName ?? input?.toolName ?? extractJsonStringField(input, ['ToolName', 'toolName']);
    if (inner) displayName = normalizeToolName(inner);
    input = parseToolInput(input?.Arguments ?? input?.arguments);
  }
  const category = classifyToolName(toolOperation(displayName, input?.action));
  return {
    category,
    label: CATEGORY_LABELS[category] ?? CATEGORY_LABELS.other,
    displayName,
  };
}

export function shortenPath(rawPath, maxChars = 54) {
  const normalized = String(rawPath ?? '').trim().replace(/\\/g, '/');
  if (!normalized) return '';
  let short = normalized;
  const taskRepo = /\/tasks\/t\d+\/[^/]+\/(.+)$/.exec(short);
  if (taskRepo) {
    short = taskRepo[1];
  } else {
    const taskDir = /\/tasks\/t\d+\/(.+)$/.exec(short);
    if (taskDir) short = taskDir[1];
    else {
      const home = /^\/(?:data\d+\/)?(?:home|Users)\/[^/]+\/(.+)$/.exec(short);
      if (home) short = `~/${home[1]}`;
    }
  }
  if (short.length <= maxChars) return short;
  const parts = short.split('/').filter(Boolean);
  if (parts.length >= 3) {
    const tail2 = `${parts.at(-2)}/${parts.at(-1)}`;
    if (tail2.length + 2 <= maxChars) return `…/${tail2}`;
  }
  const base = parts.at(-1) || short;
  return base.length <= maxChars ? base : `${base.slice(0, maxChars - 1)}…`;
}

function summarizeCommand(rawCmd, maxChars = 92) {
  const flat = String(rawCmd ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const cleaned = flat
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, '')
    .replace(/(?:[A-Z_]+=\S*\/\.ov-superagent\/\S+\s+)?(?:\/[^\s"']*\/)?\.ov-superagent\/releases\/[^\s"']*\/bin\/([a-z0-9_-]+)/gi, '$1')
    .trim();
  const text = cleaned || flat;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function extractJsonStringField(raw, fieldNames) {
  if (typeof raw !== 'string') return '';
  for (const field of fieldNames) {
    const pattern = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`);
    const match = pattern.exec(raw);
    if (match) {
      return match[1]
        .replace(/\\n/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .trim();
    }
  }
  return '';
}

function extractJsonNumberField(raw, fieldNames) {
  if (typeof raw !== 'string') return null;
  for (const field of fieldNames) {
    const pattern = new RegExp(`"${field}"\\s*:\\s*(-?\\d+)`);
    const match = pattern.exec(raw);
    if (match) return Number(match[1]);
  }
  return null;
}

function firstStringProp(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function firstNumberProp(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

function clipText(value, maxChars = 84) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function summarizeToolCall(rawName, args) {
  const name = normalizeToolName(rawName);
  const effectiveArgs = name === 'call_mcp_tool' && args && typeof args === 'object' && args.Arguments && typeof args.Arguments === 'object'
    ? args.Arguments
    : args;
  const obj = effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs) ? effectiveArgs : null;
  const rawStr = typeof effectiveArgs === 'string' ? effectiveArgs : '';

  const pathVal = obj
    ? firstStringProp(obj, ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'filename', 'file', 'uri', 'target_uri'])
    : extractJsonStringField(rawStr, ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'filename', 'uri']);
  if (pathVal) {
    const short = shortenPath(pathVal);
    const startLine = obj ? firstNumberProp(obj, ['StartLine', 'start_line', 'offset']) : extractJsonNumberField(rawStr, ['StartLine', 'start_line', 'offset']);
    const endLine = obj ? firstNumberProp(obj, ['EndLine', 'end_line']) : extractJsonNumberField(rawStr, ['EndLine', 'end_line']);
    const editsCount = obj && Array.isArray(obj.Edits) ? obj.Edits.length : 0;
    let suffix = '';
    if (startLine != null && endLine != null) suffix = ` :${startLine}-${endLine}`;
    else if (startLine != null) suffix = ` :${startLine}`;
    else if (editsCount > 1) suffix = ` · ${t("{0} 处编辑", editsCount)}`;
    return { summary: `${short}${suffix}`, title: pathVal };
  }

  const cmdVal = obj
    ? firstStringProp(obj, ['CommandLine', 'command', 'cmd', 'script'])
    : extractJsonStringField(rawStr, ['CommandLine', 'command', 'cmd']);
  if (cmdVal) {
    return { summary: summarizeCommand(cmdVal), title: cmdVal };
  }

  if (toSnakeLower(name) === 'apply_patch' && rawStr) {
    const files = [...rawStr.matchAll(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/g)].map((m) => shortenPath(m[1].trim()));
    if (files.length) {
      const joined = files.slice(0, 2).join(', ') + (files.length > 2 ? ` +${files.length - 2}` : '');
      return { summary: joined, title: files.join(', ') };
    }
  }

  const queryVal = obj
    ? firstStringProp(obj, ['query', 'Query', 'pattern', 'Pattern', 'url', 'Url', 'Prompt', 'prompt', 'Message', 'message', 'Role', 'role', 'task_id', 'chat_id', 'TaskId', 'Action', 'state'])
    : extractJsonStringField(rawStr, ['query', 'Query', 'pattern', 'Pattern', 'url', 'TaskId', 'Action', 'task_id', 'chat_id', 'state']);
  if (queryVal) {
    const summary = clipText(queryVal, 84);
    return { summary, title: queryVal };
  }

  if (obj && Array.isArray(obj.steps) && obj.steps.length) {
    const done = obj.steps.filter((s) => s?.status === 'done').length;
    const active = obj.steps.find((s) => s?.status === 'in_progress')?.title;
    const summary = active ? `${done}/${obj.steps.length} · ${clipText(active, 56)}` : `${done}/${obj.steps.length}`;
    return { summary, title: summary };
  }

  if (obj) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.trim()) {
        const text = `${k}: ${clipText(v, 68)}`;
        return { summary: text, title: v };
      }
    }
  }
  if (rawStr) {
    const trimmed = clipText(rawStr, 80);
    return { summary: trimmed, title: rawStr };
  }
  return { summary: name, title: name };
}

export function parseLegacyToolEntry(text) {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  let omittedCalls = 0;
  const calls = [];
  const toolCounts = {};
  for (const line of lines) {
    const earlier = /^\((\d+)\s+earlier\s+calls?\)$/i.exec(line);
    if (earlier) {
      omittedCalls += Number(earlier[1]);
      continue;
    }
    const space = line.indexOf(' ');
    const rawName = space === -1 ? line : line.slice(0, space);
    const rawArgsText = space === -1 ? '' : line.slice(space + 1).trim();
    const name = normalizeToolName(rawName);
    let args = rawArgsText;
    let truncated = false;
    if (rawArgsText.startsWith('{') || rawArgsText.startsWith('[')) {
      try {
        args = JSON.parse(rawArgsText);
      } catch {
        truncated = rawArgsText.endsWith('…') || rawArgsText.endsWith('...');
      }
    }
    const { displayName } = classifyToolCall(name, args);
    toolCounts[displayName] = (toolCounts[displayName] ?? 0) + 1;
    calls.push({ name, args, truncated });
  }
  return {
    totalCalls: omittedCalls + calls.length,
    omittedCalls,
    toolCounts,
    calls,
  };
}

export function normalizeToolEntry(entry) {
  if (Array.isArray(entry.calls) && entry.calls.length) {
    const totalCalls = Number.isInteger(entry.totalCalls) ? entry.totalCalls : entry.calls.length + (entry.omittedCalls || 0);
    const omittedCalls = Number.isInteger(entry.omittedCalls) ? entry.omittedCalls : Math.max(0, totalCalls - entry.calls.length);
    const toolCounts = entry.toolCounts && typeof entry.toolCounts === 'object' ? entry.toolCounts : {};
    return {
      totalCalls,
      omittedCalls,
      toolCounts,
      calls: entry.calls.map((c) => ({
        name: normalizeToolName(c.name),
        args: c.args,
        truncated: Boolean(c.truncated),
      })),
    };
  }
  return parseLegacyToolEntry(entry.text);
}

export function summarizeCategoryCounts(toolCounts, calls) {
  const buckets = new Map();
  // Counts include the visible calls. Only an older, folded call needs
  // name-only classification, since its action is no longer available.
  const remaining = new Map();
  for (const [name, count] of Object.entries(toolCounts ?? {})) {
    if (!Number.isFinite(count) || count <= 0) continue;
    const key = normalizeToolName(name);
    remaining.set(key, (remaining.get(key) ?? 0) + count);
  }
  for (const call of calls ?? []) {
    const { displayName, category } = classifyToolCall(call.name, call.args);
    const key = remaining.get(displayName) > 0 ? displayName : normalizeToolName(call.name);
    if (remaining.has(key)) remaining.set(key, remaining.get(key) - 1);
    buckets.set(category, (buckets.get(category) ?? 0) + 1);
  }
  for (const [name, count] of remaining) {
    if (count <= 0) continue;
    const category = classifyToolName(name);
    buckets.set(category, (buckets.get(category) ?? 0) + count);
  }
  return [...buckets.entries()]
    .sort((a, b) => (b[1] - a[1]) || (CATEGORY_ORDER.indexOf(a[0]) - CATEGORY_ORDER.indexOf(b[0])))
    .map(([category, count]) => ({
      category,
      label: CATEGORY_LABELS[category] ?? CATEGORY_LABELS.other,
      count,
    }));
}

export function cleanSessionInputText(rawText, fallback = '') {
  const stripLine = (line) => line
    .replace(/<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/gi, '')
    .replace(/^\[[^\]]*\]\s*/, '')
    .trim();

  const cleanedLines = String(rawText ?? '')
    .split('\n')
    .map(stripLine)
    .filter((line) => line && !/^\((?:\.\.\.|…)\)$/.test(line));

  let joined = cleanedLines.join('\n').trim();
  joined = joined.replace(/\s*\((?:\.\.\.|…)\)\s*$/, '').trim();
  if (joined) return joined;

  const fallbackCleaned = String(fallback ?? '')
    .split('\n')
    .map(stripLine)
    .filter(Boolean)
    .join('\n')
    .trim();
  return fallbackCleaned || t("任务初始输入");
}

export function renderInlineCode(h, text) {
  const value = String(text ?? '');
  // Large transcripts still show the complete text without creating a DOM
  // node per inline code span or spreading a huge argument list.
  if (value.length > 64 * 1024) return [value];
  const parts = [];
  const pattern = /`([^`\n]+)`/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const idx = match.index;
    if (idx > last) parts.push(value.slice(last, idx));
    parts.push(h('code', { class: 'sess-inline-code' }, match[1]));
    last = idx + match[0].length;
  }
  if (last < value.length) parts.push(value.slice(last));
  return parts.length ? parts : [value];
}

function renderToolGroup(h, entry, { renderHighlightedJson }) {
  const normalized = normalizeToolEntry(entry);
  const { totalCalls, omittedCalls, toolCounts, calls } = normalized;
  const counts = summarizeCategoryCounts(toolCounts, calls);

  const countText = counts.slice(0, 4).map(({ label, count }) => `${label} ${count}`).join(' · ');
  const restCount = counts.slice(4).reduce((sum, item) => sum + item.count, 0);
  const countsDisplay = restCount > 0 ? `${countText} · ${t("其他")} ${restCount}` : countText;

  const itemDetails = calls.map((call) => {
    const { category, label, displayName } = classifyToolCall(call.name, call.args);
    const { summary, title } = summarizeToolCall(call.name, call.args);
    const showRawName = displayName && displayName !== summary;
    const detail = h('div', { class: 'sess-tool-detail' },
      h('div', { class: 'sess-tool-detail-head' },
        h('span', { class: 'mono' }, displayName),
        call.truncated ? h('span', { class: 'sess-tool-trunc' }, t("截断预览")) : null));
    let rendered = false;
    return h('details', { class: 'sess-tool-item', ontoggle: ({ currentTarget }) => {
      if (!currentTarget.open || rendered) return;
      detail.append(renderHighlightedJson(h, call.args));
      rendered = true;
    } },
      h('summary', { class: 'sess-tool-row' },
        h('span', { class: `sess-tool-pill tone-${category}` }, label),
        h('span', { class: 'sess-tool-target', title }, summary),
        showRawName ? h('span', { class: 'sess-tool-name mono', title: displayName }, displayName) : null,
        chevronSvg('sess-chevron sess-item-chevron')),
      detail);
  });

  const listEl = h('div', { class: 'sess-tool-list' }, ...itemDetails);
  const toggleAllBtn = calls.length >= 2
    ? h('button', {
      type: 'button',
      class: 'btn small ghost sess-tool-toggle',
      onclick: () => {
        const items = listEl.querySelectorAll('details.sess-tool-item');
        const anyClosed = Array.from(items).some((el) => !el.open);
        for (const el of items) el.open = anyClosed;
      },
    }, t("全部展开 / 收起"))
    : null;

  const bodyBar = (omittedCalls > 0 || toggleAllBtn)
    ? h('div', { class: 'sess-tool-bar' },
      omittedCalls > 0
        ? h('span', { class: 'sess-tool-omitted' }, t("已折叠较早的 {0} 次调用，以下展示最近 {1} 次明细", omittedCalls, calls.length))
        : h('span', { class: 'sess-tool-omitted' }, t("点击单条查看完整 JSON 入参")),
      toggleAllBtn)
    : null;

  return h('details', { class: 'sess-tool-group' },
    h('summary', { class: 'sess-tool-group-head' },
      chevronSvg('sess-chevron'),
      h('span', { class: 'sess-tool-group-title' }, t("工具调用")),
      h('span', { class: 'sess-tool-group-total num' }, t("共 {0} 次", totalCalls)),
      omittedCalls > 0 ? h('span', { class: 'sess-tool-group-folded num' }, t("{0} 次较早调用已折叠", omittedCalls)) : null,
      countsDisplay ? h('span', { class: 'sess-tool-counts num' }, countsDisplay) : null),
    h('div', { class: 'sess-tool-group-body' },
      bodyBar,
      itemDetails.length ? listEl : h('div', { class: 'sess-tool-empty' }, t("没有可展开的调用明细。"))));
}

export function renderSessionEntries(h, data, { task = null, renderHighlightedJson }) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const fallbackInput = task?.request || task?.title || '';
  return h('div', { class: 'sess-list' }, entries.map((entry) => {
    if (entry.role === 'tool') {
      return renderToolGroup(h, entry, { renderHighlightedJson });
    }
    if (entry.role === 'input') {
      const cleaned = cleanSessionInputText(entry.text, fallbackInput);
      return h('div', { class: 'sess-msg is-input' },
        h('div', { class: 'sess-msg-head' },
          h('span', { class: 'sess-role-tag is-input' }, t("任务输入"))),
        h('div', { class: 'sess-msg-body' }, cleaned));
    }
    return h('div', { class: 'sess-msg is-worker' },
      h('div', { class: 'sess-msg-head' },
        h('span', { class: 'sess-role-tag is-worker' }, entry.role === 'worker' ? 'Worker' : entry.role)),
      h('div', { class: 'sess-msg-body' }, ...renderInlineCode(h, entry.text)));
  }));
}

// Keep the old nodes (including open tool arguments) when loading an earlier
// page. A refresh replaces the whole view, so an old request cannot overwrite it.
export function renderSessionTranscript(h, data, options) {
  let cursor = data.nextBefore;
  const list = renderSessionEntries(h, data, options);
  const more = h('button', { class: 'history-link', type: 'button', onclick: loadOlder }, t("加载更早的记录"));
  const control = h('div', { class: 'conv-more', hidden: !cursor }, more);
  const notice = h('div', { class: 'banner bad', role: 'status', hidden: true });
  const gap = h('div', { class: 'note-box', hidden: !data.oversized }, t("有单条会话记录超过 16 MiB，已跳过。"));

  async function loadOlder() {
    if (!cursor || more.disabled) return;
    more.disabled = true;
    more.textContent = t("加载中…");
    notice.hidden = true;
    try {
      const page = await options.fetchOlder(cursor);
      const earlier = renderSessionEntries(h, page, options);
      const anchor = list.firstElementChild;
      const top = anchor?.getBoundingClientRect().top;
      list.prepend(...earlier.children);
      cursor = page.nextBefore;
      control.hidden = !cursor;
      if (page.oversized) gap.hidden = false;
      if (anchor) {
        const body = list.closest('.task-drawer-body');
        const scroll = body && body.scrollHeight > body.clientHeight ? body : list.closest('.task-drawer');
        if (scroll) scroll.scrollTop += anchor.getBoundingClientRect().top - top;
      }
    } catch (error) {
      notice.hidden = false;
      if (error.code === 'session_changed') {
        control.hidden = true;
        notice.textContent = t("会话文件已变更，请刷新后重新加载。");
      } else notice.textContent = options.errorText(error);
    } finally {
      more.disabled = false;
      more.textContent = t("加载更早的记录");
    }
  }

  return h('div', { class: 'task-session-pane' }, control, notice, gap, list);
}
