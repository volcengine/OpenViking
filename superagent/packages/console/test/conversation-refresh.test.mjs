// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { createConsoleClient } from '../console/client.js';
import {
  CONVERSATION_POLL_MS,
  conversationFingerprint,
  createConversationAutoRefresh,
} from '../console/conversation-refresh.js';
import { createConsoleServer } from '../src/console/server.mjs';

function sampleConversation(overrides = {}) {
  return {
    currentEpoch: 26,
    nextBefore: 100,
    router: { runtime: 'agy', model: 'gemini-4-neon-high', effort: 'high', epoch: 26 },
    context: { runtime: 'agy', remaining: 651_000, contextWindow: 1_049_000, inputTokens: 398_000, epoch: 26, at: 1_700_000_000_000 },
    rounds: [
      {
        id: 201,
        seq: 9995,
        eventId: 'ev_9995',
        decision: 'task',
        outcome: 'delivered',
        decidedAt: 1_700_000_001_000,
        started: true,
        missing: false,
        tools: 3,
        durationMs: 29_400,
        epoch: 26,
        group: null,
        sender: '吴律',
        text: '改吧',
        steps: [{ kind: 'tool', label: 'task_create', at: 1_700_000_000_500 }],
        replies: [{ outboxId: 10, state: 'sent', action: 'message.send', text: '收到', reaction: null, reason: null, at: 1_700_000_001_000 }],
        tasks: [{ id: 't374', status: 'running', title: '自动刷新', runtime: 'agy', reopened: false }],
      },
    ],
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function httpRequest(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('conversationFingerprint detects new rounds, decision/task/reply transitions, and ignores identical payloads', () => {
  const base = sampleConversation();
  assert.equal(conversationFingerprint(base), conversationFingerprint(structuredClone(base)));

  const taskDone = structuredClone(base);
  taskDone.rounds[0].tasks[0].status = 'done';
  assert.notEqual(conversationFingerprint(base), conversationFingerprint(taskDone));

  const replyQueued = structuredClone(base);
  replyQueued.rounds[0].replies[0].state = 'queued';
  assert.notEqual(conversationFingerprint(base), conversationFingerprint(replyQueued));

  const newRound = structuredClone(base);
  newRound.rounds.push({ ...structuredClone(base.rounds[0]), id: 202, seq: 9996 });
  assert.notEqual(conversationFingerprint(base), conversationFingerprint(newRound));

  const ctxChanged = structuredClone(base);
  ctxChanged.context.remaining = 600_000;
  assert.notEqual(conversationFingerprint(base), conversationFingerprint(ctxChanged));
});

test('conversation auto-refresh enforces 10s interval, ETag/304, fingerprint dedup, pause guards, concurrency lock, and visibility return', async () => {
  assert.equal(CONVERSATION_POLL_MS, 10_000);
  const initial = sampleConversation();
  let now = 10_000;
  let allowed = true;
  let intervalCb = null;
  let intervalDelay = null;
  let cleared = false;
  const listeners = new Map();
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };

  const fetchCalls = [];
  const updates = [];
  let nextResult = () => Promise.resolve({ unchanged: true, etag: 'W/"e1"', data: null });

  const ctrl = createConversationAutoRefresh({
    initialEtag: 'W/"e1"',
    initialData: initial,
    canPoll: () => allowed && !fakeDoc.hidden,
    fetchSnapshot: (opts) => {
      fetchCalls.push(opts);
      return nextResult(opts);
    },
    onUpdate: (data) => updates.push(data),
    documentObj: fakeDoc,
    setIntervalFn: (fn, ms) => { intervalCb = fn; intervalDelay = ms; return 42; },
    clearIntervalFn: (id) => { if (id === 42) cleared = true; },
    nowFn: () => now,
  });

  ctrl.start();
  assert.equal(intervalDelay, 10_000);
  assert.equal(typeof intervalCb, 'function');
  assert.ok(listeners.has('visibilitychange'));

  // 1) 304 Not Modified skips DOM update.
  const r1 = await ctrl.poll();
  assert.equal(r1.status, 'unchanged');
  assert.deepEqual(fetchCalls[0], { ifNoneMatch: 'W/"e1"' });
  assert.equal(updates.length, 0);

  // 2) 200 with identical fingerprint skips DOM update (e.g., remote server without ETag).
  nextResult = () => Promise.resolve({ unchanged: false, etag: null, data: structuredClone(initial) });
  const r2 = await ctrl.poll();
  assert.equal(r2.status, 'unchanged');
  assert.equal(updates.length, 0);

  // 3) Paused (drawer/modal/older page open or hidden tab) sends zero requests.
  allowed = false;
  const r3 = await ctrl.poll();
  assert.equal(r3.status, 'paused');
  assert.equal(fetchCalls.length, 2);
  allowed = true;

  // 4) Changed payload triggers onUpdate and advances baseline + ETag.
  const updated = sampleConversation();
  updated.rounds[0].tasks[0].status = 'done';
  nextResult = () => Promise.resolve({ unchanged: false, etag: 'W/"e2"', data: updated });
  const r4 = await ctrl.poll();
  assert.equal(r4.status, 'updated');
  assert.equal(updates.length, 1);
  assert.equal(ctrl.etag, 'W/"e2"');

  // 5) Concurrency lock drops overlapping polls while a request is in flight.
  const pending = deferred();
  nextResult = () => pending.promise;
  const p1 = ctrl.poll();
  const p2 = ctrl.poll();
  assert.equal((await p2).status, 'skipped');
  assert.equal(fetchCalls.length, 4);
  // If user opens a drawer mid-flight, defer applying the update and keep previous baseline.
  const midFlightUpdate = sampleConversation();
  midFlightUpdate.rounds[0].tasks[0].status = 'stopped';
  allowed = false;
  pending.resolve({ unchanged: false, etag: 'W/"e3"', data: midFlightUpdate });
  assert.equal((await p1).status, 'deferred');
  assert.equal(updates.length, 1);
  assert.equal(ctrl.etag, 'W/"e2"');

  // 6) Returning to visible tab triggers an immediate refresh once cooldown passes.
  allowed = true;
  now += 2_000;
  nextResult = () => Promise.resolve({ unchanged: false, etag: 'W/"e3"', data: midFlightUpdate });
  listeners.get('visibilitychange')();
  await new Promise((r) => setImmediate(r));
  assert.equal(updates.length, 2);
  assert.equal(updates[1].rounds[0].tasks[0].status, 'stopped');

  // 7) Transient network error does not throw or break subsequent polls; 401 notifies onUnauthorized.
  let unauthorized = 0;
  const ctrlAuth = createConversationAutoRefresh({
    initialData: initial,
    canPoll: () => true,
    fetchSnapshot: () => Promise.reject(Object.assign(new Error('unauthorized'), { status: 401 })),
    onUpdate: () => {},
    onUnauthorized: () => { unauthorized += 1; },
    documentObj: fakeDoc,
    setIntervalFn: () => 99,
    clearIntervalFn: () => {},
    nowFn: () => now,
  });
  const rAuth = await ctrlAuth.poll();
  assert.equal(rAuth.status, 'error');
  assert.equal(unauthorized, 1);

  // 8) stop() clears interval and removes visibilitychange listener cleanly.
  ctrl.stop();
  assert.equal(cleared, true);
  assert.equal(listeners.has('visibilitychange'), false);
});

test('GET /api/instances/:id/conversation serves weak ETag and 304 Not Modified while keeping Cache-Control: no-store', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-conv-etag-'));
  const dataDir = path.join(dir, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'superagent.sqlite3');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY, kind TEXT, category TEXT, severity TEXT, title TEXT,
      summary TEXT, status TEXT, inbound_seq INTEGER, outbox_id INTEGER,
      source_type TEXT, source_name TEXT, source_ref TEXT, conv_key TEXT, detail_json TEXT, occurred_at_ms INTEGER
    );
    CREATE TABLE connector_events (
      seq INTEGER PRIMARY KEY, event_id TEXT, chat_id TEXT, content TEXT, source TEXT,
      message_type TEXT, sender_type TEXT, sender_id TEXT, message_id TEXT, mentions_json TEXT
    );
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, action TEXT, payload_json TEXT);
    CREATE TABLE decisions (seq INTEGER PRIMARY KEY, outcome TEXT, decided_at_ms INTEGER, covered_by TEXT);
    CREATE TABLE cognition_journal (id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, epoch INTEGER);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT, runtime TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare(`INSERT INTO connector_events (seq, event_id, chat_id, content, source, message_type, sender_type, message_id)
    VALUES (1, 'ev_1', 'oc_1', 'hello world', 'lark', 'text', 'user', 'om_1')`).run();
  db.prepare(`INSERT INTO activities (id, kind, inbound_seq, source_type, summary, source_ref, detail_json, occurred_at_ms)
    VALUES (10, 'message.received', 1, 'p2p', 'hello world', 'lark:oc_1', '{}', 1700000000000)`).run();

  const manifestPath = path.join(dir, 'deployment.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    defaultInstance: 'alpha',
    env: {},
    agents: [{
      id: 'alpha',
      displayName: 'Alpha',
      profile: 'cli_alpha',
      port: 3738,
      channel: 'lark',
      connectors: ['lark'],
      scheduler: 'workers',
      dataDir,
      ovConfig: path.join(dir, 'missing-ov.conf'),
      workspace: path.join(dir, 'ws'),
      model: 'gemini-4-neon-high',
    }],
  }));

  const env = { ...process.env, OV_SUPERAGENT_CONFIG: manifestPath, HOME: dir };
  const server = await createConsoleServer({ port: 0, host: '127.0.0.1', apiKey: null, env });
  // Close the database and the server before removing their files: Windows
  // refuses to delete a directory that still has an open SQLite handle.
  t.after(async () => {
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const url = `${server.url}api/instances/alpha/conversation`;
  const first = await httpRequest(url, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.match(first.headers.etag ?? '', /^W\/"[A-Za-z0-9_-]{16}"$/);
  assert.match(first.headers.vary ?? '', /accept-encoding/i);
  const firstBody = JSON.parse(
    (first.headers['content-encoding'] === 'gzip' ? gunzipSync(first.body) : first.body).toString('utf8'),
  );
  assert.equal(firstBody.rounds.length, 1);

  // Repeat request with matching If-None-Match gets 304 and empty body.
  const second = await httpRequest(url, { headers: { 'if-none-match': first.headers.etag, 'accept-encoding': 'gzip' } });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
  assert.equal(second.headers.etag, first.headers.etag);
  assert.equal(second.headers['cache-control'], 'no-store');

  // Verify createConsoleClient().instance('alpha').conversationSnapshot() handles 200 + 304 cleanly.
  const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, '') });
  const snap1 = await client.instance('alpha').conversationSnapshot();
  assert.equal(snap1.unchanged, false);
  assert.equal(snap1.etag, first.headers.etag);
  assert.equal(snap1.data.rounds.length, 1);

  const snap2 = await client.instance('alpha').conversationSnapshot({ ifNoneMatch: snap1.etag });
  assert.equal(snap2.unchanged, true);
  assert.equal(snap2.data, null);
  assert.equal(snap2.etag, snap1.etag);

  // Inserting a new message invalidates the ETag and returns 200 with updated rounds.
  db.prepare(`INSERT INTO connector_events (seq, event_id, chat_id, content, source, message_type, sender_type, message_id)
    VALUES (2, 'ev_2', 'oc_1', 'second message', 'lark', 'text', 'user', 'om_2')`).run();
  db.prepare(`INSERT INTO activities (id, kind, inbound_seq, source_type, summary, source_ref, detail_json, occurred_at_ms)
    VALUES (11, 'message.received', 2, 'p2p', 'second message', 'lark:oc_1', '{}', 1700000010000)`).run();

  const snap3 = await client.instance('alpha').conversationSnapshot({ ifNoneMatch: snap1.etag });
  assert.equal(snap3.unchanged, false);
  assert.notEqual(snap3.etag, snap1.etag);
  assert.equal(snap3.data.rounds.length, 2);
});
