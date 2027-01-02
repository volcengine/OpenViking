// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The last messages of a worker session, read from the file its runtime keeps
// (worker-executor.mjs finds it), for the worker that takes the task over on
// another runtime (tasks.mjs, handover). One runtime cannot resume another's
// session: the new worker starts a session of its own from the task record,
// these messages, and the path of the whole file to read more when it needs to.
//
// Only what was said is shown: the inputs the worker got (each by its first
// line: they are the daemon's briefs, which the task record repeats), its own
// words, and the tool calls it made (one line per call). Tool output and
// reasoning are left out: they are long, and the directory holds the real state.

import fs from 'node:fs';

// What the handover shows, at most.
export const HANDOVER_ENTRIES = 8;
export const HANDOVER_ENTRY_CHARS = 1_200;
export const HANDOVER_TOOL_CHARS = 160;
export const HANDOVER_INPUT_CHARS = 200;
export const HANDOVER_CHARS = 6_000;
// Only the end of a session is read: it is where the last messages are.
const TAIL_BYTES = 2 * 1024 * 1024;

export const TRANSCRIPT_FORMATS = Object.freeze({
  pi: 'Pi session JSONL: one event per line; `"type":"message"` lines hold the conversation (message.role user, assistant, toolResult)',
  codex: 'Codex rollout JSONL: one event per line; `"type":"response_item"` lines hold the messages, tool calls and their output',
  traex: 'TraeX rollout JSONL: conversation items in history_mutation append records or response_item lines',
  claude: 'Claude Code session JSONL: one event per line; `"type":"user"` and `"type":"assistant"` lines hold the conversation',
  qoder: 'Qoder CLI session JSONL (Claude Code format): `"type":"user"` and `"type":"assistant"` lines hold the conversation',
  dsh: 'DSH worker transcript JSONL: one entry per line; `role` is input, worker (its words, in `text`) or tool (a call, `name` and `args`)',
  agy: 'Antigravity transcript JSONL: `"type":"USER_INPUT"` and `"type":"PLANNER_RESPONSE"` lines hold the conversation and tool calls',
});

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function clip(text, chars) {
  const value = String(text ?? '').trim();
  return value.length > chars ? `${value.slice(0, chars)}…` : value;
}

function tailLines(file, bytes = TAIL_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    // A read that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim());
  } finally {
    fs.closeSync(fd);
  }
}

const textOf = (parts, types) => (Array.isArray(parts) ? parts : [{ type: types[0], text: parts }])
  .filter((part) => types.includes(part?.type) && typeof part.text === 'string')
  .map((part) => part.text).join('\n').trim();

const call = (name, args) => oneLine(`${name} ${typeof args === 'string' ? args : JSON.stringify(args ?? {})}`);
const shortToolName = (name) => String(name ?? '').replace(/^(?:default_api:|mcp__[^_]+__)/, '').trim() || 'tool';

function unwrapInputLines(raw) {
  const lines = String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>$/i.test(line));
  return lines;
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value ?? {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { return JSON.parse(trimmed); } catch { return trimmed; }
  }
  return trimmed;
}

function clipStructuredValue(value, maxStringChars, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > maxStringChars ? `${value.slice(0, maxStringChars)}…` : value;
  if (depth >= 4) return clip(JSON.stringify(value), maxStringChars);
  if (Array.isArray(value)) {
    const maxItems = 12;
    const sliced = value.slice(0, maxItems).map((item) => clipStructuredValue(item, maxStringChars, depth + 1));
    if (value.length > maxItems) sliced.push(`… (+${value.length - maxItems} more)`);
    return sliced;
  }
  if (typeof value === 'object') {
    const out = {};
    const entries = Object.entries(value);
    const maxKeys = 24;
    for (const [key, item] of entries.slice(0, maxKeys)) {
      out[key] = clipStructuredValue(item, maxStringChars, depth + 1);
    }
    if (entries.length > maxKeys) out['…'] = `(+${entries.length - maxKeys} more keys)`;
    return out;
  }
  return clip(String(value), maxStringChars);
}

function clipStructuredArgs(rawArgs, maxTotalChars = 4_000) {
  const parsed = parseMaybeJson(rawArgs);
  if (maxTotalChars === Infinity) return parsed;
  if (typeof parsed === 'string') return clip(parsed, maxTotalChars);
  for (const limit of [1_200, 480, 180, 80]) {
    const clipped = clipStructuredValue(parsed, limit);
    const serialized = JSON.stringify(clipped);
    if (serialized.length <= maxTotalChars) return clipped;
  }
  return clip(JSON.stringify(parsed), maxTotalChars);
}

function responseItemEntries(item) {
  if (!item) return [];
  if (item.type === 'message' && item.role === 'user') {
    const text = textOf(item.content, ['input_text']);
    // Context the CLI adds by itself, not an input to the worker.
    if (!text || /^<(?:environment_context|user_instructions|permissions)/.test(text)) return [];
    return [{ role: 'input', text }];
  }
  if (item.type === 'message' && item.role === 'assistant') {
    const text = textOf(item.content, ['output_text']);
    return text ? [{ role: 'worker', text }] : [];
  }
  if (item.type === 'function_call') return [{ role: 'tool', name: item.name, args: item.arguments, text: call(item.name, item.arguments) }];
  if (item.type === 'custom_tool_call') return [{ role: 'tool', name: item.name, args: item.input, text: call(item.name, item.input) }];
  if (item.type === 'local_shell_call') return [{ role: 'tool', name: 'shell', args: item.action?.command, text: call('shell', item.action?.command) }];
  return [];
}

// Each runtime's event → [{ role: 'input' | 'worker' | 'tool', text, name?, args? }].
const READERS = {
  pi(event) {
    if (event.type !== 'message') return [];
    const { role, content } = event.message ?? {};
    if (role === 'user') {
      const text = textOf(content, ['text']);
      return text ? [{ role: 'input', text }] : [];
    }
    if (role !== 'assistant' || !Array.isArray(content)) return [];
    return content.flatMap((part) => {
      if (part?.type === 'text' && part.text?.trim()) return [{ role: 'worker', text: part.text }];
      if (part?.type === 'toolCall') return [{ role: 'tool', name: part.name, args: part.arguments, text: call(part.name, part.arguments) }];
      return [];
    });
  },
  codex(event) {
    if (event.type !== 'response_item') return [];
    return responseItemEntries(event.payload);
  },
  traex(event) {
    if (event.type === 'response_item') return responseItemEntries(event.payload);
    const mutation = event.payload;
    if (event.type !== 'history_mutation' || mutation?.operation !== 'append' || !Array.isArray(mutation.items)) return [];
    return mutation.items.flatMap(responseItemEntries);
  },
  claude(event) {
    if ((event.type !== 'user' && event.type !== 'assistant') || event.isMeta || event.isSidechain) return [];
    const content = event.message?.content;
    if (event.type === 'user') {
      // Tool results come back as user events; they are output, not input.
      const text = typeof content === 'string' ? content.trim() : textOf(content, ['text']);
      return text ? [{ role: 'input', text }] : [];
    }
    if (typeof content === 'string') return content.trim() ? [{ role: 'worker', text: content }] : [];
    return (content ?? []).flatMap((part) => {
      if (part?.type === 'text' && part.text?.trim()) return [{ role: 'worker', text: part.text }];
      if (part?.type === 'tool_use') return [{ role: 'tool', name: part.name, args: part.input, text: call(part.name, part.input) }];
      return [];
    });
  },
  // Written by dsh-worker.mjs, in these entries' own terms.
  dsh(entry) {
    if (entry.role === 'tool') return [{ role: 'tool', name: entry.name, args: entry.args, text: call(entry.name, entry.args) }];
    return ['input', 'worker'].includes(entry.role) && entry.text ? [{ role: entry.role, text: entry.text }] : [];
  },
  agy(event) {
    if (event.type === 'USER_INPUT') {
      const text = typeof event.content === 'string' ? event.content.trim() : '';
      return text ? [{ role: 'input', text }] : [];
    }
    if (event.type !== 'PLANNER_RESPONSE') return [];
    const entries = [];
    if (typeof event.content === 'string' && event.content.trim()) {
      entries.push({ role: 'worker', text: event.content });
    }
    if (Array.isArray(event.tool_calls)) {
      for (const toolCall of event.tool_calls) {
        if (toolCall?.name) entries.push({ role: 'tool', name: toolCall.name, args: toolCall.args, text: call(toolCall.name, toolCall.args) });
      }
    }
    return entries;
  },
};
READERS.qoder = READERS.claude;

// The console pages through the same records that handover reads from the
// tail. One runtime event can contain more than one message or tool call.
export function transcriptLine(runtime, line) {
  if (!Object.hasOwn(READERS, runtime)) return [];
  try { return READERS[runtime](JSON.parse(line)); } catch { return []; }
}

// The last entries of a session file: inputs and the worker's own words, each
// clipped, and between them its tool calls, one line each, gathered into one
// entry. Empty when the file cannot be read or its runtime is unknown.
export function recentTranscript(file, runtime, options) {
  if (!file || !Object.hasOwn(READERS, runtime)) return [];
  let lines;
  try { lines = tailLines(file); } catch { return []; }
  return formatTranscript(lines.map((line) => transcriptLine(runtime, line)), options);
}

export function formatTranscript(batches, {
  entries: limit = HANDOVER_ENTRIES,
  entryChars = HANDOVER_ENTRY_CHARS,
  toolChars = HANDOVER_TOOL_CHARS,
  inputChars = HANDOVER_INPUT_CHARS,
  chars = HANDOVER_CHARS,
  structured = false,
  toolLimit = 20,
  toolArgChars = 4_000,
} = {}) {
  const entries = [];
  for (const batch of batches) {
    for (const entry of batch) {
      const last = entries.at(-1);
      if (entry.role === 'tool') {
        const text = clip(entry.text, toolChars);
        const rawCall = structured ? { name: shortToolName(entry.name), rawName: entry.name ?? null, args: entry.args } : null;
        if (last?.role === 'tool') {
          last.calls.push(text);
          if (structured) last.rawCalls.push(rawCall);
        } else {
          entries.push(structured ? { role: 'tool', calls: [text], rawCalls: [rawCall] } : { role: 'tool', calls: [text] });
        }
      } else if (entry.role === 'input') {
        if (structured) {
          if (inputChars === Infinity) {
            entries.push({ role: 'input', text: unwrapInputLines(entry.text).join('\n') });
            continue;
          }
          const cleanLines = unwrapInputLines(entry.text);
          const [first = '', ...rest] = cleanLines;
          const summary = first ? `${clip(first, inputChars)}${rest.length ? ' (…)' : ''}` : clip(entry.text, inputChars);
          entries.push({ role: 'input', text: summary });
        } else {
          // Where a turn started: its brief's first line.
          const [first, ...rest] = String(entry.text).trim().split('\n');
          entries.push({ role: 'input', text: `${clip(first, inputChars)}${rest.some((line) => line.trim()) ? ' (…)' : ''}` });
        }
      } else {
        entries.push({ role: entry.role, text: clip(entry.text, entryChars) });
      }
    }
  }
  const shown = [];
  let total = 0;
  for (const entry of entries.slice(-limit).reverse()) {
    // Tool calls: the last few of a run of calls say what it was doing.
    const text = entry.role === 'tool'
      ? [...(entry.calls.length > 4 ? [`(${entry.calls.length - 4} earlier calls)`] : []), ...entry.calls.slice(-4)].join('\n')
      : entry.text;
    if (!structured) {
      if (total + text.length > chars && shown.length > 0) break;
      total += text.length;
      shown.unshift({ role: entry.role, text });
      continue;
    }
    if (entry.role !== 'tool') {
      if (total + text.length > chars && shown.length > 0) break;
      total += text.length;
      shown.unshift({ role: entry.role, text });
      continue;
    }
    const rawCalls = entry.rawCalls ?? [];
    const totalCalls = rawCalls.length;
    const toolCounts = {};
    for (const item of rawCalls) {
      const mcpInner = item.name === 'call_mcp_tool' && item.args && typeof item.args === 'object' && typeof item.args.ToolName === 'string'
        ? shortToolName(item.args.ToolName) : null;
      const key = mcpInner || item.name;
      toolCounts[key] = (toolCounts[key] ?? 0) + 1;
    }
    const recentRaw = rawCalls.slice(-Math.max(1, toolLimit));
    const calls = recentRaw.map((item) => ({
      name: item.name,
      args: clipStructuredArgs(item.args, toolArgChars),
    }));
    const omittedCalls = Math.max(0, totalCalls - calls.length);
    const weight = chars === Infinity ? 0 : text.length + calls.reduce((sum, item) => sum + item.name.length + Math.min(400, JSON.stringify(item.args).length), 0);
    if (total + weight > chars && shown.length > 0) break;
    total += weight;
    shown.unshift({ role: 'tool', text, totalCalls, omittedCalls, toolCounts, calls });
  }
  return shown;
}
