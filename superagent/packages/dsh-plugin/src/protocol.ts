// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The protocol between SuperAgent and this plugin: newline-delimited JSON-RPC
// 2.0, the same methods, error codes and events whatever DSH release runs it.
// What DSH calls things ends in this package.
//
// Two transports carry it. The pipe (stdin and stdout) belongs to the process
// that started this host: it configures the host, names sessions, and edits
// model settings and credentials. The socket carries sessions: one connection
// owns one session, admitted by a one-use token the pipe registered.

import type { SessionEvent } from './types.ts';

export const PROTOCOL_ID = 'superagent-dsh-host';
export const PROTOCOL_VERSION = 3;

// JSON-RPC -32002: the requested service is not mounted yet. Some DSH services
// activate about a second after this plugin, so callers retry this code only.
export const NOT_READY_CODE = -32002;

export class ProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export const invalid = (message: string) => new ProtocolError(-32602, message);
export const notReady = (service: string) =>
  new ProtocolError(NOT_READY_CODE, `${service} is not ready`, { code: 'NOT_READY', service });
// The stored session cannot be continued: the caller starts a fresh one.
export const sessionLost = (message: string) => new ProtocolError(-32603, message, { code: 'SESSION_LOST' });

export function requireService(ctx: any, name: string): any {
  const service = ctx?.get?.(name);
  if (!service) throw notReady(name);
  return service;
}

export const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

// JSON-RPC params are an object when present. Anything else is the caller's
// malformed request, not an internal failure.
export function requestParams(params: unknown): Record<string, any> {
  if (params === undefined) return {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('params must be an object');
  return params as Record<string, any>;
}

// DSH reports settings failures two ways: plain `Error`s whose only signal is
// the message (overridden patch, non-configurable entry, schema refusal), and
// `SettingsConflictError`, which carries a string code plus expected/actual.
// Both fold into one closed code surface so callers route on `data.code` and
// never on message text.
const SETTINGS_METHOD_PREFIX = 'superagent/settings/';
const SETTINGS_MESSAGE_CODES: ReadonlyArray<[RegExp, string]> = [
  [/overridden by a home patch/i, 'SETTINGS_OVERRIDDEN'],
  [
    /no configurable plugin entry|no longer configurable|is not configurable|is no longer available|is no longer active|no volatile fields/i,
    'SETTINGS_NOT_CONFIGURABLE',
  ],
  [/changed since it was read|changed during reload/i, 'SETTINGS_CONFLICT'],
];

function settingsErrorCode(error: any, message: string): string {
  for (const [pattern, code] of SETTINGS_MESSAGE_CODES) if (pattern.test(message)) return code;
  // An already machine-routable code is better reported as-is than folded into
  // SETTINGS_INVALID; the remainder, notably schema refusals, carries none.
  return typeof error?.code === 'string' && error.code ? error.code : 'SETTINGS_INVALID';
}

/**
 * Project a thrown value onto a JSON-RPC error object. Numeric JSON-RPC codes
 * pass through with their structured detail. DSH's own errors carry a string
 * code that is not a JSON-RPC code: the frame keeps -32603 and moves the code
 * into `data.code`, so the failure class survives the wire.
 * @param error - the thrown value.
 * @param method - the method that failed; settings failures are translated to
 *   the closed SETTINGS_* surface only under `superagent/settings/*`.
 */
export function errorFrame(error: any, method = ''): { code: number; message: string; data?: unknown } {
  const message = error instanceof Error ? error.message : String(error);
  if (Number.isSafeInteger(error?.code)) {
    return { code: error.code, message, ...(error.data === undefined ? {} : { data: error.data }) };
  }
  const stringCode = typeof error?.code === 'string' && error.code ? error.code : undefined;
  const mapped = method.startsWith(SETTINGS_METHOD_PREFIX) ? settingsErrorCode(error, message) : stringCode;
  // The classified code is authoritative over one already sitting in `data`:
  // DSH's own contract is to route on `Error.code`, and this is the single
  // place that decides the wire taxonomy.
  const detail = error?.data;
  const data: Record<string, unknown> = detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? { ...detail } : {};
  if (mapped !== undefined) data.code = mapped;
  // Re-reading the form and retrying is the caller's only recovery, so carry
  // both revisions that make the retry one round trip shorter.
  if (mapped === 'SETTINGS_CONFLICT') {
    if (Number.isSafeInteger(error?.expected)) data.expected = error.expected;
    if (Number.isSafeInteger(error?.actual)) data.actual = error.actual;
  }
  // A non-object detail cannot be merged with the code, so it is kept beside it
  // rather than silently dropped.
  if (detail !== undefined && (detail === null || typeof detail !== 'object' || Array.isArray(detail))) data.detail = detail;
  return { code: -32603, message, ...(Object.keys(data).length === 0 ? {} : { data }) };
}

export interface Usage { inputTokens?: number; cacheReadTokens?: number; outputTokens?: number; reasoningTokens?: number }
export interface EndReason { kind: string; message?: string; code?: string; status?: number }

// `session/event` params, beside `sessionId`. The meaning of each is this
// protocol's; a DSH release that renames an event changes only translateEvent.
export type HostEvent =
  | { type: 'working'; active: boolean }
  // The model has been given the input a `session/steer` answered with this id.
  | { type: 'input'; messageId: string }
  // One whole message of the model's.
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  // One model step's tokens, a subagent's included.
  | { type: 'usage'; usage: Usage }
  | { type: 'tool-start'; id: string; name: string; server?: string; input: unknown }
  | { type: 'tool-end'; id: string; failed: boolean; output: string }
  | { type: 'compacted' }
  // A turn closed. The session may still open another; `session/wait` says
  // when it is through.
  | { type: 'end'; reason: EndReason };

const MAX_TOOL_OUTPUT_CHARS = 100_000;
const textBlocks = (content: any, separator = '\n'): string => (Array.isArray(content) ? content : [])
  .filter((block: any) => block?.type === 'text').map((block: any) => block.text ?? '').join(separator);

function usageOf(usage: any): Usage {
  const { inputTokens, cacheReadTokens, outputTokens, reasoningTokens } = usage;
  return { inputTokens, cacheReadTokens, outputTokens, reasoningTokens };
}

export function endReason(reason: any): EndReason {
  const detail = reason?.error;
  return {
    kind: String(reason?.kind ?? 'unknown'),
    ...(detail?.message || detail?.reason ? { message: String(detail.message || detail.reason) } : {}),
    ...(typeof detail?.code === 'string' ? { code: detail.code } : {}),
    ...(Number.isSafeInteger(detail?.status) ? { status: detail.status } : {}),
  };
}

function parsedInput(value: unknown): unknown {
  try { return JSON.parse(value as string); } catch { return value; }
}

/** The usage of a DSH session event, or null when it reports none. */
export function eventUsage({ type, data }: SessionEvent): HostEvent | null {
  return type === 'assistant/message' && data?.usage ? { type: 'usage', usage: usageOf(data.usage) } : null;
}

/** What one DSH event of a session means to its owner, in order. */
export function translateEvent(event: SessionEvent): HostEvent[] {
  const data = event.data ?? {};
  switch (event.type) {
    case 'user/message':
      return data.id ? [{ type: 'input', messageId: String(data.id) }] : [];
    case 'assistant/message': {
      const content = data.message?.content ?? [];
      const events: HostEvent[] = content.filter((block: any) => block.type === 'reasoning')
        .map((block: any) => ({ type: 'thinking', text: block.text || '' }));
      const text = textBlocks(content);
      if (text) events.push({ type: 'text', text });
      const usage = eventUsage(event);
      return usage ? [...events, usage] : events;
    }
    case 'tool/call': {
      const mcp = /^mcp__(.*?)__(.+)$/.exec(data.name ?? '');
      return [{ type: 'tool-start', id: data.callId, name: mcp?.[2] ?? data.name, ...(mcp ? { server: mcp[1] } : {}),
        input: parsedInput(data.arguments) }];
    }
    case 'tool/result': {
      const message = data.message ?? {};
      return [{ type: 'tool-end', id: message.toolCallId, failed: message.isError === true || Boolean(data.error),
        output: textBlocks(message.content).slice(0, MAX_TOOL_OUTPUT_CHARS) }];
    }
    case 'compaction/end':
      // DSH closes both successful and failed compactions with this event.
      return data.compactionId && data.error == null ? [{ type: 'compacted' }] : [];
    case 'turn/end':
      // The turn a fork cut open is closed in the copy, not by the model.
      return data.reason?.kind === 'forked' ? [] : [{ type: 'end', reason: endReason(data.reason) }];
    default:
      return [];
  }
}

export interface TranscriptEntry { role: 'input' | 'worker' | 'tool'; text?: string; name?: string; args?: unknown }

/** What was said in a session, without tool output, reasoning or DSH's own context messages. */
export function transcriptEntries({ type, data = {} }: SessionEvent): TranscriptEntry[] {
  if (type === 'user/message') {
    const text = data.source?.kind === 'user' ? textBlocks(data.content).trim() : '';
    return text ? [{ role: 'input', text }] : [];
  }
  if (type === 'assistant/message') {
    const text = textBlocks(data.message?.content).trim();
    return text ? [{ role: 'worker', text }] : [];
  }
  if (type === 'tool/call') return [{ role: 'tool', name: data.name, args: parsedInput(data.arguments) }];
  return [];
}
