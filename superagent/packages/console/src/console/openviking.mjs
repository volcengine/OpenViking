// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking as this instance reaches it, with the instance's own ov.conf.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalSoul, readOpenVikingSoul, resolveLocalSoulPath } from '../../../daemon/src/conversation-policy.mjs';
import { mailArchiveRoot, readTarget } from '../../../daemon/src/email/archive.mjs';
import { meetingNotesRoot, meetingReadTarget } from '../../../daemon/src/meeting/note-archive.mjs';
import { OVConnection, readOVConfig } from '../../../daemon/src/ov-connection.mjs';
import { inputMemoryMarkers } from './text.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';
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
const ARCHIVES = {
  mail: { root: mailArchiveRoot(), target: readTarget, file: 'body.md' },
  meetings: { root: meetingNotesRoot(), target: meetingReadTarget, file: 'note.md' },
};
const RECENT_ARCHIVES = 10;
const PREVIEW_LINES = 120;
const PREVIEW_LENGTH = 12000;

function readSync(reader) {
  if (!reader.has('ov_session_sync')) return null;
  const columns = new Set(reader.all('PRAGMA table_info(ov_session_sync)').map(({ name }) => name));
  // A session finalized before the daemon kept archived_seq is archived whole.
  const archived = ['finalized_seq', 'archived_seq'].filter((name) => columns.has(name)).map((name) => `s.${name}`);
  // A switch of OpenViking that started the session at the journal head left
  // the rows before it out: they were never sent.
  const sent = columns.has('skipped_seq') ? ' AND j.seq > s.skipped_seq' : '';
  const epoch = reader.get('SELECT MAX(epoch) AS epoch FROM cognition_journal').epoch;
  const row = reader.get(`
    SELECT COALESCE(SUM(j.seq <= s.synced_seq${sent}), 0) AS synced,
      ${archived.length ? `COALESCE(SUM(j.seq <= MAX(${[...archived, '0'].join(', ')})${sent}), 0)` : '0'} AS archived,
      COALESCE(SUM(j.epoch = ? AND (s.epoch IS NULL OR j.seq > s.synced_seq)), 0) AS pending,
      ${sent ? 'COALESCE(SUM(j.seq <= s.skipped_seq), 0)' : '0'} AS skipped
    FROM cognition_journal j LEFT JOIN ov_session_sync s ON s.epoch = j.epoch
    WHERE j.kind != 'control' AND j.status IN ('COMMITTED', 'UNCERTAIN')`, epoch);
  return {
    synced: row.synced,
    archived: row.archived,
    archivedAt: columns.has('archived_at_ms') ? reader.get('SELECT MAX(archived_at_ms) AS at FROM ov_session_sync').at : null,
    pending: row.pending,
    skipped: row.skipped,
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
      search: ['off', 'hits', 'none', 'timeout', 'failed'].includes(detail.search) ? detail.search : 'unknown',
      hits: (Array.isArray(detail.hits) ? detail.hits : []).filter((hit) => typeof hit?.uri === 'string')
        .map((hit) => ({ uri: hit.uri, category: String(hit.category ?? ''), score: Number(hit.score) || 0 })),
    };
  });
}

// Older daemons rendered memory inside Router input and did not emit a
// separate attachment event. A batch or steer can contain several messages.
function readInputMemory(reader) {
  const inputs = reader.all(`SELECT id, inbound_seq, occurred_at_ms, detail_json FROM activities
    WHERE kind IN ('agent.turn_started', 'agent.steered') ORDER BY id DESC LIMIT 200`);
  const records = [];
  for (const input of inputs) {
    const text = parseJson(input.detail_json, null)?.input;
    const markers = inputMemoryMarkers(text);
    if (!markers) continue;
    const preview = records.length < ATTACHED_ROWS ? memoryPreview(text) : null;
    records.push({ id: input.id, seq: input.inbound_seq, at: input.occurred_at_ms, ...markers, preview });
  }
  return { inspected:inputs.length, matched:records.length, records:records.slice(0, ATTACHED_ROWS) };
}

// One Router input can contain memory blocks for several batched messages.
function memoryExcerpts(input) {
  const header = /^\[daemon (preferences|recall) (?:message_id|msg|event)=\S+: (?:standing preferences for this line|OpenViking memory that may bear on this line)\]\r?\n(?=<memory )/gm;
  const block = /^<memory (?:who="([^"\r\n]*)" )?type="([^"\r\n]*)"(?: uri="([^"\r\n]*)")?(>| \/>)(?:\r?\n|$)/;
  const end = /(?:^|\r?\n)<\/memory>(?:\r?\n|$)/;
  const boundary = /(?:^|\r?\n)(?:<memory |\[daemon (?:preferences|recall) |\[chat=)/;
  const excerpts = [];
  for (const marker of input.matchAll(header)) {
    let rest = input.slice(marker.index + marker[0].length);
    let opening;
    while (excerpts.length < 20 && (opening = block.exec(rest))) {
      const [, who, type, uri, delimiter] = opening;
      const preferences = marker[1] === 'preferences';
      if (preferences ? type !== 'preferences' || !['owner', 'sender'].includes(who) || uri : !uri) break;
      rest = rest.slice(opening[0].length);
      const closing = delimiter === '>' ? end.exec(rest) : null;
      const next = delimiter === '>' ? boundary.exec(rest) : null;
      const complete = delimiter !== '>' || Boolean(closing && (!next || closing.index < next.index));
      const length = delimiter !== '>' ? 0 : complete ? closing.index : next?.index ?? rest.length;
      const text = redactSensitive(rest.slice(0, length).trim());
      excerpts.push({
        kind: marker[1], who: ['owner', 'sender'].includes(who) ? who : null,
        uri: uri ? redactSensitive(uri).slice(0, 1000) : null,
        text: text.slice(0, 12000), clipped: !complete || text.length > 12000,
      });
      if (!complete) break;
      if (closing) rest = rest.slice(closing.index + closing[0].length);
    }
    if (excerpts.length >= 20) break;
  }
  return excerpts;
}

function memoryPreview(input) {
  const excerpt = memoryExcerpts(input).find(({ text }) => text);
  if (!excerpt) return null;
  const lines = excerpt.text.replace(/<!--[^]*?-->/g, '').trim().split(/\r?\n/);
  const title = /^(?:#{1,6}\s+)(.+)$/.exec(lines[0])?.[1];
  const body = (title ? lines.slice(1) : lines).join('\n').trim().split(/\r?\n\s*\r?\n/, 1)[0];
  const text = body.replace(/\s+/g, ' ').trim();
  if (!title && !text) return null;
  return { title: title ? title.slice(0, 96) : null, text: text.length > 200 ? text.slice(0, 200) + '…' : text, who: excerpt.who };
}

export function readInputMemoryDetail(agent, id) {
  return withDatabase(agent, (reader) => {
    const row = reader.get(`SELECT id, detail_json FROM activities
      WHERE id = ? AND kind IN ('agent.turn_started', 'agent.steered')`, id);
    const input = parseJson(row?.detail_json, null)?.input;
    if (typeof input !== 'string') return null;
    const excerpts = memoryExcerpts(input);
    return excerpts.length ? { id: row.id, excerpts } : null;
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
    let file = uri;
    if (isLocalSoul(uri)) {
      try { file = resolveLocalSoulPath(uri); } catch { /* Keep reporting the configured path. */ }
    }
    const home = env.HOME || os.homedir();
    return { kind: 'file', uri: home && file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file, readable: isLocalSoul(file) && fs.existsSync(file) };
  }
  if (!client) return { kind: 'openviking', uri, readable: null };
  try {
    await client.json(`/api/v1/fs/stat?uri=${encodeURIComponent(uri)}`);
    return { kind: 'openviking', uri, readable: true };
  } catch (error) {
    return { kind: 'openviking', uri, readable: Number(error?.httpStatus) === 404 ? false : null };
  }
}

function ovIdentity(client, { health = null, user = null } = {}) {
  if (!client) return null;
  let host = null;
  let local = false;
  try {
    const parsed = new URL(client.url);
    host = parsed.host || null;
    local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname);
  } catch {
    // Ignore malformed URL; OVConnection validates URLs on construction.
  }
  const resolvedUser = String(user ?? health?.user_id ?? client.user ?? '').trim() || null;
  if (!resolvedUser && !host) return null;
  return { user: resolvedUser, host, local };
}

async function connectionInfo(client) {
  let reachable = false;
  let health = null;
  try {
    health = await client.json('/health');
    reachable = true;
    const status = await client.json('/api/v1/system/status');
    return {
      state: 'ok',
      identity: ovIdentity(client, { health, user: status?.result?.user ?? null }),
    };
  } catch (error) {
    const status = Number(error?.httpStatus ?? 0);
    const state = reachable && (status === 401 || status === 403)
      ? 'unauthorized'
      : reachable ? 'error' : 'unreachable';
    return { state, identity: ovIdentity(client, { health }) };
  }
}

export async function readOpenViking(agent, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const local = withDatabase(agent, (reader) => ({ sync: readSync(reader), attached: readAttached(reader), inputMemory: readInputMemory(reader) }));
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', identity: null, ...local, stored: null, soul: await readSoul(agent, null, env) };
  const [conn, mail, meetings, soul] = await Promise.all([
    connectionInfo(client), readArchive(client, ARCHIVES.mail.root), readArchive(client, ARCHIVES.meetings.root), readSoul(agent, client, env)]);
  return { state: conn.state, identity: conn.identity, ...local, stored: { mail, meetings }, soul };
}

function archiveTarget(archive, id) {
  if (!/^[a-f0-9-]{1,80}$/.test(id ?? '')) return null;
  const folder = `${archive.root}/${id}`;
  const target = archive.target(archive.root, folder)?.target;
  return target === `${folder}/${archive.file}` ? target : null;
}

async function readOVText(client, uri, lines) {
  const { result } = await client.json(`/api/v1/content/read?${new URLSearchParams({ uri, limit: String(lines), raw: 'true' })}`);
  if (typeof result !== 'string') throw new Error('invalid OpenViking text response');
  return result;
}

export async function listMemoryArchive(agent, kind, fetchImpl) {
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', entries: [] };
  const archive = ARCHIVES[kind];
  const query = new URLSearchParams({
    uri: archive.root, limit: String(RECENT_ARCHIVES), sort_by: 'mtime', sort_order: 'desc', include_abstract: 'false',
  });
  let entries;
  try {
    const { result } = await client.json(`/api/v1/fs/ls?${query}`);
    if (!Array.isArray(result)) throw new Error('invalid OpenViking listing');
    entries = result.filter((entry) => entry?.isDir).map((entry) => {
      const id = entry.name ?? String(entry.uri ?? '').replace(/\/$/, '').split('/').at(-1);
      return { id, at: Date.parse(entry.modTime) || null, uri: archiveTarget(archive, id) };
    }).filter(({ uri }) => uri).sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, RECENT_ARCHIVES);
  } catch (error) {
    return { state: error?.httpStatus === 404 ? 'ok' : 'unavailable', entries: [] };
  }
  return { state: 'ok', entries: await Promise.all(entries.map(async ({ uri, ...entry }) => {
    const text = await readOVText(client, uri, 1).catch(() => '');
    const title = text.split('\n', 1)[0].replace(/^#+\s+/, '').trim().slice(0, 200);
    return { ...entry, title: title || entry.id };
  })) };
}

function preview(uri, text, clipped = false) {
  const lines = text.split('\n');
  const shown = lines.slice(0, PREVIEW_LINES).join('\n');
  return {
    state: 'ok', uri, text: shown.slice(0, PREVIEW_LENGTH),
    truncated: clipped || lines.length > PREVIEW_LINES || shown.length > PREVIEW_LENGTH,
  };
}

export async function readMemoryArchive(agent, kind, id, fetchImpl) {
  const uri = archiveTarget(ARCHIVES[kind], id);
  if (!uri) return null;
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured' };
  try {
    return preview(uri, await readOVText(client, uri, PREVIEW_LINES + 1));
  } catch (error) {
    return { state: error?.httpStatus === 404 ? 'missing' : 'unavailable' };
  }
}

export async function readMemorySoul(agent, fetchImpl) {
  if (agent.soulUri && !agent.soulUri.startsWith('viking://')) {
    if (!isLocalSoul(agent.soulUri)) return { state: 'unavailable' };
    try {
      const source = resolveLocalSoulPath(agent.soulUri);
      const file = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile()) return { state: 'unavailable' };
        const buffer = Buffer.alloc(PREVIEW_LENGTH * 4 + 1);
        const { bytesRead } = await file.read(buffer);
        return preview(null, buffer.subarray(0, bytesRead).toString('utf8'), bytesRead < stat.size);
      } finally { await file.close(); }
    } catch (error) {
      return { state: error?.code === 'ENOENT' ? 'missing' : 'unavailable' };
    }
  }
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured' };
  // Determine which file is in use before clipping the response. A long
  // whitespace prefix may be followed by content outside the preview.
  const result = await readOpenVikingSoul(agent.soulUri, (candidate) => readOVText(client, candidate, -1), {
    instanceId: agent.id,
  });
  if (result.unavailable) return { state: 'unavailable' };
  return result.uri ? preview(result.uri, result.text) : { state: 'missing' };
}
