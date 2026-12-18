// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { withoutWorkingMemory } from '../ov-session-context.mjs';

// One tool call searches at most one batch, including when every session is empty.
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
  return { input: { ...input }, sessions, offset: 0 };
}

async function loadBatch(client, input, batch) {
  const [session] = batch;
  if (input.archive_id) return client.archive(session.uri, input.archive_id);
  if (input.list_archives) return client.archives(session.uri);
  if (!input.query) return withoutWorkingMemory(await client.context(session.session_id));

  const results = await Promise.allSettled(batch.map(({ uri }) => client.grep(uri, input.query)));
  const answers = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!answers.length) throw results[0].reason;
  return {
    matches: answers.flatMap(answer => answer.matches),
    searched_sessions: answers.length,
    failed_sessions: batch.length - answers.length,
    truncated: answers.some(answer => answer.truncated),
  };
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

  async read(client, input, task) {
    if (input.cursor && Object.keys(input).length !== 1) throw new Error('Pass only cursor to continue');
    const page = input.cursor ? this.pages.get(input.cursor) : start(this.store, input);
    if (!page || (input.cursor && page.task !== task)) throw new Error('Invalid or expired OV cursor; restart the read');
    const { sessions, offset, input: request } = page;
    const batch = sessions.slice(0, BATCH);
    this.checkLinks(batch);
    let text = page.text;
    if (text === undefined) {
      text = JSON.stringify(await loadBatch(client, request, batch));
      this.checkLinks(batch);
    }
    const end = offset + (request.max_chars ?? 8000);
    const remaining = sessions.length - batch.length;
    let next = null;
    if (end < text.length) next = { task, input: request, sessions, offset: end, text };
    else if (remaining) next = { task, input: request, sessions: sessions.slice(BATCH), offset: 0 };
    return {
      text: text.slice(offset, end), offset, total_chars: text.length,
      remaining_sessions: remaining, next_cursor: next && this.remember(next),
    };
  }
}
