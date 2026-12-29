// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Time a Router review refresh against this checkout's loopback-only archive
// server. Run from superagent/ with the same immutable export for both builds.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [directory, samples = '31'] = process.argv.slice(2);
const perChat = samples === 'per-chat';
assert.ok(directory && (perChat || (Number.isSafeInteger(Number(samples)) && Number(samples) > 0)),
  'Usage: node scripts/bench-archive-http.mjs <archive> [samples|per-chat]');
const archive = path.resolve(directory);
const { window_start_ms: start, cutoff_ms: end } = JSON.parse(readFileSync(path.join(archive, 'raw', 'manifest.json')));
const db = new DatabaseSync(path.join(archive, 'index', 'superagent.sqlite3'), { readOnly: true });
let events;
try {
  events = db.prepare(`SELECT connector_instance AS connector, chat_id AS chat FROM connector_events
    WHERE status='DONE' AND kind='message.created' AND received_at_ms BETWEEN ? AND ? AND chat_id IS NOT NULL
    ORDER BY seq`).all(start, end);
} finally {
  db.close();
}
const chats = new Map(events.map(e => [JSON.stringify([e.connector, e.chat]), e]));
if (perChat) events = [...chats.values()];
const n = perChat ? events.length : Number(samples);
assert.ok(n > 0 && events.length >= n, 'Not enough accepted chat messages in this window');

const launch = performance.now();
const child = spawn(process.execPath, ['packages/console/src/console/archive.mjs', archive, '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exited = once(child, 'exit');
const stop = () => child.kill('SIGTERM');
const readyTimeout = setTimeout(stop, 120000);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  let stdout = '';
  let url;
  for await (const chunk of child.stdout) {
    stdout += chunk;
    url = stdout.match(/^(http:\/\/127\.0\.0\.1:\d+\/)#\/quality\s*$/m)?.[1];
    if (url) break;
  }
  assert.ok(url, 'The archive console did not start');
  clearTimeout(readyTimeout);
  const startup = +(performance.now() - launch).toFixed(2);
  const get = async route => {
    const res = await fetch(url + 'api/instances/archive/' + route, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const refresh = event => Promise.all([
    get('review-flow?' + new URLSearchParams({ ...event, scope: 'all' })), get('review-inbox'),
  ]);
  const digest = createHash('sha256');
  const times = [];
  const sampled = new Set();
  await refresh(events[0]);
  for (let i = 0; i < n; i++) {
    const event = events[Math.floor((i + .5) * events.length / n)];
    sampled.add(JSON.stringify([event.connector, event.chat]));
    const t = performance.now();
    const pair = await refresh(event);
    times.push(performance.now() - t);
    digest.update(JSON.stringify(pair) + '\n');
  }
  times.sort((a, b) => a - b);
  const q = f => +times[Math.ceil(n * f) - 1].toFixed(3);
  console.log(JSON.stringify({ name: perChat ? 'httpPerChat' : 'httpRefresh', node: process.version,
    n, chats: sampled.size, totalChats: chats.size, startup,
    p50: q(.5), p95: q(.95), digest: digest.digest('hex') }));
} finally {
  clearTimeout(readyTimeout);
  stop();
  await exited;
}
