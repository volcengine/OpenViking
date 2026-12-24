// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { withoutWorkingMemory } from '../ov-session-context.mjs';

const DEFAULTS = { include_past_sessions: false, list_archives: false, max_chars: 8000 };
const BATCH = 4;

function start(store, input) {
  if (input.query !== undefined && !input.query.trim()) throw new Error('Provide a non-empty query');
  if (input.include_past_sessions && !input.query) throw new Error('include_past_sessions requires query');
  if ([input.query, input.archive_id, input.list_archives].filter(Boolean).length > 1) {
    throw new Error('Choose only one of query, archive_id or list_archives');
  }
  const { epoch } = store.getCognitionState();
  let sessions;
  if (input.include_past_sessions) {
    sessions = store.ovSessionsThrough?.(epoch);
  } else {
    const current = store.ovSessionFor?.(epoch);
    if (current) sessions = [{ ...current, epoch }];
  }
  if (!sessions?.length) throw new Error('No OpenViking session is linked to this scope');
  return { input: { ...DEFAULTS, ...input }, sessions, offset: 0 };
}

async function readSession(client, input, session) {
  if (input.archive_id) return client.archive(session.uri, input.archive_id);
  if (input.list_archives) return client.archives(session.uri);
  return withoutWorkingMemory(await client.context(session.session_id));
}

// Keep the batch valid JSON for data.text, with one physical line per message
// for MCP. Preserve file discovery order and sort only within a file.
function mergeMatches(matches) {
  const isLine = row => Number.isSafeInteger(row?.line) && row.line > 0 && typeof row.content === 'string';
  const files = new Map();
  const fallback = [];
  for (const match of matches) {
    const { uri, before_context = [], after_context = [] } = match;
    if (!uri || !isLine(match)) {
      fallback.push(match);
      continue;
    }
    if (!files.has(uri)) files.set(uri, { rows: new Map(), unknown: [] });
    const { rows, unknown } = files.get(uri);
    for (const row of [...before_context, ...after_context]) {
      if (!isLine(row)) {
        unknown.push(row);
      } else if (!rows.has(row.line)) {
        rows.set(row.line, row);
      }
    }
    // A hit always takes precedence over a neighboring window's context.
    rows.set(match.line, { content: match.content, hit: true });
  }

  const groups = [];
  for (const [uri, { rows, unknown }] of files) {
    const lines = [];
    let previous;
    for (const [line, row] of [...rows].sort(([a], [b]) => a - b)) {
      if (previous && line > previous + 1) lines.push('...');
      lines.push(`${row.hit ? '*' : ' '} ${line}  ${row.content}`);
      previous = line;
    }
    lines.push(...unknown);
    groups.push({ uri, lines });
  }
  return [...groups, ...fallback];
}

// A cursor pins the original session list and the current batch's serialized
// result. Reading the next characters never repeats a grep or mixes versions.
export class OVHistoryReader {
  constructor(store) {
    this.store = store;
    this.pages = new Map();
  }

  remember(page) {
    const cursor = randomUUID();
    this.pages.set(cursor, page);
    // Bound both the number of abandoned searches and retained message text.
    let chars = 0;
    let count = 0;
    for (const [key, entry] of [...this.pages].reverse()) {
      chars += entry.text?.length ?? 0;
      count++;
      if (count > 64 || (count > 1 && chars > 16_000_000)) this.pages.delete(key);
    }
    return cursor;
  }

  checkLinks(batch) {
    for (const { epoch, session_id, uri } of batch) {
      const state = this.store.ovSessionFor(epoch);
      if (state?.session_id !== session_id || state.uri !== uri) throw new Error('OV session changed; restart the read');
    }
  }

  async search(client, request, sessions) {
    const result = { matches: [], searched_sessions: 0, failed_sessions: 0, truncated: false };
    // Skip empty batches without making the caller page through them.
    for (let i = 0; i < sessions.length; i += BATCH) {
      const batch = sessions.slice(i, i + BATCH);
      this.checkLinks(batch);
      const responses = await Promise.allSettled(batch.map(({ uri }) => client.grep(uri, request.query)));
      this.checkLinks(batch);
      for (const response of responses) {
        if (response.status === 'rejected') {
          result.failed_sessions++;
          continue;
        }
        result.searched_sessions++;
        result.matches.push(...response.value.matches);
        result.truncated ||= !!response.value.truncated;
      }
      if (result.matches.length || i + BATCH >= sessions.length) {
        if (!result.searched_sessions) throw responses[0].reason;
        result.matches = mergeMatches(result.matches);
        return { text: JSON.stringify(result, null, 1), sessions: sessions.slice(i) };
      }
    }
  }

  async read(client, input, task) {
    const page = input.cursor ? this.pages.get(input.cursor) : start(this.store, input);
    if (!page || (input.cursor && page.task !== task)) throw new Error('Invalid or expired OV cursor; restart the read');
    const { offset, input: request } = page;
    for (const [key, value] of Object.entries(input)) {
      if (key !== 'cursor' && value !== request[key]) throw new Error(`${key} conflicts with the original OV request`);
    }
    let { sessions, text } = page;
    if (text === undefined && request.query) {
      ({ sessions, text } = await this.search(client, request, sessions));
    } else {
      this.checkLinks(sessions.slice(0, BATCH));
      if (text === undefined) {
        text = JSON.stringify(await readSession(client, request, sessions[0]));
        this.checkLinks(sessions);
      }
    }
    const end = offset + request.max_chars;
    const remaining = Math.max(0, sessions.length - BATCH);
    let next = null;
    if (end < text.length) next = { task, input: request, sessions, offset: end, text };
    else if (remaining) next = { task, input: request, sessions: sessions.slice(BATCH), offset: 0 };
    return {
      text: text.slice(offset, end), offset, total_chars: text.length,
      remaining_sessions: remaining, next_cursor: next && this.remember(next),
    };
  }
}
