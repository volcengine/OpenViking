// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking as this instance reaches it, with the instance's own ov.conf.

import { OVConnection, readOVConfig } from '../../../daemon/src/ov-connection.mjs';
import { clip, withDatabase } from './instance.mjs';

export function ovConnection(agent, fetchImpl) {
  let config;
  try { config = readOVConfig(agent.ovConfig); } catch { return null; }
  try { return new OVConnection(config, { fetch: fetchImpl, timeoutMs: 5_000 }); } catch { return null; }
}

// OpenViking: is the server there and does it accept this instance's identity,
// and how far the router's session has been synced to it.
export async function readOpenViking(agent, { fetchImpl = globalThis.fetch } = {}) {
  const sync = withDatabase(agent, (reader) => {
    const row = reader.has('ov_session_sync')
      ? reader.get('SELECT epoch, uri, synced_seq, pending_seq FROM ov_session_sync ORDER BY epoch DESC LIMIT 1') : null;
    if (!row) return null;
    const latest = reader.get('SELECT MAX(seq) AS seq FROM cognition_journal').seq ?? 0;
    return {
      epoch: row.epoch,
      uri: row.uri,
      syncedSeq: row.synced_seq,
      pendingSeq: row.pending_seq,
      latestSeq: latest,
      behind: Math.max(0, latest - row.synced_seq),
    };
  });
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', sync };
  let reachable = false;
  try {
    await client.json('/health');
    reachable = true;
    await client.json('/api/v1/system/status');
    return { state: 'ok', sync };
  } catch (error) {
    const status = Number(error?.httpStatus ?? 0);
    if (reachable && status >= 400 && status < 500) return { state: 'unauthorized', sync };
    return { state: reachable ? 'error' : 'unreachable', sync };
  }
}

export async function searchOpenViking(agent, query, { fetchImpl = globalThis.fetch } = {}) {
  const client = ovConnection(agent, fetchImpl);
  if (!client) return { state: 'not_configured', hits: [] };
  try {
    const { result } = await client.json('/api/v1/search/find', { query, limit: 20 });
    const hits = [];
    for (const [type, category] of [['memory', 'memories'], ['resource', 'resources'], ['skill', 'skills']]) {
      for (const entry of result?.[category] ?? []) {
        if (!entry?.uri) continue;
        hits.push({ type, uri: String(entry.uri), score: Number(entry.score ?? 0), abstract: clip(entry.abstract || entry.overview || '', 600) });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return { state: 'ok', hits };
  } catch {
    return { state: 'error', hits: [] };
  }
}
