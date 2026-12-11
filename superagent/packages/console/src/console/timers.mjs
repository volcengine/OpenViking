// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { ovConnection } from './openviking.mjs';

// A timer as SQLite stores it (snake_case columns) or as the OpenViking state
// file does (camelCase fields).
function timerView(row) {
  const pick = (snake, camel) => row[snake] ?? row[camel] ?? null;
  const schedule = typeof row.schedule_json === 'string' ? parseJson(row.schedule_json, {}) : (row.schedule ?? {});
  const delivery = typeof row.delivery_json === 'string' ? parseJson(row.delivery_json, {}) : (row.delivery ?? {});
  return {
    id: pick('timer_id', 'timerId'),
    title: row.title,
    text: clip(row.text, 4_000),
    timezone: row.timezone,
    nextRunAt: pick('next_run_at_ms', 'nextRunAtMs'),
    schedule,
    maxRuns: pick('max_runs', 'maxRuns'),
    runCount: pick('run_count', 'runCount') ?? 0,
    lastRunAt: pick('last_run_at_ms', 'lastRunAtMs'),
    createdAt: pick('created_at_ms', 'createdAtMs'),
    delivery: delivery?.mode === 'chat'
      ? { mode: 'chat', source: delivery.source ?? null, chatId: delivery.chat_id ?? null }
      : { mode: 'owner' },
  };
}

// A timer that posts to a chat names the chat, where this instance knows it.
function withChatNames(agent, result) {
  const ids = [...new Set(result.timers.map((timer) => timer.delivery.chatId).filter(Boolean))];
  if (!ids.length) return result;
  const names = withDatabase(agent, (reader) => new Map(
    reader.all(`SELECT chat_id, chat_type, name FROM chat_sources WHERE chat_id IN (${marks(ids)})`, ...ids).map((row) => [row.chat_id, row])));
  for (const timer of result.timers) {
    const known = timer.delivery.chatId ? names.get(timer.delivery.chatId) : null;
    if (known) Object.assign(timer.delivery, { chatName: known.name ?? null, chatType: known.chat_type ?? null });
  }
  return result;
}

// Timers: kept in the instance's database (timerStorage sqlite) or, by
// default, in its OpenViking resources.
export async function readTimers(agent, options = {}) {
  return withChatNames(agent, await readTimerList(agent, options));
}

async function readTimerList(agent, { fetchImpl = globalThis.fetch } = {}) {
  const local = withDatabase(agent, (reader) => (reader.has('timers')
    ? reader.all('SELECT * FROM timers ORDER BY next_run_at_ms') : null));
  if (agent.timerStorage === 'sqlite' || local?.length) {
    return { storage: 'sqlite', state: 'ok', timers: (local ?? []).map(timerView) };
  }
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { storage: 'ov', state: 'not_configured', timers: [] };
  const uri = `viking://~/resources/superagent/${agent.id}/timers-state.json`;
  try {
    const { result } = await client.json(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true`);
    const state = parseJson(result, null);
    if (!state || !Array.isArray(state.timers)) return { storage: 'ov', state: 'error', timers: [] };
    return {
      storage: 'ov',
      state: 'ok',
      timers: state.timers.map(timerView).sort((a, b) => a.nextRunAt - b.nextRunAt),
    };
  } catch (error) {
    if (Number(error?.httpStatus) === 404) return { storage: 'ov', state: 'ok', timers: [] };
    return { storage: 'ov', state: 'error', timers: [] };
  }
}
