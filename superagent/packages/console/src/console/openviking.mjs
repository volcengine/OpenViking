// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking as this instance reaches it, with the instance's own ov.conf.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVConnection, readOVConfig } from '../../../daemon/src/ov-connection.mjs';
import { parseJson, withDatabase } from './instance.mjs';

export function ovConnection(agent, fetchImpl) {
  let config;
  try { config = readOVConfig(agent.ovConfig); } catch { return null; }
  try { return new OVConnection(config, { fetch: fetchImpl, timeoutMs: 5_000 }); } catch { return null; }
}

// The memory page: what this instance stored in OpenViking and what it took
// from it. `state` says whether the server is there and accepts the instance's
// identity; `sync` how much of the conversation is mirrored and archived there;
// `stored` what the daemon archived on its own (mail, meeting notes); `soul`
// where the persona comes from and whether it can be read; `attached` the
// memory the daemon attached to each of the latest lines before the model saw
// them (the daemon records it as memory.attached activities).
const ATTACHED_ROWS = 50;
const ARCHIVES = { mail: 'viking://~/resources/emails', meetings: 'viking://~/resources/meetings' };

function readSync(reader) {
  if (!reader.has('ov_session_sync')) return null;
  const columns = new Set(reader.all('PRAGMA table_info(ov_session_sync)').map(({ name }) => name));
  // A session finalized before the daemon kept archived_seq is archived whole.
  const archived = ['finalized_seq', 'archived_seq'].filter((name) => columns.has(name)).map((name) => `s.${name}`);
  const epoch = reader.get('SELECT MAX(epoch) AS epoch FROM cognition_journal').epoch;
  const row = reader.get(`
    SELECT COALESCE(SUM(j.seq <= s.synced_seq), 0) AS synced,
      ${archived.length ? `COALESCE(SUM(j.seq <= MAX(${[...archived, '0'].join(', ')})), 0)` : '0'} AS archived,
      COALESCE(SUM(j.epoch = ? AND (s.epoch IS NULL OR j.seq > s.synced_seq)), 0) AS pending
    FROM cognition_journal j LEFT JOIN ov_session_sync s ON s.epoch = j.epoch
    WHERE j.kind != 'control' AND j.status IN ('COMMITTED', 'UNCERTAIN')`, epoch);
  return {
    synced: row.synced,
    archived: row.archived,
    archivedAt: columns.has('archived_at_ms') ? reader.get('SELECT MAX(archived_at_ms) AS at FROM ov_session_sync').at : null,
    pending: row.pending,
  };
}

function readAttached(reader) {
  const rows = reader.all(`
    SELECT a.id, a.inbound_seq, a.detail_json, a.occurred_at_ms, e.chat_id, e.chat_type, e.source
    FROM activities a LEFT JOIN connector_events e ON e.seq = a.inbound_seq
    WHERE a.kind = 'memory.attached' ORDER BY a.id DESC LIMIT ?`, ATTACHED_ROWS);
  const names = new Map(reader.all('SELECT chat_id, chat_type, name FROM chat_sources').map((row) => [row.chat_id, row]));
  return rows.map((row) => {
    const detail = parseJson(row.detail_json, {});
    const chat = row.chat_id ? names.get(row.chat_id) : null;
    return {
      id: row.id,
      seq: row.inbound_seq,
      at: row.occurred_at_ms,
      from: typeof detail.from === 'string' ? detail.from : null,
      source: row.source ?? null,
      chatType: row.chat_type ?? chat?.chat_type ?? null,
      chatName: chat?.name ?? null,
      ownerFiles: Number(detail.ownerFiles) || 0,
      senderFiles: Number(detail.senderFiles) || 0,
      search: ['off', 'hits', 'none', 'timeout', 'failed'].includes(detail.search) ? detail.search : 'off',
      hits: (Array.isArray(detail.hits) ? detail.hits : []).filter((hit) => typeof hit?.uri === 'string')
        .map((hit) => ({ uri: hit.uri, category: String(hit.category ?? ''), score: Number(hit.score) || 0 })),
    };
  });
}

// How many entries an archive holds and when the newest was written; nothing
// there yet is zero, an OpenViking that did not answer is null.
async function readArchive(client, uri) {
  try {
    const { result } = await client.json(`/api/v1/fs/ls?uri=${encodeURIComponent(uri)}`);
    const entries = (Array.isArray(result) ? result : []).filter((entry) => entry?.isDir);
    const last = Math.max(...entries.map((entry) => Date.parse(entry.modTime)).filter(Number.isFinite));
    return { count: entries.length, lastAt: Number.isFinite(last) ? last : null };
  } catch (error) {
    return Number(error?.httpStatus) === 404 ? { count: 0, lastAt: null } : null;
  }
}

async function readSoul(agent, client, env) {
  const uri = agent.soulUri;
  if (!uri) return { kind: 'default', uri: null, readable: true };
  if (!uri.startsWith('viking://')) {
    const home = env.HOME || os.homedir();
    return { kind: 'file', uri: home && uri.startsWith(`${home}${path.sep}`) ? `~${uri.slice(home.length)}` : uri, readable: fs.existsSync(uri) };
  }
  if (!client) return { kind: 'openviking', uri, readable: null };
  try {
    await client.json(`/api/v1/fs/stat?uri=${encodeURIComponent(uri)}`);
    return { kind: 'openviking', uri, readable: true };
  } catch (error) {
    return { kind: 'openviking', uri, readable: Number(error?.httpStatus) === 404 ? false : null };
  }
}

async function connectionState(client) {
  let reachable = false;
  try {
    await client.json('/health');
    reachable = true;
    await client.json('/api/v1/system/status');
    return 'ok';
  } catch (error) {
    const status = Number(error?.httpStatus ?? 0);
    if (reachable && status >= 400 && status < 500) return 'unauthorized';
    return reachable ? 'error' : 'unreachable';
  }
}

export async function readOpenViking(agent, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const local = withDatabase(agent, (reader) => ({ sync: readSync(reader), attached: readAttached(reader) }));
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', ...local, stored: null, soul: await readSoul(agent, null, env) };
  const [state, mail, meetings, soul] = await Promise.all([
    connectionState(client), readArchive(client, ARCHIVES.mail), readArchive(client, ARCHIVES.meetings), readSoul(agent, client, env)]);
  return { state, ...local, stored: { mail, meetings }, soul };
}
